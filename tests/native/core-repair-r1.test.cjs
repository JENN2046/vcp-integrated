'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { wait, BOX, host, localProvider, coreFixture } = require('./fixtures/coreSingleHarness.cjs');
const { recoveryFixture } = require('./fixtures/workRecovery.cjs');

test('desktop and phone keep multiple literal turns under a hold without sharing private context', async t => {
    const { f, owner, key, workId, provider, send, descriptor, attempts } = await recoveryFixture(t);
    const route = '/core/personal/'+key;
    const phone = await f.mobile();
    const original = (await owner.runtime.getExecutionStatus(descriptor)).executions[0];
    assert.equal(original.recovery.canDiscuss,true);
    const ask = async text => {
        const id = (await send(owner,text)).serverSession.executionId;
        await wait(()=>!f.core.runner.running.size && f.core.store.work(id).status!=='queued','desktop settles');
        assert.equal(f.core.store.work(id).status,'completed',f.core.store.work(id).error_code);
    };
    await ask('why did this stop?');
    await ask('desktop follow-up');
    assert.match(JSON.stringify(provider.calls[1]),/why did this stop/);
    for (const text of ['mobile question','mobile follow-up']) {
        const {id} = await phone.call(route+'/send',{requestId:randomUUID(),text},202);
        await wait(()=>f.core.store.work(id).status==='completed','mobile settles');
    }
    assert.equal(provider.calls.length,4);
    assert.match(JSON.stringify(provider.calls[3]),/mobile question/);
    assert.doesNotMatch(JSON.stringify(provider.calls[3]),/desktop follow-up/);
    for (const body of provider.calls) {
        assert.equal(body.tools,undefined);
        assert.equal(body.stream,false);
        assert.doesNotMatch(JSON.stringify(body),/one isolated command|FixturePlanner|FixtureBrowser|Isolated fixture/);
    }
    assert.equal(attempts(),1);
    assert.equal(f.core.store.work(workId).status,'review_required');
    assert.equal((await phone.call(route+'/messages')).messages.filter(m=>m.role==='assistant').length,4);
    assert.equal((await phone.call(route+'/send',{requestId:randomUUID(),text:'file',attachments:['file']},409)).error.code,'WORK_REVIEW_REQUIRED');
    assert.equal((await phone.call(route+'/send',{requestId:randomUUID(),text:'model',model:'synthetic'},409)).error.code,'WORK_REVIEW_REQUIRED');
    assert.equal((await phone.call(route+'/flowlock',{requestId:randomUUID(),action:'start'},409)).error.code,'WORK_REVIEW_REQUIRED');
});

const rejectRate = res=>res.writeHead(429,{'content-type':'application/json'}).end('{"error":{"code":"rate_limit_exceeded"}}');
const accept = res=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'resumed'},finish_reason:'stop'}]}));
test('a real 30s refusal window survives restart and permits one continuation only', {timeout:50000}, async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    chat.config.apiRetries=4;
    const f=await coreFixture(t,chat);
    const phone=await f.mobile();
    const hits={};
    provider.setReply((body,res)=>{
        const name=JSON.stringify(body.messages.at(-1)).match(/resume|twice|token|cancel|revoke|changed|change/)[0];
        (hits[name]??=[]).push(Date.now());
        if (hits[name].length===1 || name==='twice') rejectRate(res);
        else if (name==='token') res.writeHead(401,{'content-type':'application/json'}).end('{"error":{"message":"invalid token"}}');
        else accept(res);
    });
    const rows={};
    for (const name of ['resume','twice','token','cancel','revoke','change']) {
        const topic=await f.define({topicId:name});
        const client=name==='revoke'?await f.mobile():phone;
        const {id}=await client.call(topic.route+'/send',{requestId:randomUUID(),text:name},202);
        rows[name]=id;
        await wait(()=>f.core.store.work(id).error_code==='UPSTREAM_RATE_WAIT','rate wait '+name);
        if (name==='cancel') await client.call(topic.route+'/works/'+id+'/cancel',{requestId:randomUUID()});
        if (name==='revoke') f.core.store.db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(f.core.store.work(id).principal.slice(7));
        if (name==='change') await client.call(topic.route+'/send',{requestId:randomUUID(),text:'changed'},202);
    }
    await f.restart();
    await new Promise(resolve=>setTimeout(resolve,30500));
    const get=name=>f.core.store.work(rows[name]);
    console.log('RATE',JSON.stringify({hits,status:Object.fromEntries(Object.keys(rows).map(name=>[name,[get(name).status,get(name).error_code]]))}));
    assert.equal(get('resume').status,'completed');
    assert.equal(get('twice').status,'failed');
    assert.equal(get('token').status,'failed');
    assert.equal(hits.token.length,2);
    assert.equal(hits.resume.length,2);
    assert.ok(hits.resume[1]-hits.resume[0]>=30000);
    assert.equal(hits.twice.length,2);
    for (const name of ['revoke','change','cancel']) assert.equal(hits[name].length,1);
    assert.equal(get('cancel').status,'cancelled');
    await f.restart();
    assert.equal(hits.twice.length,2);
});

test('six historical classes are inspected without writes, retries or plugin-name trust',async t=>{
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat);
    const {core}=f;
    core.runner.beginDrain();
    const {store}=core;
    const {db}=store;
    const inspect=require('../../scripts/inspect-held-work.cjs');
    const rows=[];
    for (const [i,name] of ['FileOperator',null,null,'Terminal','TopicMemo',null].entries()) {
        const {key}=await f.define({topicId:'case-'+i});
        const topic=core.topic(core.local.actor,f.workspace,key,'execute');
        const principal=i===5?'jsostudio:coordination':core.local.actor.principal;
        const {workId:id}=store.admit(topic,principal,randomUUID(),{text:'synthetic'},()=>({
            config:{executionPolicy:{enableVcpToolInjection:false,enableContextCompaction:false}}}));
        db.prepare("UPDATE works SET status='running',dispatched=1 WHERE id=?").run(id);
        if(name)db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status,error_code) VALUES(?,?,?,'unknown','ENOENT')").run(randomUUID(),id,name);
        if(i===2)store.saveFinal(store.work(id),'known final');
        store.review(id,name?'TOOL_EXECUTION_UNCONFIRMED':'UPSTREAM_INCOMPLETE');
        rows.push(id);
    }
    db.exec('PRAGMA query_only=ON');
    try {
        const results=rows.map(id=>inspect(core,id));
        console.log('H01',JSON.stringify(results));
        assert.deepEqual(results.map(r=>r.reason),['reconcile_original_invocation','no_verified_refusal','check_staged_reply',
            'reconcile_original_invocation','reconcile_original_invocation','studio_history']);
        assert.equal(provider.calls.length,0);
    } finally { db.exec('PRAGMA query_only=OFF'); }
});

test('a queued discussion cannot be promoted by release, steering, a user or the provider',async t=>{
    const { f, owner, descriptor, provider, key, workId, db, attempts }=await recoveryFixture(t);
    const route='/core/personal/'+key;
    const phone=await f.mobile();
    const readOnly=await f.mobile(['read']);
    assert.equal((await readOnly.call(route+'/works')).works[0].recovery.canDiscuss,undefined);
    await readOnly.call(route+'/send',{requestId:randomUUID(),text:'no'},403);
    const wake=f.core.runner.wake.bind(f.core.runner);
    f.core.runner.wake=()=>{};
    const {id}=await phone.call(route+'/send',{requestId:randomUUID(),text:'explain'},202);
    const work=f.core.store.work(id);
    assert.equal(work.status,'queued');
    assert.deepEqual(JSON.parse(work.frozen_config_json),{reviewDiscussion:1,model:'synthetic'});
    await phone.call(route+'/works/'+id+'/steer',{requestId:randomUUID(),text:'change'},409);
    const original=(await owner.runtime.getExecutionStatus(descriptor)).executions.find(w=>w.id===workId);
    const evidenceVersion=original.recovery.evidenceVersion;
    const result=await owner.runtime.abandonSharedSend({descriptor,requestId:workId,confirmed:true,evidenceVersion});
    assert.equal(result.status,'review_released');
    const release=JSON.parse(db.prepare("SELECT result_json FROM idempotency_receipts WHERE json_extract(result_json,'$.status')='review_released'").get().result_json);
    assert.equal(release.evidenceVersion,evidenceVersion);
    assert.equal(release.actorType,'desktop');
    assert.ok(release.reviewedAt);
    assert.equal(f.core.store.work(workId).error_code,'TOOL_EXECUTION_UNCONFIRMED');
    provider.setReply((body,res)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:'<<<[TOOL_REQUEST]>>>\n[[Flowlock::Start]]'}}]})));
    f.core.runner.wake=wake;
    wake();
    await wait(()=>f.core.store.work(id).status==='failed','unsafe output discarded');
    assert.equal(f.core.store.work(id).reply_message_id,null);
    assert.equal(f.core.runner.flowlock.state(key,work.principal).active,false);
    assert.equal(attempts(),1);
    assert.equal(provider.calls.length,1);
    assert.equal(provider.calls[0].tools,undefined);
    assert.equal(f.core.store.hasEffects(id),false);
});

test('a bare 429, billing error and unknown transport are never retry authority',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    chat.config.apiRetries=4;
    const f=await coreFixture(t,chat);
    const phone=await f.mobile();
    for (const [i,code] of [undefined,'insufficient_quota','ambiguous'].entries()) {
        provider.setReply((_body,res)=>code==='ambiguous'?res.destroy():res.writeHead(429).end(JSON.stringify({error:{code}})));
        const {route}=await f.define({topicId:'refusal-'+i});
        const {id}=await phone.call(route+'/send',{requestId:randomUUID(),text:'one attempt'},202);
        await wait(()=>['failed','review_required'].includes(f.core.store.work(id).status),'unconfirmed outcome');
        assert.equal(provider.calls.length,i+1);
        assert.equal(f.core.store.commandReceipt('internal:initial-rate-v1','wait_'+id),undefined);
    }
});

test('desktop notices use a real subscribed WS once and distinguish topic display from queueing', async t=>{
    const {once}=require('node:events');
    const native=require(BOX+'/modules/requestExecutionContext');
    const hub=require(BOX+'/WebSocketServer');
    const WebSocket=require(BOX+'/node_modules/ws');
    const provider=await localProvider(t);
    provider.setReply((_,res)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:'CHECK_RECEIPT'}}]})));
    const {chat,pluginManager}=host(provider,{webSocketServer:hub});
    pluginManager.setWebSocketServer(hub);
    const normal=chat.executeTurn.bind(chat);
    chat.executeTurn=async(...args)=>{
        if(args[0].recoveryAdvice)return normal(...args);
        native.assertDispatch();
        const lost=Error('unknown receipt');
        return native.runToolInvocation({pluginName:'Synthetic',unconfirmedError:lost},async()=>{throw lost;});
    };
    const f=await coreFixture(t,chat,{recoveryAdvice:true});
    hub.initialize(f.server,{coreWsAccess:f.core.remote,vcpKey:'fixture-only',heartbeatEnabled:false});
    hub.setPluginManager(pluginManager);
    const {key,descriptor}=await f.define({});
    const sibling=await f.define({topicId:'sibling'});
    const paired=await f.pair('desktop',['read','execute','notifications']);
    const owner=await f.desktop('notified',paired);
    const headers={authorization:'Bearer '+paired.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const res=await f.request('/core/api/personal/ws-ticket',{headers,body:{channel:'vcplog'}});
    assert.equal(res.status,200);
    const ticket=await res.json();
    const ws=new WebSocket(f.endpoint.replace('https:', 'wss:')+ticket.wsPath,
        {ca:f.certificate,headers:{Origin:f.endpoint,'X-VCP-WS-Ticket':ticket.ticket}});
    const messages=[];
    ws.on('message',raw=>{const msg=JSON.parse(raw);if(msg.data?.tool_name==='Core')messages.push(msg.data.message);});
    try{
        await once(ws,'open');
        const work=await owner.runtime.prepareSharedSend({descriptor,serverSession:true,message:{id:randomUUID(),role:'user',content:'private trigger'}});
        const id=work.serverSession.executionId;
        await wait(()=>messages.length && !f.core.runner.advice.pending.size,'subscribed notification');
        const {store}=f.core;
        const receipt=op=>JSON.parse(store.commandReceipt('internal:work-advice-v1',op+id).result_json);
        const notice=receipt('notice_');
        const actor=store.work(id).principal;
        assert.equal(receipt('device_notice_').device,'queued');
        assert.equal(store.work(id).reply_message_id,null);
        const read=()=>store.db.prepare('SELECT read_seq FROM core_topic_reads WHERE topic_id=? AND principal=?').get(key,actor);
        assert.equal(read(),undefined);
        const path='/core/api/personal/'+key;
        assert.equal((await f.request(path+'/read-marker',{headers,body:{seq:notice.seq}})).status,200);
        assert.equal(read().read_seq,notice.seq);
        assert.equal((await owner.runtime.getExecutionStatus(sibling.descriptor)).otherReviews,1);
        assert.equal((await (await f.desktop('other')).runtime.getExecutionStatus(sibling.descriptor)).otherReviews,undefined);
        for(let i=0;i<2;i++)f.core.runner.advice.start(id);
        await wait(()=>!f.core.runner.advice.pending.size,'no duplicate');
        const {recovery}=(await owner.runtime.getExecutionStatus(descriptor)).executions[0];
        await owner.runtime.abandonSharedSend({descriptor,requestId:id,confirmed:true,evidenceVersion:recovery.evidenceVersion});
        await wait(()=>messages.length===2,'release notice');
        assert.equal(receipt('device_released_').device,'queued');
        assert.equal((await owner.runtime.getExecutionStatus(sibling.descriptor)).otherReviews,undefined);
        assert.equal(provider.calls.length,1);
        assert.equal(messages.length,2);
        assert.doesNotMatch(JSON.stringify(messages),/private trigger/);
    }finally{
        ws.terminate();
        hub.shutdown();
        pluginManager.toolApprovalManager.shutdown();
    }
});

test('versioned pure reads do not block cancellation, incomplete settlement or startup, old error strings do',async t=>{
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat);
    const {core}=f;
    core.runner.beginDrain();
    const {store}=core;
    const {db}=store;
    for(const [i,status] of ['running','cancelling','running','running'].entries()){
        const {key}=await f.define({topicId:'read-'+i});
        const actor=core.local.actor;
        const topic=core.topic(actor,f.workspace,key,'execute');
        const {workId:id}=store.admit(topic,actor.principal,randomUUID(),{text:'fixture'},()=>({config:{}}));
        db.prepare('UPDATE works SET status=?,dispatched=1 WHERE id=?').run(status,id);
        db.prepare(`INSERT INTO work_invocations(id,work_id,plugin_name,status,error_code,effect_evidence)
            VALUES(?,?,?,'error','TOOL_READ_FAILED',?)`).run(randomUUID(),id,'Synthetic',i===2?null:1);
        assert.equal(store.hasEffects(id),i===2);
        if(i===3)assert.equal(store.finishIncomplete(id,'UPSTREAM_INCOMPLETE').status,'failed');
        else core.runner.recover();
        assert.equal(store.work(id).status,['failed','cancelled','review_required','failed'][i]);
    }
    assert.equal(provider.calls.length,0);
});

test('SIGKILL after an explicit refusal leaves one original Work and no free replay permission',async t=>{
    const {spawnSync}=require('node:child_process');
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat);
    const {key}=await f.define({});
    const {core}=f;
    core.runner.beginDrain();
    const topic=core.topic(core.local.actor,f.workspace,key,'execute');
    const {workId:id}=core.store.admit(topic,core.local.actor.principal,randomUUID(),{text:'fixture'},()=>({config:{model:'synthetic'}}));
    const file=require('node:path').join(f.root,'crash.sqlite');
    core.store.db.prepare('VACUUM INTO ?').run(file);
    const child=spawnSync(process.execPath,['-e',`
        const {CoreStore}=require(process.argv[1]+'/core/store');
        const {initialRateLimit}=require(process.argv[1]+'/core/workRecovery');
        const store=new CoreStore(process.argv[2]), id=process.argv[3];
        store.setState(id,'running');
        const gate=initialRateLimit({store},store.work(id),()=>{});
        store.db.prepare("UPDATE works SET dispatched=1 WHERE id=?").run(id);
        gate.before('fixture','{}',false);
        gate.refused('fixture','{}');
        process.kill(process.pid,'SIGKILL');
    `,BOX,file,id],{encoding:'utf8',timeout:5000});
    assert.equal(child.signal,'SIGKILL',child.stderr);
    const {CoreStore}=require(BOX+'/core/store');
    const reopened=new CoreStore(file);
    try{
        const pending=require(BOX+'/core/workRecovery').pendingRefusal;
        const receipt=pending(reopened,reopened.work(id));
        assert.ok(receipt.notBefore>Date.now());
        reopened.recover(()=>true);
        assert.equal(reopened.work(id).status,'queued');
        assert.deepEqual(pending(reopened,reopened.work(id)),receipt);
        assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM works').get().n,1);
        reopened.control(key,'desktop:personal',randomUUID(),id,'cancel');
        assert.equal(pending(reopened,reopened.work(id)),undefined);
        assert.equal(reopened.work(id).status,'cancelled');
    }finally{reopened.db.close();}
});

test('ordinary Work never cycles through fallback candidates after auth, ambiguous or ineligible rate rejection', async t => {
    const provider = await localProvider(t);
    const {chat} = host(provider);
    chat.config.apiRetries = 4;
    chat.config.semanticModelRouter = { isRoutingModel:()=>true, resolveRoute:async()=>({
        active:true, candidates:['synthetic-a','synthetic-b'], selectedModel:'synthetic-a'
    }) };
    const f = await coreFixture(t,chat);
    const phone = await f.mobile();
    for (const [i,code] of [undefined,'insufficient_quota','rate_limit_exceeded','invalid_token'].entries()) {
        const before = provider.calls.length;
        provider.setReply((_body,res)=>res.writeHead(code==='invalid_token'?401:429)
            .end(JSON.stringify({error:{code}})));
        const {route}=await f.define({topicId:'fallback-'+i});
        const {id}=await phone.call(route+'/send',{requestId:randomUUID(),text:'one attempt'},202);
        await wait(()=>f.core.store.work(id).status==='failed','rejection settled');
        assert.deepEqual(provider.calls.slice(before).map(c=>c.model),['synthetic-a']);
    }
});

test('mixed write receipts survive restart as unresolved with child evidence, discussion cannot replay', async t=>{
    const native=require(BOX+'/modules/requestExecutionContext');
    const {receiptFor}=require(BOX+'/modules/fileOperationReceipt');
    const provider=await localProvider(t);
    const {chat}=host(provider);
    let calls=0;
    const turn=chat.executeTurn.bind(chat);
    chat.executeTurn=async (...args)=>{
        if (calls) return turn(...args);
        native.assertDispatch();
        return native.trackToolInvocation({pluginName:'Mixed'}, dispatch=>dispatch((invocation,report)=>{
            calls++;
            report(receiptFor({command1:'WriteFile',command2:'WriteFile'},[
                {index:1,command:'WriteFile',status:'success'}, {index:2,command:'WriteFile',status:'error'}
            ],'error','stdio'));
            throw Error('fixture unknown write');
        }));
    };
    const f=await coreFixture(t,chat);
    const topic=await f.define({});
    const phone=await f.mobile();
    const send=text=>phone.call(topic.route+'/send',{requestId:randomUUID(),text},202);
    const {id}=await send('mix');
    await wait(()=>f.core.store.work(id).status==='review_required','unknown write held');
    const read=()=>{
        const {store}=f.core;
        assert.ok(store.unresolved(id));
        const row=store.db.prepare('SELECT * FROM work_invocations WHERE work_id=?').get(id);
        assert.equal(row.status,'unknown');
        assert.equal(row.error_code,'TOOL_PARTIAL');
        assert.deepEqual(JSON.parse(row.result_json).items.map(x=>x.effect),['accepted','unknown']);
        assert.equal(require(BOX+'/core/workRecovery').readEvidence(store,id)[0].state,'unknown');
        assert.equal(store.work(id).reply_message_id,null);
    };
    read();
    await f.restart();
    read();
    const ask=await send('what happened?');
    await wait(()=>f.core.store.work(ask.id).status==='completed','discussion');
    const explanation=JSON.stringify(provider.calls[0].messages);
    assert.match(explanation,/unknownTools 是其中含有工具执行结果未确认的工作数/);
    assert.match(explanation,/unknownTools.{1,5}1/);
    assert.doesNotMatch(explanation,/FixtureWriter|WriteFile|fixture unknown write/);
    assert.equal(calls,1);
    read();
});
