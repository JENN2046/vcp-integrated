'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {BOX,host,coreFixture,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');
const native=require(BOX+'/modules/requestExecutionContext');

for(const mode of ['returned','mixed','with-aa','name-only','no-tools']){
    test('cancel during the final provider request / '+mode,async t=>{
        const provider=await localProvider(t);
        const {chat}=host(provider);
        const normal=chat.executeTurn.bind(chat);
        let firstResponse, effects=0;
        provider.setReply((body,res)=>{
            if(!firstResponse){firstResponse=res;return;}
            res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'second response'},finish_reason:'stop'}]}));
        });
        chat.executeTurn=async(...args)=>{
            native.assertDispatch();
            if(mode!=='no-tools'){
                await native.runToolInvocation({pluginName:mode==='name-only'?'AgentAssistant':'SyntheticWrite'},async()=>{
                    effects++;return 'returned';
                });
            }
            if(mode==='with-aa')await native.runToolInvocation({pluginName:'AgentAssistant'},async()=>{
                const link=await native.acceptNativeTask({pluginName:'AgentAssistant',nativeTaskId:'aa-delegation-1234567890123-cafef00d',
                    agentBaseName:'FIXTURE',agentName:'Synthetic agent'});
                assert.ok(link);
                return 'accepted';
            });
            if(mode==='mixed')await assert.rejects(native.runToolInvocation({pluginName:'SyntheticSecond'},
                async()=>{throw Error('definite error');}),/definite error/);
            return normal(...args);
        };
        const f=await coreFixture(t,chat),topic=await f.define({}),phone=await f.mobile();
        const send=(status=202)=>phone.call(topic.route+'/send',{requestId:randomUUID(),text:'same synthetic intent',...(status===409&&{attachments:['blocked']})},status);
        const {id}=await send();
        const row=()=>f.core.store.work(id);
        const ledger=()=>f.core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=? ORDER BY rowid').all(id).map(x=>x.status);
        await wait(()=>firstResponse,'waiting on the original HTTP request');
        const expected=mode==='no-tools'?[]:mode==='mixed'?['returned','error']:mode==='with-aa'?['returned','returned']:['returned'];
        assert.deepEqual(ledger(),expected);
        const cancel=f.core.runner.cancel.bind(f.core.runner);
        if(mode==='returned')f.core.runner.cancel=()=>{}; // Hold the signalling gap after the durable cancel intent.
        const ack=await phone.call(topic.route+'/works/'+id+'/cancel',{requestId:randomUUID()});
        assert.equal(ack.status,'cancelling');
        if(mode==='returned'){
            try{
                assert.equal(row().status,'cancelling');
                assert.equal((await send(409)).error.code,'WORK_REVIEW_REQUIRED');
            }finally{cancel(topic.key,id);}
        }
        await wait(()=>['cancelled','review_required'].includes(row().status),'cancel settled');
        const terminal=row().status;
        assert.equal(row().reply_message_id,null);
        const second=await send(terminal==='review_required'?409:202);
        if(second.id)await wait(()=>f.core.store.work(second.id).status==='completed','follow-up');
        console.log('CANCEL',JSON.stringify({mode,ack:ack.status,terminal,ledger:ledger(),next:second.error?.code||'accepted',effects}));
        assert.deepEqual(ledger(),expected);
        if(mode==='no-tools'){
            assert.equal(terminal,'cancelled');
            assert.equal(effects,0);
            assert.ok(second.id);
            return;
        }
        assert.equal(terminal,'review_required');
        assert.equal(second.error.code,'WORK_REVIEW_REQUIRED');
        await f.restart();
        assert.equal(row().status,'review_required');
        assert.deepEqual(ledger(),expected);
        assert.equal((await send(409)).error.code,'WORK_REVIEW_REQUIRED');
        assert.equal(effects,1);
        assert.equal(provider.calls.length,1);
    });
}

test('a durable cancellation interrupted before settlement uses the same classifier at startup',async t=>{
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat);
    const {core}=f;
    const store=core.store;
    // Model a crash exactly between the cancel transaction and its signal.
    core.runner.beginDrain();
    const ids=[];
    for(const tool of [false,true]){
        const topic=await f.define({topicId:tool?'had-effect':'empty'});
        const actor=core.local.actor;
        const item=core.topic(actor,f.workspace,topic.key,'execute');
        const {workId}=store.admit({...item,actor},actor.principal,randomUUID(),{text:'fixture'},()=>({config:{}}));
        store.db.prepare("UPDATE works SET status='running',dispatched=1 WHERE id=?").run(workId);
        if(tool)store.db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES(?,?,'Fixture','returned')").run(randomUUID(),workId);
        assert.equal(store.control(topic.key,actor.principal,randomUUID(),workId,'cancel').status,'cancelling');
        ids.push(workId);
    }
    await f.restart();
    assert.deepEqual(ids.map(id=>f.core.store.work(id).status),['cancelled','review_required']);
    assert.equal(provider.calls.length,0);
});
