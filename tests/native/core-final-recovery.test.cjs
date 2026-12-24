'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {BOX,wait,host,localProvider,coreFixture}=require('./fixtures/coreSingleHarness.cjs');
const execution=require(BOX+'/modules/requestExecutionContext');
async function scenario(t,tool=true){
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat);
    const topic=await f.define({});
    const phone=await f.mobile();
    let calls=0;
    const original=chat.executeTurn.bind(chat);
    if(tool)chat.executeTurn=async(...args)=>{
        execution.assertDispatch();
        await execution.runToolInvocation({pluginName:'FixtureOnce'},async()=>{calls++;return 'returned';});
        return original(...args);
    };
    const send=(expected=202)=>phone.call(topic.route+'/send',{requestId:randomUUID(),text:'synthetic once',...(expected===409&&{attachments:['blocked']})},expected);
    const view=async id=>(await phone.call(topic.route+'/works')).works.find(w=>w.id===id);
    return {f,topic,phone,send,view,provider,calls:()=>calls};
}

for(const tool of [true,false])test('failed final staging preserves the fence only after tool dispatch / '+tool,async t=>{
    const {f,send,view,calls,provider}=await scenario(t,tool);
    const store=f.core.store;
    let writes=0;
    store.saveFinal=()=>{writes++;throw Object.assign(Error('synthetic lock'),{code:'SQLITE_BUSY'});};
    const {id}=await send();
    await wait(()=>writes===2&&!f.core.runner.running.size,'terminal classification');
    const first=await view(id);
    assert.equal(store.work(id).pending_final_json,null);
    if(!tool){assert.equal(first.status,'failed');return;}
    const res=await send(first.status==='review_required'?409:202);
    if(res.id)await wait(()=>calls()===2&&!f.core.runner.running.size,'pre-fix second execution');
    console.log('STAGING',JSON.stringify({first:first.status,tool:first.tools[0].status,code:first.errorCode,writes,calls:calls(),second:res.id?'accepted':res.error?.code}));
    assert.equal(first.status,'review_required');
    assert.equal(first.errorCode,'CORE_FINAL_NOT_STORED');
    assert.equal(first.tools[0].status,'returned');
    assert.equal(res.error.code,'WORK_REVIEW_REQUIRED');
    assert.equal(writes,2);
    assert.equal(calls(),1);
    assert.equal(provider.calls.length,1);
    await f.restart();
    assert.equal(f.core.store.work(id).status,'review_required');
    await send(409);
    assert.equal(calls(),1);
});

for(const restart of [false,true])test('actual WAL writer held '+(restart?'across startup':'during final archive')+' recovers without another call',async t=>{
    const {f,send,view,calls,provider}=await scenario(t);
    const store=f.core.store;
    const writer=new DatabaseSync(store.db.location());
    t.after(()=>writer.close());
    const save=store.saveFinal.bind(store);
    store.db.exec('PRAGMA busy_timeout=1');
    store.saveFinal=(...args)=>{
        const result=save(...args);
        writer.exec('BEGIN IMMEDIATE');
        return result;
    };
    const {id}=await send();
    await wait(()=>store.pendingRecovery.size===1,'waiting for local archive');
    if(restart)await f.restart();
    const waiting=await view(id);
    assert.equal(waiting.status,'running');
    assert.equal(waiting.persistence.state,'retrying');
    assert.equal(waiting.persistence.phase,restart?'startup':'archive');
    assert.ok(f.core.store.work(id).pending_final_json);
    assert.equal((await send(409)).error.code,'WORK_PERSISTENCE_PENDING');
    writer.exec('ROLLBACK');
    await wait(()=>f.core.store.work(id).status==='completed','release writer and recover');
    assert.equal((await view(id)).persistence,undefined);
    assert.equal(f.core.store.history(f.core.store.work(id)).filter(m=>m.role==='assistant').length,1);
    assert.equal(calls(),1);
    assert.equal(provider.calls.length,1);
    assert.equal(f.core.store.db.prepare('PRAGMA busy_timeout').get().timeout,restart?5000:1);
});

test('persistent archive contention exhausts its finite retry budget and preserves the final',async t=>{
    const {f,send,view,calls,provider}=await scenario(t);
    const store=f.core.store;
    let writes=0;
    store.finish=()=>{writes++;throw Object.assign(Error('held lock'),{code:'SQLITE_LOCKED'});};
    const {id}=await send();
    await wait(()=>store.pendingRecovery.size,'pending');
    const deadline=Date.now()+22000;
    while(Date.now()<deadline && store.pendingRecovery.values().next().value?.timer)
        await new Promise(r=>setTimeout(r,100));
    assert.deepEqual((await view(id)).persistence,{phase:'archive',state:'stalled'});
    assert.equal(writes,7);
    assert.ok(store.work(id).pending_final_json);
    assert.equal((await send(409)).error.code,'WORK_PERSISTENCE_PENDING');
    await f.restart();
    assert.equal((await view(id)).status,'completed');
    assert.equal(provider.calls.length,1);
    assert.equal(calls(),1);
});

test('busy staging and busy review transaction keep the topic fenced until settlement',async t=>{
    const {f,send,view,calls,provider}=await scenario(t);
    const store=f.core.store;
    const writer=new DatabaseSync(store.db.location());
    t.after(()=>writer.close());
    store.db.exec('PRAGMA busy_timeout=1');
    const original=store.saveFinal.bind(store);
    store.saveFinal=(...args)=>{
        if(!writer.isTransaction)writer.exec('BEGIN IMMEDIATE');
        return original(...args);
    };
    const {id}=await send();
    await wait(()=>store.pendingRecovery.size,'waiting on review write');
    assert.equal((await view(id)).persistence.phase,'settlement');
    assert.equal((await send(409)).error.code,'WORK_PERSISTENCE_PENDING');
    writer.exec('ROLLBACK');
    await wait(()=>store.work(id).status==='review_required','recover fence');
    assert.equal((await view(id)).tools[0].status,'returned');
    assert.equal((await send(409)).error.code,'WORK_REVIEW_REQUIRED');
    assert.equal(calls(),1);
    assert.equal(provider.calls.length,1);
});

for (const mode of ['503','exception','503-no-tool']) test('incomplete turn after a returned tool / '+mode, async t=>{
    const {f,topic,phone,send,view,calls,provider}=await scenario(t,mode!=='503-no-tool');
    if(mode==='exception'){
        f.core.runner.chat.executeTurn=async()=>{
            execution.assertDispatch();
            await execution.runToolInvocation({pluginName:'FixtureOnce'},async()=> 'returned');
            throw Object.assign(Error('fixture provider error'),{code:'FIXTURE_MODEL_ERROR'});
        };
    } else provider.setReply((_,res)=>res.writeHead(503).end('unavailable'));
    const {id}=await send();
    await wait(()=>!f.core.runner.running.size&&['failed','review_required'].includes(f.core.store.work(id).status),'incomplete turn');
    const first=await view(id);
    if(mode==='503-no-tool'){
        assert.equal(first.status,'failed');
        assert.equal(first.replyId,null);
        assert.equal(calls(),0);
        return;
    }
    assert.equal(first.tools[0].status,'returned');
    assert.equal(first.replyId,'reply_'+id);
    const notices=(await phone.call(topic.route+'/messages')).messages
        .filter(message=>message.role==='assistant' && message.sourceWorkId===id);
    assert.equal(notices.length,1);
    assert.equal(notices[0].id,first.replyId);
    assert.match(notices[0].content,/不会自动重做/);
    const next=await send(first.status==='review_required'?409:202);
    if(next.id)await wait(()=>f.core.store.work(next.id).status==='failed','pre-fix duplicate');
    const ledger=()=>f.core.store.db.prepare("SELECT count(*) n FROM work_invocations WHERE plugin_name='FixtureOnce'").get().n;
    console.log('INTERRUPTED',JSON.stringify({mode,first:first.status,code:first.errorCode,tool:first.tools[0].status,
        next:next.id?'accepted':next.error.code,invocations:ledger()}));
    assert.equal(first.status,'review_required');
    assert.equal(first.errorCode,mode==='503'?'UPSTREAM_ERROR':'FIXTURE_MODEL_ERROR');
    assert.equal(next.error.code,'WORK_REVIEW_REQUIRED');
    assert.equal(ledger(),1);
    await f.restart();
    assert.equal((await view(id)).status,'review_required');
    assert.deepEqual((await phone.call(topic.route+'/messages')).messages
        .filter(message=>message.role==='assistant' && message.sourceWorkId===id),notices);
    assert.equal((await send(409)).error.code,'WORK_REVIEW_REQUIRED');
    assert.equal(ledger(),1);
    if(mode==='503')assert.equal(calls(),1);
});

test('WAL contention while claiming an already accepted request does not lose its wake',async t=>{
    const {f,send,provider,calls}=await scenario(t);
    const {runner,store}=f.core;
    const writer=new DatabaseSync(store.db.location());
    t.after(()=>writer.close());
    store.db.exec('PRAGMA busy_timeout=1');
    const wake=runner.wake.bind(runner);
    let locked=false;
    runner.wake=()=>{
        if(!locked && store.db.prepare("SELECT 1 FROM works WHERE status='queued'").get()){
            writer.exec('BEGIN IMMEDIATE');
            locked=true;
        }
        return wake();
    };
    const {id}=await send();
    await new Promise(r=>setTimeout(r,325));
    assert.ok(locked);
    assert.equal(store.work(id).status,'queued');
    assert.equal(provider.calls.length,0);
    assert.equal(calls(),0);
    writer.exec('ROLLBACK');
    await wait(()=>store.work(id).status==='completed','accepted request after local contention');
    assert.equal(provider.calls.length,1);
    assert.equal(calls(),1);
    assert.equal(store.history(store.work(id)).filter(m=>m.role==='assistant').length,1);
});

test('a durable final can finish after a longer WAL outage without a manual restart',async t=>{
    const {f,send,calls,provider}=await scenario(t);
    const store=f.core.store;
    const writer=new DatabaseSync(store.db.location());
    t.after(()=>writer.close());
    store.db.exec('PRAGMA busy_timeout=1');
    const save=store.saveFinal.bind(store);
    let heldAt;
    store.saveFinal=(...args)=>{
        const done=save(...args);
        writer.exec('BEGIN IMMEDIATE');
        heldAt=Date.now();
        return done;
    };
    const {id}=await send();
    await wait(()=>store.pendingRecovery.size,'awaiting persistence');
    await new Promise(r=>setTimeout(r,7200));
    assert.ok(store.work(id).pending_final_json);
    writer.exec('ROLLBACK');
    const end=Date.now()+34000;
    while(store.pendingRecovery.get(store.work(id).conversation_id)?.timer && Date.now()<end)
        await new Promise(r=>setTimeout(r,100));
    console.log('LONG_WAL',Date.now()-heldAt,store.work(id).status,calls(),provider.calls.length);
    assert.equal(store.work(id).status,'completed');
    assert.equal(store.work(id).pending_final_json,null);
    assert.equal(calls(),1);
    assert.equal(provider.calls.length,1);
    assert.equal(store.history(store.work(id)).filter(m=>m.role==='assistant').length,1);
});

test('after the last local retry only a fresh authorised send can resume the stalled archive',async t=>{
    const {f,send,view,calls,provider}=await scenario(t);
    const {store,runner}=f.core;
    const finish=store.finish.bind(store);
    const busy=Object.assign(Error('contended'),{code:'SQLITE_BUSY'});
    store.finish=()=>{throw busy;};
    // Exercise an exhausted local retry without waiting for the full schedule again.
    const defer=runner.deferRecovery.bind(runner);
    runner.deferRecovery=(work,error)=>defer(work,error,100);
    const {id}=await send();
    await wait(()=>store.pendingRecovery.size&&!runner.running.size,'stalled');
    store.finish=finish;
    assert.equal((await view(id)).persistence.state,'stalled');
    assert.ok(store.work(id).pending_final_json);
    const next=await send();
    assert.notEqual(next.id,id);
    await wait(()=>store.work(next.id).status==='completed','next request');
    assert.equal(store.work(id).status,'completed');
    assert.equal(store.pendingRecovery.size,0);
    assert.equal(calls(),2);
    assert.equal(provider.calls.length,2);
    assert.equal(store.db.prepare('SELECT count(*) n FROM messages WHERE source_work_id=?').get(id).n,1);
});
