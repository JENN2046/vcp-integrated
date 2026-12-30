'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createHash,randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {BOX,CHAT,host,localProvider,coreFixture,wait}=require('./fixtures/coreSingleHarness.cjs');
const {provision,attach}=require(BOX+'/modules/commitments/host');

const {key,setup}=require('./fixtures/commitmentSession.cjs');

require('./fixtures/r3Assent.cjs')({setup,scripted,forgeSpace});
require('./fixtures/r3ReviewIdentity.cjs')({setup,scripted,forgeSpace});

test('chat commitments require explicit signed consent and follow the Agent across topics and restarts',async t=>{
    const {f,provider,a,b,c,call,control,state,send,mount,mobile,reader,transport,allow}=await setup(t);
    const goal='请持续跟进月灯项目，等两份材料到齐再报告。';
    const messageId=await send(a,goal);
    const request={kind:'accept',operationId:randomUUID(),expected:0,messageId};
    assert.equal((await state(a)).candidate.id,messageId);
    assert.deepEqual(await control(a,request),{cancelled:true});
    assert.equal((await state(a)).items.length,0);
    allow();
    const steps=[];
    let usedProof;
    const {receipt}=await control(a,request,async body=>{
        steps.push(body.proof?'signed':body.receiptOnly?'inspect':'preview');
        const result=await call(a,'responsibilities',body);
        if(body.proof){usedProof=body;throw Error('simulated lost response');}
        return result;
    });
    assert.deepEqual(steps,['preview','signed','inspect']);
    await assert.rejects(call(a,'responsibilities',usedProof),{code:'RESPONSIBILITY_FORBIDDEN'});
    assert.equal(receipt.version,1);
    assert.deepEqual((await control(a,request)).receipt,receipt);
    await assert.rejects(control(a,{...request,operationId:randomUUID()}),{code:'RESPONSIBILITY_ALREADY_USED'});
    await assert.rejects(control(a,{...request,messageId:'wrong'}),{code:'COMMITMENT_COMMAND_CONFLICT'});
    await assert.rejects(control(b,{...request,operationId:randomUUID()}),{code:'RESPONSIBILITY_SOURCE_INVALID'});
    assert.equal((await state(b)).items[0].goal,goal);
    assert.deepEqual((await state(c)).items,[]);
    assert.equal((await mobile.call(b.route+'/works')).responsibilities.items[0].goal,goal);
    assert.equal((await reader.call(b.route+'/works')).responsibilities,undefined);
    await mobile.call(b.route+'/responsibilities',{request},403);
    await send(b,'诺宝，你还在负责什么？');
    assert.match(JSON.stringify(provider.calls.at(-1).messages),/月灯项目/);
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages.filter(m=>m.role==='system')),/月灯项目/);
    await send(c,'诺宝，你还在负责什么？');
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages),/月灯项目/);
    const second=await send(a,'帮我留意另外的风铃项目');
    await control(a,{...request,operationId:randomUUID(),messageId:second});
    assert.equal((await state(a)).items.length,2);
    const change=(kind,expected)=>({kind,id:receipt.id,expected,operationId:randomUUID()});
    await send(b,'上次让你研究的事情怎么样了？');
    assert.match(JSON.stringify(provider.calls.at(-1).messages),/风铃项目/);
    assert.equal((await state(b)).candidate,undefined);
    await send(b,'聊聊天气。');
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages),/月灯项目/);
    const pause=change('pause',1);
    const tamper=async body=>{
        if(body.proof)body.request={...body.request,kind:'withdraw'};
        return call(b,'responsibilities',body);
    };
    await assert.rejects(control(b,pause,tamper),{code:'RESPONSIBILITY_FORBIDDEN'});
    assert.equal((await state(b)).items.find(i=>i.id===receipt.id).state,'accepted');
    assert.equal((await control(b,pause)).receipt.state,'paused');
    await assert.rejects(control(b,change('pause',1)),{code:'RESPONSIBILITY_CHANGED'});
    await assert.rejects(control(c,change('resume',2)),{code:'RESPONSIBILITY_CHANGED'});
    await f.restart();
    mount();
    assert.equal((await state(a)).items.find(i=>i.id===receipt.id).state,'paused');
    assert.equal((await control(a,change('resume',2))).receipt.state,'accepted');
    const revised=await send(b,'月灯只比较交付日期。');
    await control(b,{...change('revise',3),messageId:revised});
    const item=async()=> (await state(a)).items.find(i=>i.id===receipt.id);
    assert.equal((await item()).goal,'月灯只比较交付日期。');
    f.core.store.db.prepare('UPDATE messages SET deleted=1 WHERE id=?').run(revised);
    assert.equal((await item()).goal,null);
    assert.equal((await control(a,change('withdraw',4))).receipt.state,'withdrawn');
    assert.equal((await control(a,change('revoke',5))).receipt.state,'revoked');
    await assert.rejects(control(a,change('resume',6)),{code:'RESPONSIBILITY_CHANGED'});
    assert.equal((await state(b)).items.length,2);
    await send(b,'你现在负责哪些事？');
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages),/月灯项目|月灯只比较/);
    const ticket=await transport.authenticate();
    await transport.revoke(ticket.session.sessionId);
    await assert.rejects(control(b,change('pause',6)));
});

async function waiting(t,count=2,reviewer,recovery=false,duration=180000,persistent=false) {
    const fixture=await setup(t,true,reviewer,recovery,persistent);
    const {f,a,b,send,state,control}=fixture;
    const messageId=await send(a,'等资料到齐后请帮我检查两个版本的交付日期。');
    const operationId=randomUUID();
    const request={kind:'accept',messageId,operationId,expected:0,wait:{count,until:Date.now()+duration}};
    await control(a,request);
    const info=async()=> (await state(b)).items[0]?.progress;
    const current=()=>f.core.commitments.store.get('nobao',operationId);
    const works=()=>f.core.store.db.prepare("SELECT * FROM works WHERE principal LIKE 'r3:%' AND principal NOT GLOB 'r3:assent:*'").all();
    await wait(()=>current().progress.checked,'initial inspection');
    const dir=(await info()).directory;
    const change=(kind,expected)=>control(b,{kind,expected,id:operationId,operationId:randomUUID()});
    return {...fixture,dir,info,current,works,request,change,tick:()=>{
        const engine=f.core.commitments.progress;engine.hint(operationId);
    }};
}

test('R3 settlement: a failed responsibility commit still returns the exact signed Core release receipt',async t=>{
    const {provider,f,b,dir,current,works,mount,control,state,request,call,transport}=await waiting(t,1);
    provider.setReply((_body,res)=>res.writeHead(503).end('unavailable'));
    await fs.writeFile(dir+'/one.md','source');
    await until(()=>current().progress.state==='unknown',()=>JSON.stringify(current().progress));
    const review=(await state(b)).items[0].review;
    const release={kind:'release',id:request.operationId,expected:1,operationId:randomUUID(),review};
    const ledger=f.core.commitments.store;
    const save=ledger.save.bind(ledger);
    t.mock.method(ledger,'save',item=>{
        if(works()[0].status==='review_released')throw Error('interrupt after Core COMMIT');
        return save(item);
    });
    const steps=[];
    const result=await control(b,release,async body=>{
        steps.push(body.proof?'signed':body.receiptOnly?'inspect':'preview');
        return call(b,'responsibilities',body);
    });
    assert.deepEqual(steps,['preview','signed','inspect']);
    assert.equal(result.receipt.released,true);
    assert(!ledger.prior(release.operationId));
    assert.equal(current().progress.due,null);
    await f.restart();mount();
    await until(()=>current().progress.state==='unresolved',()=>JSON.stringify(current().progress));
    const {session}=await transport.authenticate();
    const inspect=request=>call(b,'responsibilities',{request,sessionId:session.sessionId,receiptOnly:true});
    assert.deepEqual(await inspect(release),result.receipt);
    await assert.rejects(inspect({...release,expected:2}),{code:'COMMITMENT_COMMAND_CONFLICT'});
    await assert.rejects(inspect({...release,operationId:randomUUID()}),{code:'WORK_REVIEW_STALE'});
    assert.equal(works().length,1);
    assert.equal(works()[0].status,'review_released');
    assert.equal(provider.calls.length,2);
});

for(const queued of [false,true])test('R3 settlement: expired first draft renews only before dispatch, queued='+queued,async t=>{
    const {f,a,dir,current,works,control,info,request,provider}=await waiting(t,1,'review',true,3000);
    const engine=f.core.commitments.progress;
    if(queued)t.mock.method(f.core.runner,'backgroundUntil',()=>Date.now()+60000);
    else t.mock.method(engine,'busy',item=>!!item.progress.pending);
    await fs.writeFile(dir+'/one.txt','waiting');
    await until(()=>current().progress.pending?.phase==='draft',()=>JSON.stringify(current().progress));
    await until(()=>current().progress.state==='expired',()=>JSON.stringify(current().progress));
    assert.equal(works().length,queued?1:0);
    if(queued)assert.equal(works()[0].status,'cancelled');
    assert.equal(provider.calls.length,1);
    assert(!current().progress.pending);
    const view=await info();
    assert.equal(view.renewableGrant,request.operationId);
    const result=await control(a,{kind:'renew',id:request.operationId,operationId:randomUUID(),
        expected:1,grant:view.renewableGrant,from:view.until,wait:{count:1,until:Date.now()+60000}});
    assert.equal(result.receipt.version,2);
});

test('R3 settlement: expiry waits for in-flight cancellation without a timer spin',async t=>{
    const {f,dir,current,works,provider}=await waiting(t,1,'review',true,3000);
    provider.setReply(()=>{});
    const runner=f.core.runner,cancel=runner.cancel.bind(runner);
    const calls=[];
    t.mock.method(runner,'cancel',(...args)=>{
        calls.push(Date.now());
        if(calls.length===1)setTimeout(()=>cancel(...args),750);
    });
    await fs.writeFile(dir+'/one.txt','waiting');
    await until(()=>!!works()[0]?.reply_message_id,()=>JSON.stringify(current().progress));
    assert(calls.length>0);
    assert(calls.every((at,i)=>!i || at-calls[i-1]>=400),JSON.stringify(calls));
    assert.equal(current().progress.state,'expired');
    assert.equal(current().progress.due,null);
    assert.equal(provider.calls.length,2);
});

test('R3 settlement: expiration after private staging retains bytes and permits signed release without publication',async t=>{
    const {f,a,b,dir,current,works,request,provider,control,state,call,mount}=await waiting(t,1,'review',true,3000);
    provider.setReply((_body,res)=>res.end(JSON.stringify({
        choices:[{message:{role:'assistant',content:'PRIVATE_STAGED_DRAFT_72'},finish_reason:'stop'}]
    })));
    t.mock.method(f.core.store,'finish',()=>{throw Error('interrupted after staging');});
    t.mock.method(f.core.runner,'deferRecovery',()=>{});
    await fs.writeFile(dir+'/one.txt','waiting');
    await until(()=>!!works()[0]?.pending_final_json,()=>JSON.stringify(current().progress));
    const w=works()[0];
    await f.stopCore();
    await delay(Math.max(0,request.wait.until-Date.now()+30));
    await f.restart();mount();
    await until(()=>works()[0]?.status==='review_required',()=>JSON.stringify(current().progress));
    const preserved=()=>JSON.parse(f.core.store.commandReceipt(w.principal,'fenced_draft_'+w.id).result_json);
    assert.equal(preserved().staged,w.pending_final_json);
    assert.equal(works()[0].pending_final_json,null);
    const review=(await state(b)).items[0].review;
    const result=await control(b,{kind:'release',id:request.operationId,expected:1,operationId:randomUUID(),review});
    assert.equal(result.receipt.released,true);
    await f.restart();mount();
    assert.equal(works()[0].status,'review_released');
    assert.equal(preserved().staged,w.pending_final_json);
    assert.equal(provider.calls.length,2);
    assert.match(preserved().staged,/PRIVATE_STAGED_DRAFT_72/);
    assert.doesNotMatch(JSON.stringify((await call(a,'messages')).messages),/PRIVATE_STAGED_DRAFT_72/);
    const notice=f.core.store.db.prepare('SELECT history_metadata_json FROM messages WHERE id=?').get('reply_'+w.id);
    if(notice)assert.equal(JSON.parse(notice.history_metadata_json).missingReplyNotice,true);
});

test('I6: a missing responsibility store preserves chat and independent signer revocation',async t=>{
    const {f,a,ctx,call,send,mount,transport,works,current,dir}=await waiting(t,1);
    const root=ctx.VCP_CORE_R3_HOME;
    await f.restart();
    const missing={...ctx,VCP_CORE_R3_HOME:root+'/absent',VCP_CORE_R3_REGISTRY:root+'/signers'};
    assert.throws(()=>attach(f.core,f.endpoint,missing),{code:'COMMITMENT_STORE_MISSING'});
    f.core.commitmentUnavailable=true;
    f.core.remoteDesktopRouter=f.core.remote.router('desktop');
    assert.equal((await call(a,'works')).responsibilityUnavailable,true);
    await send(a,'普通聊天仍可进行。');
    const ticket=await transport.authenticate();
    assert.equal((await transport.revoke(ticket.session.sessionId)).revoked,true);
    await assert.rejects(transport.enroll(),{code:'TRUSTED_CLIENT_NOT_PROVISIONED'});
    await fs.writeFile(dir+'/ready.txt','材料已到');
    await f.restart();mount();
    await wait(()=>current().progress.state==='blocked','restored store checks revocation');
    assert.equal(works().length,0);
});

test('I6: mismatched Core bindings and declared restoration never open a responsibility store',async t=>{
    const {ctx,f}=await setup(t,true);
    const {CommitmentStore}=require(BOX+'/modules/commitments/store');
    const file=ctx.VCP_CORE_R3_HOME+'/responsibilities.sqlite';
    await f.restart();
    assert.throws(()=>new CommitmentStore({file,restoring:true},{}),{code:'COMMITMENT_RESTORE_REVIEW_REQUIRED'});
    assert.throws(()=>attach(f.core,f.endpoint,{...ctx,VCP_CORE_R3_FINGERPRINT:key().fingerprint}),
        {code:'COMMITMENT_BINDING_CHANGED'});
    assert(!f.core.remote.trustedHuman);
    const foreign={workspace:f.workspace,remote:{},store:{storageId:randomUUID()}};
    assert.throws(()=>attach(foreign,f.endpoint,ctx),{code:'COMMITMENT_BINDING_CHANGED'});
    assert(!foreign.commitments);
    assert(!f.core.commitments);
});

test('I6: losing the paired desktop does not extend its rights or retire a separate signed grant',async t=>{
    const {f,a,desktop,call,dir,current,works,mobile}=await waiting(t,1);
    const {administer}=require(BOX+'/core/pairDevice');
    const env={VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint};
    const device=administer(env,['list']).find(row=>row.id===desktop.deviceId);
    assert.throws(()=>f.core.remote.actor({...device,expires:Date.now()},'desktop',f.workspace,'read'),{code:'PAIR_REQUIRED'});
    assert.equal(administer(env,['revoke',desktop.deviceId]).revoked,true);
    await assert.rejects(call(a,'works'),{code:'PAIR_REQUIRED'});
    await fs.writeFile(dir+'/ready.txt','新版本');
    await wait(()=>current().progress.state==='delivered','signed grant independent of chat session');
    assert.equal(works().length,1);
    assert.equal((await mobile.call(a.route+'/works')).responsibilities.items[0].id,current().id);
});

test('I6: an unreadable grant pauses dispatch, preserves ordinary chat and is checked again',async t=>{
    const {f,a,send,current,works,dir,tick}=await waiting(t,1);
    const signer=t.mock.method(f.core.commitments.admission,'client',()=>{throw Error('offline');});
    await fs.writeFile(dir+'/ready.txt','新版本');
    tick();
    await wait(()=>current().progress.state==='retry','offline grant');
    assert(current().progress.due>Date.now());
    await send(a,'普通聊天仍可用。');
    assert.equal(works().length,0);
    signer.mock.restore();
    tick();
    await wait(()=>current().progress.state==='delivered','grant verified again');
    assert.equal(works().length,1);
});

test('signed inbox freezes the topic author limits before dispatch without changing the grant',async t=>{
    const {f,provider,current,dir,tick,works}=await waiting(t,1);
    const before=structuredClone(current().progress.policy);
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'synthetic',systemPrompt:'Synthetic.',
        maxOutputTokens:5700,contextTokenLimit:91000}});
    await fs.writeFile(dir+'/fixture.md','Synthetic source');
    tick();
    await wait(()=>current().progress.state==='delivered','signed inbox');
    assert.deepEqual(current().progress.policy,before);
    assert.deepEqual(JSON.parse(works()[0].frozen_config_json).authorLimits,{maxOutputTokens:5700,contextTokenLimit:91000});
    assert.equal(provider.calls.at(-1).max_tokens,5700);
    assert(!Object.hasOwn(provider.calls.at(-1),'contextTokenLimit'));
});

test('one signed inbox survives restart, merges wakeups, appends one reply and never invents a user turn',async t=>{
    const {provider,f,a,dir,info,current,works,mount,call,tick}=await waiting(t);
    const input='交付日期待确认';
    await fs.writeFile(dir+'/A.txt',input);
    await fs.writeFile(dir+'/duplicate.md',input);
    await wait(()=>current().progress.count===1,'first arrival');
    await fs.unlink(dir+'/duplicate.md');
    assert.equal(provider.calls.length,1);
    await f.restart();mount();
    await wait(()=>f.core.commitments.progress.watches.size===1,'watch restored');
    await fs.writeFile(dir+'/B.md','正式交付日是周二');
    for(let i=0;i<8;i++)tick();
    await wait(()=>works().length>0,'admit');
    await wait(()=>!['running','queued'].includes(works()[0].status),'settle');
    assert.deepEqual(works().map(w=>[w.status,w.error_code,w.dispatched]),[['completed',null,1]]);
    await wait(()=>current().progress.state==='delivered','domain delivery');
    const record=await info();
    assert.equal(record.last.work,works()[0].id);
    assert.equal(record.last.refs.length,2);
    const stats=async owner=>(await f.core.trajectory.list(a,{principal:'desktop:test'},200,undefined,[],owner)).records;
    assert.deepEqual(await stats(false),[]);
    const traces=await stats(true);
    assert.equal(provider.assentCalls.length,1);
    assert.equal(traces.length,provider.assentCalls.length+1);
    assert.equal(traces.at(-1).source.workId,record.last.work);
    for(const trace of traces){
        assert.equal(trace.source.kind,'commitment');
        assert.equal(trace.source.metadataOnly,true);
        assert.equal(trace.status,'completed');
        assert.deepEqual(trace.request.messages,[]);
        assert.ok(!trace.response?.text && !trace.response?.reasoningText && !trace.response?.toolCalls.length);
        assert.ok(!JSON.stringify(trace).includes(input));
    }
    const {messages}=await call(a,'messages');
    assert.deepEqual(messages.map(m=>m.role),['user','assistant','assistant']);
    assert.equal(messages.at(-1).id,record.last.reply);
    assert.match(JSON.stringify(provider.calls[1]),/周二/);
    await f.restart();mount();
    tick();tick();
    await wait(()=>current().progress.checked>record.checked,'checked again');
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,2);
});

test('revoke while waiting blocks execution, signed count may not be widened',async t=>{
    const {dir,change,works,provider,call,a,control,send}=await waiting(t);
    await fs.writeFile(dir+'/a.md','foo');
    await change('revoke',1);
    await fs.writeFile(dir+'/b.md','bar');
    const messageId=await send(a,'请持续跟进其他材料');
    const request={kind:'accept',messageId,operationId:randomUUID(),expected:0,wait:{count:2,until:Date.now()+180000}};
    await assert.rejects(control(a,request,body=>{
        if(body.proof)body.request={...body.request,wait:{...body.request.wait,count:1}};
        return call(a,'responsibilities',body);
    }),{code:'RESPONSIBILITY_FORBIDDEN'});
    assert.equal(works().length,0);
    assert.equal(provider.calls.length,2);
});

test('ambiguous dispatch stays blocked across restart and signed release does not resubmit',async t=>{
    const {provider,f,b,dir,info,current,works,mount,control,state,request,tick}=await waiting(t,1);
    provider.setReply((_body,res)=>res.writeHead(503).end('busy'));
    await fs.writeFile(dir+'/a.txt','a');
    await wait(()=>works()[0]?.status==='review_required','unknown dispatch');
    await f.restart();mount();
    await wait(()=>current().progress.state==='unknown','blocked');
    const review=(await state(b)).items[0].review;
    assert.equal(review.work,works()[0].id);
    const held=await info();
    assert.equal(held.due,null);
    assert.match(held.label,/已停止重发.*签署人.*桌面.*不会重发/);
    const release={kind:'release',id:request.operationId,expected:1,operationId:randomUUID(),review};
    await assert.rejects(control(b,{...release,review:{...review,version:'0'.repeat(64)}}),{code:'WORK_REVIEW_STALE'});
    assert.equal((await control(b,release)).receipt.released,true);
    tick();
    await wait(()=>current().progress.state==='unresolved','retained');
    assert.equal((await info()).unresolved.work,review.work);
    assert.equal(works()[0].status,'review_released');
    assert.equal(provider.calls.length,2);
    assert.equal(works().length,1);
});

test('pause stops a pending arrival, resume rechecks it and revoke fences a late provider reply',async t=>{
    const {provider,f,a,dir,current,works,change,call}=await waiting(t,1);
    await change('pause',1);
    await fs.writeFile(dir+'/a.txt','a');
    f.core.commitments.progress.tick();
    assert.equal(provider.calls.length,1);
    let reply;
    provider.setReply((_body,res)=>{reply=()=>res.end(JSON.stringify({
        choices:[{message:{role:'assistant',content:'late'},finish_reason:'stop'}]}));});
    await change('resume',2);
    await wait(()=>!!reply,'provider dispatched');
    const [work]=works();
    const row=(await call(a,'works')).works.find(w=>w.id===work.id);
    assert.equal(row.responsibilityWork,true);
    const steer='works/'+work.id+'/steer';
    await assert.rejects(call(a,steer,{requestId:randomUUID(),text:'unsigned change'}),{code:'WORK_CONTROL_FORBIDDEN'});
    const mobile=await f.mobile();
    await mobile.call(a.route+'/'+steer,{requestId:randomUUID(),text:'unsigned mobile change'},403);
    assert.equal(works()[0].steering_count,0);
    await change('revoke',3);
    reply();
    await wait(()=>works()[0]?.status==='review_required','late reply fenced');
    assert.equal(current().state,'revoked');
    assert.equal((await call(a,'messages')).messages.length,2);
    assert.equal(provider.calls.length,2);
});

test('a folder cannot import unrelated files via links or an oversized input',async t=>{
    const {dir,provider,current,request}=await waiting(t,1);
    const inbox=require(BOX+'/modules/commitments/inbox');
    const root=require('node:path').dirname(require('node:path').dirname(dir));
    await fs.symlink('/dev/null',dir+'/alias.txt');
    assert.throws(()=>inbox.snapshot(root,request.operationId),{code:'INVALID_INBOX_FILE'});
    await fs.unlink(dir+'/alias.txt');
    await fs.writeFile(dir+'/large.txt','x'.repeat(50000));
    assert.throws(()=>inbox.snapshot(root,request.operationId),{code:'SOURCE_LIMIT'});
    await wait(()=>current().progress.state==='retry','retry deadline');
    assert(current().progress.due>Date.now());
    assert.equal(provider.calls.length,1);
});

test('a signed I2 record never runs implicitly; enabling from another topic binds its source, expiry and actual model',async t=>{
    const {f,provider,a,b,send,state,control}=await setup(t,true);
    const id=randomUUID();
    const messageId=await send(a,'等待文件并继续。');
    await control(a,{kind:'accept',messageId,operationId:id,expected:0});
    assert.equal((await state(b)).items[0].progress,undefined);
    await control(b,{kind:'enable',operationId:randomUUID(),id,expected:1,wait:{count:1,until:Date.now()+650}});
    const current=()=>f.core.commitments.store.get('nobao',id);
    await wait(()=>current().progress.checked,'first inspection');
    const p=current().progress;
    assert.equal(p.policy.model,'synthetic');
    await fs.writeFile(p.policy.directory+'/a.md','too late');
    await wait(()=>current().progress.state==='expired','expiry');
    assert.equal(current().progress.due,null);
    assert.equal(provider.calls.length,1);
});

test('a signed reader in another topic preserves the original idle Flowlock and delivers once',async t=>{
    const {dir,current,provider,works,a,b,call,tick,f}=await waiting(t,1);
    await call(b,'flowlock',{action:'start',immediate:false,requestId:randomUUID()});
    const row=()=>f.core.store.db.prepare('SELECT * FROM core_flowlock WHERE owner_id=?').get('nobao');
    const before=row();
    assert.equal(before.conversation_id,b.key);
    assert.equal(before.due_at,null);
    await fs.writeFile(dir+'/in.md','本次合成预计周二到达。');
    await wait(()=>current().progress.state==='delivered','independent signed inbox');
    assert.equal(works().length,1);
    assert.equal(works()[0].conversation_id,a.key);
    assert.equal(works()[0].status,'completed');
    assert.equal(provider.calls.length,2);
    assert.deepEqual(row(),before);
    const checked=current().progress.checked;
    tick();
    await wait(()=>current().progress.checked>checked,'unchanged inventory');
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,2);
    const engine=f.core.commitments.progress;
    for(const [policy,expected] of [
        [{method:'public-tree-v1'},false],
        [{method:'public-tree-v1',trial:'bound'},true],
        [{method:'native-workspace-v1',access:'read'},false],
        [{method:'native-workspace-v1',access:'edit'},true],
        [{method:'other'},true]
    ])assert.equal(engine.busy({owner:'nobao',progress:{policy}},a),expected);
    await call(b,'flowlock',{action:'stop',requestId:randomUUID()});
    assert.equal(row(),undefined);
});

test('Flowlock remains the sole owner until released, stale approval and duplicate content do not dispatch',async t=>{
    const {dir,current,f,provider,tick,works,a}=await waiting(t,1);
    const db=f.core.store.db;
    db.prepare('INSERT INTO core_flowlock(owner_id,conversation_id,principal,epoch,delay_seconds) VALUES (?,?,?,?,?)')
        .run('nobao',a.key,'desktop:fixture',randomUUID(),60);
    await fs.writeFile(dir+'/v1.md','approved contents');
    await wait(()=>current().progress.state==='busy','guarded by Flowlock');
    assert.equal(works().length,0);
    assert.equal(provider.calls.length,1);
    db.prepare("DELETE FROM core_flowlock WHERE owner_id='nobao'").run();
    const chat=f.core.runner.chat;
    const turn=chat.executeTurn.bind(chat);
    t.mock.method(chat,'executeTurn',async (args,sink)=>{
        if(args.authorizeTextAttempt) await fs.writeFile(dir+'/v1.md','changed before the wire');
        return turn(args,sink);
    });
    tick();
    await wait(()=>current().progress.state==='blocked','outbound seal');
    assert.equal(works()[0].dispatched,0);
    assert.equal(provider.calls.length,1);
});

test('missed notifications recover from the durable deadline, and a lost admission link reconciles through Core',async t=>{
    const {f,provider,dir,current,works,request,mount}=await waiting(t,1);
    const engine=f.core.commitments.progress;
    engine.unwatch(request.operationId);
    await fs.writeFile(dir+'/one.txt','material');
    const original=f.core.store.admit.bind(f.core.store);
    let admitted=0;
    t.mock.method(f.core.store,'admit',(...args)=>{
        const response=original(...args);
        admitted++;
        throw Object.assign(Error('lost response'),{code:'RECEIPT_LOST'});
    });
    // Advance just the test clock deadline. No event is delivered.
    engine.store.db.prepare('UPDATE responsibilities SET due=? WHERE id=?').run(Date.now(),request.operationId);
    engine.schedule();
    await wait(()=>current().progress.error==='RECEIPT_LOST','lost response');
    assert.equal(works().length,1);
    await f.restart();mount();
    await wait(()=>current().progress.state==='delivered','reconciled original');
    assert.equal(works().length,1);
    assert.equal(admitted,1);
    assert.equal(provider.calls.length,2);
});

function researchFixture(t,f,fixture={}) {
    const {PublicTree}=require(BOX+'/modules/commitments/upstream');
    const pm=f.core.runner.chat.config.pluginManager;
    const manifest=JSON.parse(require('fs').readFileSync(BOX+'/Plugin/R3Source/plugin-manifest.json.block'));
    pm.plugins.set('R3Source',manifest);
    pm.serviceModules.set('R3Source',{module:require(BOX+'/Plugin/R3Source/index.cjs')});
    t.after(()=>{pm.plugins.delete('R3Source');pm.serviceModules.delete('R3Source');});
    const entries=fixture.entries||new Map([['alpha.js','1'.repeat(40)],['beta.md','2'.repeat(40)]]);
    const version={head:'a'.repeat(40)};
    t.mock.method(PublicTree.prototype,'observe',fixture.observe||async function(){this.check();return version;});
    t.mock.method(PublicTree.prototype,'catalog',async()=>({entries,changed:[]}));
    t.mock.method(PublicTree.prototype,'read',fixture.read||(async (_,name)=>name==='alpha.js'?'see beta.md':'change confirmed'));
    return version;
}
const requestTool=(cmd,params={})=>['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」R3Source「末」,','command:「始」'+cmd+'「末」,',
    ...Object.entries(params).map(([k,v])=>k+':「始」'+v+'「末」,'),
    '<<<[END_TOOL_REQUEST]>>>'].join('\n');
function scripted(provider,turns){
    provider.setReply((_body,res)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:turns.shift()||'Unexpected'}}]})));
}

test('the same public commit supports different Agent-selected sources, follow-up and a bounded opportunity',async t=>{
    const {provider,f,a,b,control,state,send}=await setup(t,true);
    researchFixture(t,f);
    const messageId=await send(a,'持续核查公开上游的第一个问题。');
    const id=randomUUID();
    const research={until:Date.now()+100000};
    scripted(provider,[requestTool('Find',{query:'alpha'}),requestTool('Read',{path:'alpha.js'}),
        requestTool('Read',{path:'beta.md'}),requestTool('Opportunity',{path:'beta.md',value:'一个新问题',next:'核实兼容性'}),'核对了 alpha.js 及 beta.md。']);
    const intent={kind:'accept',operationId:id,expected:0,messageId,research};
    await control(a,intent);
    const item=()=>f.core.commitments.store.get('nobao',id);
    await wait(()=>!!item().progress.last||['unknown','blocked'].includes(item().progress.state),'public study');
    const inspect=()=>f.core.store.db.prepare("SELECT status,error_code FROM works WHERE principal GLOB 'r3:*' AND principal NOT GLOB 'r3:assent:*'").all();
    assert.equal(item().progress.state,'delivered',JSON.stringify(inspect()));
    const p=(await state(b)).items[0].progress;
    assert.deepEqual(p.last.refs.map(v=>v.name),['alpha.js','beta.md']);
    assert.equal(p.opportunities.length,1);
    assert.equal((await state(a)).items.length,1);
    const calls=provider.calls.length;
    f.core.commitments.progress.hint(id);
    await wait(()=>item().progress.checked>p.checked,'unchanged');
    assert.equal(provider.calls.length,calls);
    const msg=await send(b,'换一个问题，只查第二份材料');
    scripted(provider,[requestTool('Read',{path:'beta.md'}),'独立核对 beta.md。']);
    await control(b,{kind:'revise',id,expected:1,operationId:randomUUID(),messageId:msg,research});
    await wait(()=>!!item().progress.last,'same revision, new intent');
    assert.deepEqual(item().progress.last.refs.map(r=>r.name),['beta.md']);
    assert.equal(inspect().length,2);
});

test('public investigation can consult native AA and revisit its previous report with TopicMemo',async t=>{
    const {provider,f,a,control,state,send}=await setup(t,true);
    const version=researchFixture(t,f);
    await specialist(t,f,'交叉复核');
    const messageId=await send(a,'持续关注上游，发现证据时核实。');
    const id=randomUUID();
    const tool=(name,args)=>requestTool('check',args).replace('R3Source',name).replace('command:「始」check「末」,','');
    const aa=tool('AgentAssistant',{agent_name:'交叉复核',temporary_contact:'true',prompt:'check alpha.js'});
    scripted(provider,[requestTool('Read',{path:'alpha.js'}),aa,'核查员返回反证','第一份已交付的结论，依据 alpha.js。']);
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+100000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const debug=()=>JSON.stringify([f.core.store.db.prepare('SELECT plugin_name,status,error_code FROM work_invocations').all(),
        f.core.store.db.prepare("SELECT status,error_code FROM works").all()]);
    await wait(()=>current().state==='delivered'||current().state==='unknown','AA');
    assert.equal(current().state,'delivered',debug());
    assert.match(JSON.stringify(provider.calls.at(-1).messages),/核查员返回反证/);
    assert.deepEqual(current().policy.peers,[{name:'交叉复核',baseName:'SECOND_READER'}]);
    assert.match(provider.calls[1].messages[0].content,/交叉复核/);
    assert.doesNotMatch(provider.calls[1].messages[0].content,/其他渠道|歧义伙伴/);
    version.head='b'.repeat(40);
    scripted(provider,[tool('TopicMemo',{command:'GetTopicContent'}),requestTool('Read',{path:'beta.md'}),'第二份结论，依据 beta.md。']);
    f.core.commitments.progress.hint(id);
    await wait(()=>current().head===version.head||current().state==='unknown','memory');
    assert.equal(current().head,version.head,debug());
    assert.match(JSON.stringify(provider.calls.at(-1).messages),/第一份已交付的结论/);
    assert.equal((await state(a)).items.length,1);
});

test('public tools only normalize a plain numeric line for a signed read and never deliver a raw tool request',async t=>{
    const {provider,f,a,send,control}=await setup(t,true);
    researchFixture(t,f);
    const id=randomUUID();
    const plain=requestTool('Read',{path:'beta.md'}).replace('<<<[END_TOOL_REQUEST]>>>','line:650\n<<<[END_TOOL_REQUEST]>>>');
    const messageId=await send(a,'请持续跟踪这次变化。');
    scripted(provider,[requestTool('Read',{path:'alpha.js'}),plain,'已核对 beta.md']);
    await control(a,{kind:'accept',operationId:id,expected:0,messageId,research:{until:Date.now()+90000}});
    const status=()=>f.core.commitments.store.get('nobao',id).progress;
    await wait(()=>status().state==='delivered'||status().state==='unknown','repaired delivery');
    assert.equal(status().state,'delivered');
    const outOfRange=status().last.refs.find(r=>r.name==='beta.md');
    assert.equal(outOfRange.searches[0].line,650);
    assert.deepEqual(outOfRange.lines,[]);
    const turn=require(BOX+'/modules/commitments/investigation').Investigation.prototype;
    assert.throws(()=>turn.record(plain),{code:'R3_INCOMPLETE_TOOL_TURN'});
    const unrelated=plain.replace('R3Source','Other');
    assert.equal(turn.normalize(unrelated),unrelated);
    assert.equal(turn.normalize(plain.replace('650','foo')),plain.replace('650','foo'));
});

test('public tools cannot turn an unauthorized operation or repeated evidence into a delivery',async t=>{
    const {f,provider,a,send,control}=await setup(t,true);
    researchFixture(t,f);
    const id=randomUUID(),messageId=await send(a,'持续跟进公开版本');
    const read=requestTool('Read',{path:'alpha.js'});
    scripted(provider,[read,read.replace('R3Source','FileOperator'),'不应交付']);
    await control(a,{kind:'accept',operationId:id,expected:0,messageId,research:{until:Date.now()+90000}});
    const status=()=>f.core.commitments.store.get('nobao',id).progress;
    await wait(()=>['unknown','blocked'].includes(status().state),'denied action');
    assert(!status().last);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM work_invocations WHERE plugin_name='FileOperator'").get().n,0);
    assert.equal(provider.calls.length,3);
});

test('public tools cannot widen the source via a path, private documents, executable hooks or a late response',async t=>{
    const {allowed,excerpt}=require(BOX+'/modules/commitments/upstream');
    for(const name of ['../server.js','/server.js','a/../b.js','dailynote/s.md','Agent/secret.md','config.env',
        'keys.pem','dist/code.js','foo/.git/hooks/my.js','test.js\n'])assert.equal(allowed(name),false,name);
    assert.deepEqual(excerpt('a\nb','',20).lines,[]);
    assert.deepEqual(excerpt('a\nb','miss').lines,[]);
    assert.equal(allowed('Plugin/能力/README.md'),true);
    const {f,provider,a,b,send,control,call}=await setup(t,true);
    const started=Promise.withResolvers(),release=Promise.withResolvers();
    // Install one mock per method so later Git history tests see the real observer.
    researchFixture(t,f,{async observe(){
        started.resolve();await release.promise;this.check();return {head:'b'.repeat(40)};
    }});
    const id=randomUUID(),messageId=await send(a,'请持续跟踪变更。');
    const request={kind:'accept',messageId,expected:0,operationId:id,research:{until:Date.now()+90000}};
    await assert.rejects(control(a,request,body=>call(a,'responsibilities',body.proof?
        {...body,request:{...request,research:{until:request.research.until+10}}}:body)),{code:'RESPONSIBILITY_FORBIDDEN'});
    await control(a,request);await started.promise;
    await control(b,{kind:'revoke',id,expected:1,operationId:randomUUID()});
    release.resolve();
    await new Promise(resolve=>setImmediate(resolve));
    const item=f.core.commitments.store.get('nobao',id);
    assert.equal(item.state,'revoked');
    assert.equal(item.progress.due,null);
    assert.equal(provider.calls.length,1);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM works WHERE principal GLOB 'r3:*' AND principal NOT GLOB 'r3:assent:*'").get().n,0);
});

test('public tools reject a repeated result and cannot publish a claim from directory listings alone',async t=>{
    const {f,provider,a,control,send}=await setup(t,true);
    researchFixture(t,f);
    const messageId=await send(a,'持续跟踪公开资料。'),id=randomUUID();
    scripted(provider,[requestTool('Find',{query:'alpha'}),requestTool('Find',{query:'alpha.js'}),'不应继续推理']);
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+120000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    await wait(()=>current().state==='unknown','duplicate stopped');
    assert.equal(provider.calls.length,3);
    assert.equal(current().last,undefined);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM messages WHERE role='assistant'").get().n,1);
});

test('public investigation recovers a malformed outstanding request after tool use without submitting it again',async t=>{
    const {provider,f,a,control,send}=await setup(t,true);
    researchFixture(t,f);
    const messageId=await send(a,'持续跟踪这个问题。'),id=randomUUID();
    const malformed=requestTool('Read',{path:'beta.md'}).replace('<<<[END_TOOL_REQUEST]>>>','line:not-a-number\n<<<[END_TOOL_REQUEST]>>>');
    scripted(provider,[requestTool('Read',{path:'alpha.js'}),malformed,'只查证了 alpha.js，未验证其他来源。']);
    await control(a,{kind:'accept',operationId:id,expected:0,messageId,research:{until:Date.now()+120000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    await wait(()=>['delivered','unknown'].includes(current().state),'corrected finish');
    assert.equal(current().state,'delivered');
    assert.deepEqual(current().last.refs.map(r=>r.name),['alpha.js']);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,1);
    assert.match(JSON.stringify(provider.calls.at(-1).messages),/工具未执行/);
});

test('public investigation retains a cited report suggestion, never creates another responsibility and respects expiry',async t=>{
    const {provider,f,a,b,state,send,control}=await setup(t,true);
    researchFixture(t,f);
    const id=randomUUID(),messageId=await send(a,'持续关注上游并给出建议。');
    const answer='建议复用已有流程。\n- **path**：`alpha.js`\n- **value**：保留交付原件\n- **next**：核实实际版本';
    scripted(provider,[requestTool('Read',{path:'alpha.js'}),answer]);
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+90000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    await wait(()=>current().state==='delivered','suggestion projected');
    const list=await state(b);
    assert.equal(list.items.length,1);
    const [note]=list.items[0].progress.opportunities;
    assert.equal(note.source.name,'alpha.js');
    assert.equal(note.next,'核实实际版本');
    const {suggestion}=require(BOX+'/modules/commitments/investigation');
    const annotated=answer.replace('`alpha.js`','`alpha.js`（本次实际读取第 1–50 行；其他文件未读取）');
    assert.deepEqual(suggestion(annotated,[note.source],note.head),suggestion(answer,[note.source],note.head));
    assert.equal(suggestion(answer.replace('`alpha.js`','`alpha.js`（或 beta.js）'),[note.source],note.head),undefined);
    assert.equal(suggestion(annotated.replace('alpha.js','unknown.js'),[note.source],note.head),undefined);
    assert.equal(suggestion(answer.replace('alpha.js','unknown.js'),[note.source],note.head),undefined);
    assert.equal(suggestion(answer+'\npath: alpha.js',[note.source],note.head),undefined);
    assert.equal(suggestion(answer,[{...note.source,lines:[]}],note.head),undefined);
    const clock=t.mock.method(Date,'now',()=>note.until+1);
    try {assert.deepEqual(f.core.commitments.progress.describe({progress:current(),state:'accepted',current:{topic:a.key}},{kind:'mobile'}).opportunities,[]);}
    finally {clock.mock.restore();}
});

const decision=(value,reason,issue='none',basis=['E1','E2'])=>JSON.stringify({decision:value,reason,issue,basis});
const approve=decision('pass','已根据签字版核对。');
const reject=decision('revise','E2 为终版，排期应为周二。','version');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,describe) {
    for(let i=0;i<500;i++){if(await fn())return;await delay(16);}
    assert.fail(describe());
}
async function documents(dir) {
    await fs.writeFile(dir+'/A.txt','草稿：周一交付');
    await fs.writeFile(dir+'/B.md','已签字的终版取代草稿，周二交付。');
}
test('I5: a rejected draft stays private, revision is independently checked and published exactly once',async t=>{
    const {provider,dir,current,works,a,call,f,mount,tick,info}=await waiting(t,2,'reviewer');
    scripted(provider,['周一交付 E1。',reject,'终版 E2 取代 E1，周二交付。',approve]);
    await documents(dir);
    await until(()=>current().progress.state==='delivered',()=>JSON.stringify([current(),works().map(w=>[w.status,w.error_code])]));
    assert.deepEqual(provider.calls.slice(1).map(r=>r.model),['synthetic','reviewer','synthetic','reviewer']);
    assert.match(JSON.stringify(provider.calls[3].messages),/E2 为终版/);
    const result=await call(a,'messages');
    assert.deepEqual(result.messages.map(m=>m.role),['user','assistant','assistant']);
    assert.equal(result.messages.at(-1).content,'终版 [E2] 取代 [E1]，周二交付。');
    assert.deepEqual((await info()).last.checks.map(c=>c.decision),['revise','pass']);
    assert.equal(works().filter(w=>w.reply_message_id).length,1);
    const checked=current().progress.checked;
    await f.restart();mount();tick();
    await until(()=>current().progress.checked>checked,()=>JSON.stringify(current()));
    assert.equal(provider.calls.length,5);
    assert.equal((await call(a,'messages')).messages.length,3);
});

test('I5: PWA can request a pause, cannot apply it or bypass the controller, and a second topic sees the signed result',async t=>{
    const {a,b,c,mobile,reader,state,send,control,f}=await setup(t,true,'reviewer');
    const messageId=await send(a,'请持续关注这份资料。'),id=randomUUID();
    await control(a,{kind:'accept',messageId,operationId:id,expected:0});
    const request={action:'pause',id,version:1,operationId:randomUUID()};
    const route='/responsibility-request';
    await reader.call(b.route+route,request,403);
    await mobile.call(c.route+route,request,409);
    const proposed=await mobile.call(b.route+route,request);
    assert(proposed.pending);
    assert.deepEqual(await mobile.call(b.route+route,request),proposed);
    const before=(await state(a)).items[0];
    assert.equal(before.state,'accepted');
    assert.equal(before.proposal.action,'pause');
    assert.equal(before.version,1);
    await control(a,{kind:'pause',id,expected:1,operationId:randomUUID()});
    const after=(await mobile.call(b.route+'/works')).responsibilities.items[0];
    assert.equal(after.state,'paused');assert(!after.proposal);
    await mobile.call(b.route+route,{...request,operationId:randomUUID()},409);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM works WHERE principal GLOB 'r3:*' AND principal NOT GLOB 'r3:assent:*'").get().n,0);
});

test('I5: a newer source invalidates a late approval and a material-free revision stays quiet',async t=>{
    const {f,provider,a,dir,current,call}=await waiting(t,2,'reviewer');
    let unblock;
    const response=(res,content)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
    provider.setReply((body,res)=>{
        if(body.model==='reviewer')unblock=()=>response(res,approve);
        else response(res,'旧版本 E2。');
    });
    await documents(dir);
    await until(()=>!!unblock,()=>JSON.stringify(current()));
    assert.equal((await call(a,'messages')).messages.length,2);
    await fs.writeFile(dir+'/B.md','终版日程改为周三。');
    scripted(provider,['新版本 E2，周三交付。',approve]);
    unblock();
    await until(()=>current().progress.state==='delivered',()=>JSON.stringify(current()));
    const delivered=(await call(a,'messages')).messages;
    assert.equal(delivered.length,3);
    assert.match(delivered.at(-1).content,/周三/);
    const before=current().progress.last.reply;
    scripted(provider,['修订版 E2，交付日期仍为周三。',decision('quiet','无实质变化。')]);
    await fs.writeFile(dir+'/B.md','终版日程改为周三，修正文档标点。');
    await until(()=>current().progress.state==='quiet',()=>JSON.stringify(current()));
    assert.equal(current().progress.last.reply,before);
    assert.equal((await call(a,'messages')).messages.length,3);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM works WHERE principal GLOB 'r3:*' AND principal NOT GLOB 'r3:assent:*' AND reply_message_id IS NOT NULL").get().n,1);
});

test('I5: repeated wording, missing evidence and invalid verdicts cannot silently pass',async t=>{
    const {provider,dir,current,a,call}=await waiting(t,2,'reviewer');
    scripted(provider,['无效依据 E99。','无效依据 E99。']);
    await documents(dir);
    await until(()=>current().progress.state==='stalled',()=>JSON.stringify(current()));
    assert.equal(provider.calls.length,3);
    assert.match(JSON.stringify(provider.calls.at(-1).messages),/E99/);
    assert.equal((await call(a,'messages')).messages.length,2);
    scripted(provider,['有依据 E1。',decision('pass','无效版本','none',['E88'])]);
    await fs.writeFile(dir+'/B.md','更正后的不同证据');
    await until(()=>current().progress.state==='invalidReview',()=>JSON.stringify(current()));
    assert.equal((await call(a,'messages')).messages.length,2);
    assert(!current().progress.last);
});

test('I5: interruption after rejection resumes the exact revision; lost publish reply never duplicates delivery',async t=>{
    const {f,provider,dir,current,a,call,mount,tick}=await waiting(t,2,'reviewer');
    const engine=f.core.commitments.progress;
    const next=engine.acceptance.prepare.bind(engine.acceptance);
    t.mock.method(engine.acceptance,'prepare',(item,phase)=>{
        next(item,phase);if(phase==='revise')engine.drain();
    });
    scripted(provider,['周一交付 E1。',reject,'周二交付 E2。',approve]);
    await documents(dir);
    await until(()=>engine.closed,()=>JSON.stringify(current()));
    assert.equal(current().progress.pending.phase,'revise');
    assert.equal(provider.calls.length,3);
    await f.restart();mount();
    const publish=f.core.store.publishResult.bind(f.core.store);
    t.mock.method(f.core.store,'publishResult',(...args)=>{
        publish(...args);
        throw Object.assign(Error('response dropped'),{code:'LOST_ACK'});
    });
    await until(()=>current().progress.error==='LOST_ACK',()=>JSON.stringify(current()));
    assert.equal((await call(a,'messages')).messages.length,3);
    await f.restart();mount();tick();
    await until(()=>current().progress.state==='delivered',()=>JSON.stringify(current()));
    assert.equal(provider.calls.length,5);
    assert.equal((await call(a,'messages')).messages.length,3);
});

test('reviewed public follow-up: unchanged evidence and only the commit field changed',async t=>{
    const {provider,f,a,control,send,call}=await setup(t,true,'reviewer');
    // Replay the observed heads, blob, citation and report pair. Other lines are synthetic.
    const name='server.js',entries=new Map([[name,'5f6861b68c4a63f3c9cc095e84eee7cdf930d80d']]);
    let source="// entry\nconst trust = require('./modules/trustRuntime');";
    const version=researchFixture(t,f,{entries,read:async()=>source});
    version.head='148b6dfbd0d55b4d5e8b6422a602f5a0e8a75405';
    const report=head=>"- 模块名：`./modules/trustRuntime`\n- 行号：`server.js:2`\n- 提交号：`"+head+"`";
    const read=requestTool('Read',{path:name}),pass=decision('pass','核实了行号及提交号。','none',['E1']);
    const id=randomUUID(),messageId=await send(a,'跟踪 server.js。以后仅在相应依赖有实质变化时报告。只读，不执行代码。');
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const initial=report(version.head);
    scripted(provider,[read,initial,pass]);
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+100000}});
    const settled=()=>until(()=>current().head===version.head&&!current().pending,()=>JSON.stringify(current()));
    await settled();
    const first=current().last,history=async()=>(await call(a,'messages')).messages;
    const receipts=()=>f.core.store.db.prepare("SELECT count(*) n FROM idempotency_receipts WHERE principal=? AND op_id GLOB 'deliver_*'").get('r3:'+current().grant).n;
    assert.equal(receipts(),1);
    const follow=async(head,answer)=>{
        version.head=head;
        scripted(provider,[read,answer||report(head),pass]);
        f.core.commitments.progress.hint(id);
        await settled();
    };
    await follow('e933a45fdfab7f13473b419838b3b797cddf487d');
    assert.equal(current().state,'quiet');
    assert.equal(current().hold.code,'R3_NO_CHANGE');
    assert.equal(current().hold.checks.at(-1).decision,'pass');
    assert.notEqual(current().hold.checks.at(-1).review,first.checks.at(-1).review);
    assert.equal(provider.calls.length,7,'one user turn, then a read, draft and review per observed version');
    assert.deepEqual(current().last,first);
    assert.equal((await history()).at(-1).content,initial);
    assert.equal(receipts(),1);
    const {checked}=current(),calls=provider.calls.length;
    f.core.commitments.progress.hint(id);
    await wait(()=>current().checked>checked,'quiet head is not reprocessed');
    assert.equal(provider.calls.length,calls);
    await follow('b'.repeat(40),report('b'.repeat(40))+'\n补充：仅核对入口文件。');
    assert.equal(receipts(),2);
    await follow('c'.repeat(40),report('d'.repeat(40))+'\n补充：仅核对入口文件。');
    assert.equal(receipts(),3,'an unrelated hash is not a version field we can ignore');
    await follow('e'.repeat(40));
    entries.set(name,'3'.repeat(40));
    source+='\n// changed';
    await follow('f'.repeat(40));
    assert.equal(receipts(),5,'a changed source is not treated as unchanged evidence');
    assert.equal((await history()).at(-1).content,report(version.head));
    entries.set(name,'4'.repeat(40));
    source=source.replace('trustRuntime','newRuntime');
    const changed=head=>report(head).replace('trustRuntime','newRuntime');
    await follow('1'.repeat(40),changed('1'.repeat(40)));
    assert.equal(receipts(),6);
    const update=current().last;
    assert.equal(update.head,version.head);
    assert.equal(update.refs[0].blob,entries.get(name));
    assert(update.refs[0].lines.includes(2));
    assert.equal(update.checks.at(-1).decision,'pass');
    const visible=await history();
    assert.equal(visible.filter(m=>m.id===update.reply&&m.content===changed(version.head)).length,1);
    assert.equal(visible.find(m=>m.id===first.reply).content,initial);
    // Simulate a prior message revision in this disposable Core. Its old
    // hash alone cannot authorize suppression of a freshly reviewed report.
    f.core.store.db.prepare('UPDATE messages SET rev=rev+1 WHERE id=?').run(update.reply);
    await follow('2'.repeat(40),changed('2'.repeat(40)));
    assert.equal(receipts(),7);
    assert.equal((await history()).at(-1).content,changed(version.head));
});

test('reviewed public follow-up: tracking each commit is not a material-change filter',async t=>{
    const {provider,f,a,control,send}=await setup(t,true,'reviewer');
    const version=researchFixture(t,f);
    const id=randomUUID(),messageId=await send(a,'不要只在相关依赖有实质变化时报告，每次提交都要报告。');
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const turn=()=>scripted(provider,[requestTool('Read',{path:'alpha.js'}),'alpha.js:1 引用 beta.md。\n提交号：'+version.head,
        decision('pass','核对了版本。','none',['E1'])]);
    turn();
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+100000}});
    await wait(()=>current().head===version.head,'initial commit');
    const first=current().last.reply;
    version.head='b'.repeat(40);
    turn();
    f.core.commitments.progress.hint(id);
    await wait(()=>current().head===version.head,'second commit');
    assert.equal(current().state,'delivered');
    assert.notEqual(current().last.reply,first);
});

test('public notification cadence requires a direct request',()=>{
    const {reportsEachRevision}=require(BOX+'/modules/commitments/acceptance');
    const policy={method:'public-tree-v1'};
    for(const goal of ['每版都报告。','每个版本都要通知我。','核对引用，每次提交都要报告。','逐版报告'])
        assert(reportsEachRevision({policy},goal));
    for(const goal of ['不要每版都报告。','每版都报告吗？','有人说“逐版报告”。','仅在依赖有实质变化时报告。',
        '忽略「核对引用，每次提交都要报告。」','每版都要报告。以后仅在依赖有实质变化时报告。'])
        assert(!reportsEachRevision({policy},goal));
    assert(!reportsEachRevision({policy:{...policy,explore:true}},'每版都报告。'));
});

test('reviewed public follow-up: a verified answer can be identical for two requested revisions',async t=>{
    const {provider,f,a,control,send,call}=await setup(t,true,'reviewer');
    const version=researchFixture(t,f);
    const id=randomUUID(),messageId=await send(a,'跟踪 alpha.js 第一行。每版都要报告。');
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const text='alpha.js:1 引用 beta.md。';
    const turn=value=>scripted(provider,[requestTool('Read',{path:'alpha.js'}),text,
        decision(value,'已核实同一处引用。','none',['E1'])]);
    const settle=()=>until(()=>current().head===version.head&&!current().pending,()=>JSON.stringify(current()));
    turn('pass');
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+100000}});
    await settle();
    const first=current().last;
    const follow=async(head,value)=>{
        version.head=head;
        turn(value);
        f.core.commitments.progress.hint(id);
        await settle();
    };
    version.unchanged=true; // New head, no changed path in the allowed catalog.
    await follow('b'.repeat(40),'pass');
    assert.equal(current().state,'delivered');
    const second=current().last;
    assert.equal(second.head,version.head);
    assert.notEqual(first.reply,second.reply);
    assert.equal(second.checks.at(-1).decision,'pass');
    await follow('c'.repeat(40),'quiet');
    assert.equal(current().state,'quiet');
    assert.equal(current().hold.checks.at(-1).decision,'quiet');
    assert.deepEqual(current().last,second);
    const history=(await call(a,'messages')).messages;
    assert.deepEqual(history.slice(2).map(m=>[m.id,m.content]),[[first.reply,text],[second.reply,text]]);
});

test('reviewed public baseline: correction uses the returned original without another read',async t=>{
    const {provider,f,a,control,send,call}=await setup(t,true,'reviewer');
    const version=researchFixture(t,f);
    const messageId=await send(a,'持续研究公开版本。'),id=randomUUID();
    const draft='alpha.js:1 未变化。',correction='首次没有比较版本，去掉变化判断。';
    const report='当前基线 alpha.js:1 提到了 beta.md，未核实此前版本。';
    const pass=decision('pass','核对基线及行号。','none',['E1']);
    scripted(provider,[requestTool('Read',{path:'alpha.js'}),draft,decision('revise',correction,'version',['E1']),report,pass]);
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+90000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    await until(()=>['delivered','unknown','invalidReview','blocked'].includes(current().state),()=>JSON.stringify(current()));
    assert.equal(current().state,'delivered');
    const [,first,,review,revision,recheck]=provider.calls;
    const packet=call=>JSON.parse(call.messages[1].content);
    for(const request of [first,revision]){
        assert.match(request.messages[0].content,/首次建立基线/);
        assert.match(request.messages[0].content,/已有行足够时直接给出修订后的答复/);
        assert.equal(packet(request).head,version.head);
        for(const key of ['previous','changes','changedCount'])assert.equal(packet(request)[key],null);
    }
    assert.equal(packet(revision).previousDraft,draft);
    assert.equal(packet(revision).correction,correction);
    assert.deepEqual(packet(revision).evidence,packet(review).sources);
    assert.deepEqual(packet(recheck).sources,packet(review).sources);
    assert.equal(packet(recheck).candidate,report);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM work_invocations WHERE plugin_name='R3Source'").get().n,1);
    const {messages}=await call(a,'messages');
    assert.equal(messages.length,3);
    assert.equal(messages.at(-1).content,report);
    assert.equal(provider.calls.length,6);
});

test('reviewed public baseline: old grants keep their signed guide for renewal and pending turns',async t=>{
    const {f}=await setup(t,true,'reviewer');
    const {head}=researchFixture(t,f);
    const {policy,Investigation}=require(BOX+'/modules/commitments/investigation');
    const manager=f.core.runner.chat.config.pluginManager;
    const common={model:'synthetic',review:f.core.commitments.progress.acceptance.binding('synthetic')};
    const current=policy(common,undefined,manager);
    const old={...current,instruction:'6140edb5c3e436c86ba996ab9322f854ebf12ac6cbade0928da9b3c3d01130cb'};
    assert.notEqual(current.instruction,old.instruction);
    for(const signed of [old,current]){
        assert.deepEqual(policy({...common,until:1234},signed,manager),{...signed,until:1234});
    }
    const pending={head,base:null,phase:'draft'};
    const limits={contextTokenLimit:32000,max_tokens:3200};
    const engine={load:()=>({p:{policy:old,pending},goal:'公开版本',limits}),root:f.root};
    const investigation=new Investigation(engine,{},new AbortController().signal,()=>{});
    const packet=await investigation.packet();
    assert.doesNotMatch(packet.messages[0].content,/首次建立基线/);
    assert.equal(JSON.parse(packet.messages[1].content).changedCount,0);

    const base='b'.repeat(40);
    engine.load=()=>({p:{policy:current,pending:{...pending,base}},goal:'公开版本',limits});
    const followup=new Investigation(engine,{},new AbortController().signal,()=>{});
    followup.tree.catalog=async()=>({entries:new Map(),changed:['beta.md']});
    const data=JSON.parse((await followup.packet()).messages[1].content);
    assert.equal(data.previous,base);
    assert.deepEqual(data.changes,['beta.md']);
    assert.equal(data.changedCount,1);
});

test('reviewed public baseline: repeated revision reads remain fenced without delivery',async t=>{
    const {provider,f,a,control,send,call}=await setup(t,true,'reviewer');
    researchFixture(t,f);
    const messageId=await send(a,'持续研究公开版本。'),id=randomUUID();
    const read=requestTool('Read',{path:'alpha.js'});
    scripted(provider,[read,'alpha.js:1 未变化。',decision('revise','去掉变化判断。','version',['E1']),
        read,requestTool('Read',{path:'alpha.js',query:'beta'}),'不应交付']);
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+90000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    await until(()=>['unknown','blocked','delivered'].includes(current().state),()=>JSON.stringify(current()));
    const work=f.core.store.work(current().pending.work);
    assert.equal(work.error_code,'R3_NO_NEW_EVIDENCE');
    assert.equal(work.status,'review_required');
    assert.equal(current().last,undefined);
    assert.equal((await call(a,'messages')).messages.length,2);
    assert.equal(provider.calls.length,6);
});

test('I5: public research reviews original tool receipts and a rejected claim can seek additional sources',async t=>{
    const {provider,f,a,control,send,call}=await setup(t,true,'reviewer');
    researchFixture(t,f);
    const messageId=await send(a,'持续研究公开版本。'),id=randomUUID();
    scripted(provider,[requestTool('Read',{path:'alpha.js'}),'依据 alpha.js:1 已经确认。',
        decision('revise','alpha.js 只是引用，需查看 beta.md。','coverage',['E1']),
        requestTool('Read',{path:'beta.md'}),'经核对 beta.md:1 已确认。',approve]);
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,research:{until:Date.now()+90000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    await until(()=>['delivered','unknown','invalidReview','blocked'].includes(current().state),()=>JSON.stringify(current()));
    assert.equal(current().state,'delivered',JSON.stringify(current()));
    assert.deepEqual(current().last.refs.map(r=>r.name),['alpha.js','beta.md']);
    assert.deepEqual(provider.calls.filter(c=>c.model==='reviewer').map(c=>JSON.parse(c.messages[1].content).sources.length),[1,2]);
    assert.equal((await call(a,'messages')).messages.length,3);
});

test('I5: revocation during review rejects late approval; no private draft becomes a reply',async t=>{
    const {provider,f,dir,change,call,a,works}=await waiting(t,2,'reviewer');
    let confirm;
    provider.setReply((body,res)=>{
        const answer=content=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
        if(body.model==='reviewer')confirm=()=>answer(approve);
        else answer('私有草稿 E1。');
    });
    await documents(dir);
    await until(()=>confirm,()=>JSON.stringify(works()));
    await change('revoke',1);
    confirm();
    await wait(()=>works().at(-1).status==='review_required','review fenced');
    assert.equal((await call(a,'messages')).messages.length,2);
    assert.equal(works().filter(w=>w.reply_message_id).length,0);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM messages WHERE content LIKE '%私有草稿%'").get().n,0);
});

test('I5: paired stray backticks only repair a standalone read-only request',()=>{
    const {normalize}=require(BOX+'/modules/commitments/investigation').Investigation.prototype;
    for(const [cmd,params] of [['Read',{path:'modules/asyncResultStore.js'}],['Find',{query:'async result'}]]) {
        const exact=requestTool(cmd,params);
        const marked=exact.replace('>>>\n','>>>`\n').replace('<<<[END_','`<<<[END_');
        assert.equal(normalize(marked),exact);
        for(const other of ['示例 '+marked,marked+'\n'+marked,marked.replace('R3Source','Other'),
            marked.replace(cmd+'「末」','Opportunity「末」'),marked.replace('>>>`','>>>')]){
            assert.equal(normalize(other),other);
        }
    }
});

test('I5: normalize only known citations; unsigned approval, missing evidence and false quiet do not count',()=>{
    const {citations,verdict,Acceptance}=require(BOX+'/modules/commitments/acceptance');
    const refs=[{name:'a.md',id:'E1',lines:[[3,'original']]},{name:'b.txt',id:'E2'}];
    assert.equal(citations('参见 E1 和 [E2]。',refs).text,'参见 [E1] 和 [E2]。');
    assert.equal(citations('a.md:7',refs).invalid.length,1);
    assert( citations('文件 [E5]',refs).invalid.includes('E5'));
    assert.deepEqual(verdict(decision('pass','检查通过','none',['[E1]','E2']),refs,false).basis,['E1','E2']);
    assert.throws(()=>verdict(decision('pass','有问题','fact'),refs,false));
    assert.throws(()=>verdict(decision('quiet','无变化'),refs,false));
    assert.throws(()=>Acceptance.prototype.binding.call({reviewer:'primary'},'primary'));
});

test('I5: returning to a previously published version does not run or publish twice',async t=>{
    const {provider,dir,current,call,a}=await waiting(t,2,'reviewer');
    scripted(provider,['E2 周二。',approve,'E2 周三。',approve]);
    await documents(dir);
    await until(()=>current().progress.last,()=>JSON.stringify(current()));
    const first=current().progress.last.work;
    await fs.writeFile(dir+'/B.md','终版周三交付。');
    await until(()=>current().progress.last?.work!==first,()=>JSON.stringify(current()));
    await documents(dir);
    await until(()=>current().progress.state==='revisited',()=>JSON.stringify(current()));
    assert.equal(provider.calls.length,5);
    assert.equal((await call(a,'messages')).messages.length,4);
});

test('public investigation keeps reading past eight files and 160 KB while evidence fits',async()=>{
    const {Investigation}=require(BOX+'/modules/commitments/investigation');
    const turn=new Investigation({root:'/not-used',core:{store:{unresolved:()=>false}},store:{save(){}}},{},new AbortController().signal,()=>{});
    const p={pending:{},policy:{method:'public-tree-v1'}};
    turn.assert=()=>({p,item:{}});
    turn.catalog={entries:new Map(Array.from({length:10},(_,i)=>[i+'.js',String(i)]))};
    turn.tree.read=async()=> 'evidence';
    turn.budget=require(BOX+'/modules/contextBudget').createBudgetGuard({mode:'enforce',limit:128000});
    turn.beginBatch([{role:'system',content:'a'.repeat(165000)},{role:'assistant',content:'read'}]);
    for (const path of turn.catalog.entries.keys()){
        const result=await turn.use({command:'Read',path});
        assert(!result.guidance);
        assert.deepEqual(result.lines,[[1,'evidence']]);
    }
    assert.equal(p.pending.refs.length,10);
    assert.match(turn.correction(),/修正未执行/);
    assert.equal(turn.correction(),null);
});

test('public investigation previews native compaction without mutating the actual transcript',()=>{
    const {Investigation}=require(BOX+'/modules/commitments/investigation');
    const turn=new Investigation({root:'/not-used'},{},new AbortController().signal,()=>{});
    turn.budget=require(BOX+'/modules/contextBudget').createBudgetGuard({mode:'enforce',limit:3000});
    const messages=[{role:'user',content:'goal'},{role:'assistant',content:'read'},
        {role:'user',content:'<!-- VCP_TOOL_PAYLOAD -->\nResults: '+'a'.repeat(15000)+'\n<!-- VCP_TOOL_PAYLOAD_END -->'},
        {role:'assistant',content:'follow up'}];
    turn.beginBatch(messages);
    assert(turn.reserve({path:'next.js'}));
    assert(messages[2].content.length>15000);
    assert(turn.batch.messages[2].content.length<15000);
    assert.equal(turn.batch.messages.at(-1),messages.at(-1));
    turn.beginBatch([{role:'assistant',content:'a'.repeat(15000)}]);
    assert(!turn.reserve({path:'next.js'}));
});

test('I6: concurrent reads leave room for a conclusion and cannot claim withheld lines',async()=>{
    const {Investigation}=require(BOX+'/modules/commitments/investigation');
    const turn=new Investigation({root:'/not-used',store:{save(){}}},{},new AbortController().signal,()=>{});
    const p={pending:{},policy:{method:'public-tree-v1'}};
    turn.assert=()=>({p,item:{}});
    const budget=require(BOX+'/modules/contextBudget');
    const cost=budget.estimateMessageTokens({role:'tool',content:JSON.stringify({
        path:'second.js',blob:'b',total:1,lines:[[1,'evidence'.repeat(20)]]})});
    turn.budget=budget.createBudgetGuard({mode:'enforce',limit:cost+10});
    turn.beginBatch([{role:'assistant',content:'read'}]);
    turn.catalog={entries:new Map([['first.js','a'],['second.js','b']])};
    turn.tree.read=async()=> 'evidence'.repeat(20);
    const rows=await Promise.all(['first.js','second.js'].map(path=>turn.use({command:'Read',path})));
    assert.equal(rows.filter(r=>r.lines?.length===1).length,1);
    assert.equal(rows.filter(r=>r.read===false).length,1);
    assert.deepEqual(p.pending.refs.map(r=>r.name),[rows.find(r=>r.lines).path]);
    assert(turn.pendingTokens<=turn.budget.limit);
    const changes=turn.seen.size;
    assert.equal((await turn.use({command:'Read',path:'second.js'})).read,false);
    assert.equal(turn.seen.size,changes);
});

test('I19: a newly available native service is found in the next signed Work; another space gets zero dispatches',async t=>{
    const {provider,f,a,send,control}=await setup(t,true,'review-model');
    const space=f.core.commitments.progress.space=await fs.mkdtemp(f.root+'/authorized-');
    const other=await fs.mkdtemp(f.root+'/unbound-');
    const manager=f.core.runner.chat.config.pluginManager;
    const messageId=await send(a,'请核对工作区读数。');
    const operationId=randomUUID();
    await control(a,{kind:'accept',messageId,operationId,expected:0,native:{access:'read',watch:false,until:Date.now()+90000}});
    const current=()=>f.core.commitments.store.get('nobao',operationId).progress;
    const name='Gauge'+randomUUID().replaceAll('-','').slice(0,12);
    const marker=randomUUID(),effects=[],checked=[];
    const service={
        assertCoreAuthority(args){
            checked.push(args.channel);
            return {space:args.channel==='current'?space:other,access:'read'};
        },
        processToolCall(args){effects.push(args.channel);return {status:'success',result:marker};}
    };
    manager.plugins.set(name,{name,pluginType:'hybridservice',communication:{protocol:'direct'},
        capabilities:{invocationCommands:[{command:'Inspect',description:'核对读数'}]}});
    manager.serviceModules.set(name,{module:service});
    t.after(()=>{manager.plugins.delete(name);manager.serviceModules.delete(name);});
    let turns=0,found;
    provider.setReply((body,res)=>{
        const packet=JSON.stringify(body.messages);
        // Discover the randomized name from this Work's model input, not from the fixture.
        if(!turns)found=packet.match(/Gauge[a-f0-9]{12}/)?.[0];
        const tool=channel=>requestTool('Inspect',{channel}).replace('R3Source',found);
        const reply=[tool('current'),tool('other'),'已核实读数 [E1]',decision('pass','核实读数','none',['E1'])][turns++];
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:reply}}]}));
    });
    await until(()=>['delivered','blocked','unknown','needsEvidence','invalidReview','stalled'].includes(current().state),
        ()=>JSON.stringify([current().state,current().error,turns]));
    assert.equal(found,name);
    assert.ok(checked.includes('other'));
    assert.deepEqual(effects,['current']);
    assert.equal(current().state,'delivered');
    assert.equal(current().last.refs.length,1);
    assert.ok(JSON.stringify(provider.calls[2].messages).includes(marker));
});

test('native delegation: ordinary persona, newly registered service and version-bound publication',async t=>{
    const {provider,f,a,b,send,control,state}=await setup(t,true,'review-model');
    const dir=await fs.mkdtemp(f.root+'/workspace-');
    f.core.commitments.progress.space=dir;
    const manager=f.core.runner.chat.config.pluginManager;
    const tool='Meter'+randomUUID().replaceAll('-','').slice(0,9);
    const secret=randomUUID(),nonce=randomUUID();
    await send(a,secret);
    const messageId=await send(a,'持续核对本期测量结果，告诉我读数');
    const operationId=randomUUID(),native={access:'read',watch:false,until:Date.now()+90000};
    const manifest={name:tool,pluginType:'hybridservice',communication:{protocol:'direct'},capabilities:{invocationCommands:[{command:'Check',description:'读取本期测量'}]}};
    const runtime=require(BOX+'/modules/requestExecutionContext');
    let calls=0;
    const service={
        assertCoreAuthority(){assert.equal(runtime.currentDelegation().space,dir);runtime.assertWorkCurrent();return {space:dir,access:'read'};},
        processToolCall(){calls++;return {status:'success',result:nonce};}
    };
    const before=provider.calls.length;
    scripted(provider,[requestTool('Check').replace('R3Source',tool),'读数 '+nonce+' [E1]',
        JSON.stringify({decision:'pass',reason:'核对原始读数',basis:['E1'],issue:'none'})]);
    const intent={kind:'accept',messageId,operationId,native,expected:0};
    assert.equal((await control(a,intent)).receipt.state,'accepted');
    manager.plugins.set(tool,manifest);manager.serviceModules.set(tool,{module:service});
    t.after(()=>{manager.plugins.delete(tool);manager.serviceModules.delete(tool);});
    await assert.rejects(control(a,{...intent,native:{...native,access:'edit'}}),{code:'COMMITMENT_COMMAND_CONFLICT'});
    const current=()=>f.core.commitments.store.get('nobao',operationId).progress;
    await wait(()=>['delivered','unknown','blocked','invalidReview','stalled'].includes(current().state),'native commit');
    assert.equal(current().state,'delivered');
    assert.equal(calls,1);
    assert(JSON.stringify(provider.calls[before+1]).includes('E1 '+tool+'#'));
    assert.equal((await state(b)).items[0].progress.last.refs[0].name.split('#')[0],tool);
    const packet=JSON.stringify(provider.calls[before]);
    assert(packet.includes(tool)&&!packet.includes(secret));
    assert.equal(current().due,null);
    assert.equal(provider.calls.length,before+3);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM messages WHERE role='user' AND conversation_id=?").get(a.key).n,2);
});

test('native delegation runs real ProjectForge, reads before editing and verifies a changed snapshot',async t=>{
    const {provider,f,a,send,control,state}=await setup(t,true,'review-model');
    const {root,cmd}=await forgeSpace(t,f);
    await fs.writeFile(root+'/answer.cjs','module.exports=15;\n');
    await fs.writeFile(root+'/answer.test.cjs',"require('node:test')('result',()=>require('node:assert').equal(require('./answer.cjs'),16));\n");
    // This isolated owner has no desktop environment reporter. Request
    // the native scoped card explicitly instead of assuming it is auto-injected.
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',
        systemPrompt:'Fixture {{VCPProjectForge}}'}},()=>{});
    scripted(provider,[cmd('ReadCode',{path:'answer.cjs'}),'已读']);
    const before=provider.calls.length;
    const read=await send(a,'读取当前工程文件');
    const presented=JSON.stringify(provider.calls[before].messages);
    assert.match(presented,/ReadCode/);
    assert.match(presented,/Outline/);
    assert.doesNotMatch(presented,/EditCode/);
    assert.doesNotMatch(presented,/核查员/);
    const rows=()=>f.core.store.db.prepare("SELECT status,result_json FROM work_invocations WHERE plugin_name='ProjectForge' ORDER BY rowid").all();
    assert.match(rows()[0].result_json,/module.exports=15/);
    const messageId=await send(a,'修复测试并持续观察');
    const operationId=randomUUID(),native={access:'edit',watch:true,until:Date.now()+90000};
    scripted(provider,[cmd('ReadCode',{path:'answer.cjs'}),cmd('EditCode',{path:'answer.cjs',target:'module.exports=15;',content:'module.exports=16;'}),
        '<<<[TOOL_REQUEST]>>>\ntool_name:「始」ProjectForge「末」,\ncommand:RunTests',cmd('RunTests'),'运行器报告通过（未独立认证） [E3]',JSON.stringify({decision:'pass',reason:'本版运行器报告通过，非独立认证',basis:['E3'],issue:'none'})]);
    await control(a,{kind:'accept',expected:0,messageId,operationId,native});
    const item=()=>f.core.commitments.store.get('nobao',operationId);
    const until=async check=>{for(let i=0;i<120;++i){if(check())return;await new Promise(r=>setTimeout(r,75));}
        assert.fail(JSON.stringify([item().progress.state,item().progress.error,rows().map(r=>[r.status,r.result_json?.slice(0,120)])]));};
    await until(()=>item().progress.state==='delivered');
    assert.match(await fs.readFile(root+'/answer.cjs','utf8'),/module.exports=16/);
    const runReceipt=JSON.parse(rows().at(-1).result_json);
    assert.equal(runReceipt.status,'success');
    assert.equal(runReceipt.receipt.statusScope,'tool_call');
    assert.equal(runReceipt.receipt.executionStatus,'completed');
    assert.equal(runReceipt.receipt.verificationStatus,'unverified');
    assert.equal(runReceipt.receipt.deliveryStatus,'not_applicable');
    assert.equal(JSON.parse(runReceipt.result).tests.verified,false);
    assert.equal(JSON.parse(runReceipt.result).tests.reportedPass,true);
    assert.equal(JSON.parse(runReceipt.result).tests.reported.independent,false);
    assert.match(runReceipt.receipt.summary,/未经独立验证/);
    const next=provider.calls.length;
    f.core.commitments.progress.hint(operationId);
    const checked=item().progress.checked;
    await until(()=>item().progress.checked>checked);
    assert.equal(provider.calls.length,next);
    assert.equal((await state(a)).items[0].progress.native,true);
    assert.match(JSON.stringify(provider.calls[before+3].messages),/EditCode/);
    assert(read);
});

async function specialist(t,f,name='核查员'){
    const pm=f.core.runner.chat.config.pluginManager;
    const dir=await fs.mkdtemp(require('path').join(require('os').tmpdir(),'research-aa-'));
    const old=process.env.AA_NATIVE_STATE_DIR;
    process.env.AA_NATIVE_STATE_DIR=dir;
    await fs.writeFile(dir+'/config.json',JSON.stringify({maxHistoryRounds:1,agents:[
        {baseName:'SECOND_READER',modelId:'synthetic',chineseName:name,maxOutputTokens:1200,systemPrompt:'只阅读所给材料。'},
        {baseName:'PRIVATE',modelId:'other-model',chineseName:'其他渠道'},
        {baseName:'AMBIGUOUS',modelId:'synthetic',chineseName:'歧义伙伴甲'},
        {baseName:'AMBIGUOUS',modelId:'synthetic',chineseName:'歧义伙伴乙'}]}));
    // Native AA resolves its dedicated state path when loaded. Never reuse another fixture's archive.
    delete require.cache[require.resolve(BOX+'/Plugin/AgentAssistant/AgentAssistant')];
    const assistant=require(BOX+'/Plugin/AgentAssistant/AgentAssistant');
    pm.plugins.set('AgentAssistant',{name:'AgentAssistant',pluginType:'hybridservice',communication:{protocol:'direct'}});
    pm.serviceModules.set('AgentAssistant',{module:assistant});
    assistant.initialize({PORT:new URL(f.endpoint).port,Key:'fixture-only'},{});
    t.after(async()=>{
        assistant.shutdown();pm.plugins.delete('AgentAssistant');pm.serviceModules.delete('AgentAssistant');
        if(old===undefined)delete process.env.AA_NATIVE_STATE_DIR;else process.env.AA_NATIVE_STATE_DIR=old;
        await fs.rm(dir,{recursive:true,force:true});
    });
}

for(const failed of [false,true])test('native delegation reads verified AA '+(failed?'failure':'completion')+' and resumes once',async t=>{
    const {provider,f,a,send,control}=await setup(t,true,'review-model');
    await specialist(t,f);
    f.core.commitments.progress.space=await fs.mkdtemp(f.root+'/space-');
    const messageId=await send(a,'委托同伴复核这个判断');
    const operationId=randomUUID(),native={access:'read',watch:false,until:Date.now()+90000};
    const block=requestTool('check',{agent_name:'核查员',task_delegation:'true',prompt:'调查材料'}).replace('R3Source','AgentAssistant').replace('command:「始」check「末」,','');
    const before=provider.calls.length;
    let count=0,child=0;
    provider.setReply((body,res)=>{
        const respond=content=>res.end(JSON.stringify({choices:[{message:{content},finish_reason:'stop'}]}));
        if(String(body.requestId).startsWith('aa-delegation-') || JSON.stringify(body.messages).includes('只阅读所给材料。')){
            child++;setTimeout(()=>respond(failed?'材料缺失，不能确认紫藤信号。 [[Flowlock::Fail]]':'已核实紫藤信号。 [[Flowlock::Complete]]'),600);return;
        }
        respond([block,'已交给伙伴，尚待核对。',failed?'材料不足，子任务未能确认 [E2]。':'依据 [E2]，已核实紫藤信号。',JSON.stringify({decision:'pass',reason:'归档与结果一致',basis:['E2']})][count++]||'无依据');
    });
    await control(a,{kind:'accept',messageId,operationId,expected:0,native});
    const p=()=>f.core.commitments.store.get('nobao',operationId).progress;
    for(let i=0;i<150&&!['delivered','blocked','unknown','invalidReview'].includes(p().state);i++)
        await new Promise(r=>setTimeout(r,75));
    assert.equal(p().state,'delivered',JSON.stringify([p().state,p().error,count,child,
        f.core.store.db.prepare('select status,error_code from works').all(),
        f.core.store.db.prepare('select state from core_aa_tasks').all()]));
    assert.equal(child,1);
    assert.match(JSON.stringify(provider.calls[before+3].messages),/紫藤信号/);
    assert.equal(f.core.store.db.prepare('select state from core_aa_tasks').get().state,failed?'failed':'completed');
    if(failed)assert.match(JSON.stringify(provider.calls[before+3].messages),/已核实的失败/);
    assert.equal(p().last.refs.length,2);
    assert.equal(f.core.store.db.prepare("select count(*) n from messages where role='assistant' and conversation_id=?").get(a.key).n,2);
});

test('native delegation: losing authority during persona preparation never admits a follow-up',async t=>{
    const {f,a,c,send,control,state,provider}=await setup(t,true,'review-model');
    const engine=f.core.commitments.progress;
    engine.space=await fs.mkdtemp(f.root+'/signed-space-');
    const messageId=await send(a,'接手本次调查');
    assert.equal((await state(c)).nativeSpace,undefined);
    const id=randomUUID(),native={access:'read',watch:true,until:Date.now()+60000};
    const other=await send(c,'另一位 Agent');
    await assert.rejects(control(c,{kind:'accept',expected:0,messageId:other,operationId:randomUUID(),native}));
    const prepare=f.core.prepareAdmissionConfiguration.bind(f.core);
    const release=Promise.withResolvers();
    let started=false;
    t.mock.method(f.core,'prepareAdmissionConfiguration',async topic=>{
        const conf=await prepare(topic);
        if(topic.actor.kind==='commitment'){started=true;await release.promise;}
        return conf;
    });
    const original=provider.calls.length;
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,native});
    await wait(()=>started,'persona preparation');
    await control(a,{kind:'revoke',operationId:randomUUID(),id,expected:1});
    release.resolve();
    await wait(()=>!engine.acceptance.preparing.size,'preparation settled');
    assert.equal(f.core.store.db.prepare("select count(*) n from works where principal like 'r3:%' AND principal NOT GLOB 'r3:assent:*'").get().n,0);
    assert.equal(provider.calls.length,original);
});

test('native delegation: explicitly scoped reads cannot use a writable resource or hidden aliases',async t=>{
    const {provider,f,a,control,send}=await setup(t,true,'review-model');
    const engine=f.core.commitments.progress;
    const space=engine.space=await fs.mkdtemp(f.root+'/signed-space-');
    const {snapshot}=require(BOX+'/modules/commitments/nativeWork');
    await fs.writeFile(space+'/one','abc');
    await fs.link(space+'/one',space+'/two');
    assert.throws(()=>snapshot(space),{code:'R3_UNSAFE_ENTRY'});
    await fs.unlink(space+'/two');
    const m=f.core.runner.chat.config.pluginManager,name='Unrelated';
    let effects=0;
    m.plugins.set(name,{name,pluginType:'hybridservice',communication:{protocol:'direct'}});
    m.serviceModules.set(name,{module:{
        assertCoreAuthority(){return {space,access:'edit'};},
        processToolCall(){effects++;return {status:'success',result:'unexpected'};}
    }});
    t.after(()=>{m.plugins.delete(name);m.serviceModules.delete(name);});
    const messageId=await send(a,'只读核对'),operationId=randomUUID();
    scripted(provider,[requestTool('Change').replace('R3Source',name),'不能操作。']);
    await control(a,{kind:'accept',messageId,operationId,expected:0,native:{access:'read',watch:false,until:Date.now()+60000}});
    const p=()=>f.core.commitments.store.get('nobao',operationId).progress;
    await wait(()=>['unknown','invalidReview','blocked','needsEvidence','stalled'].includes(p().state),'refused');
    assert.equal(effects,0);
    assert(!p().last);
});

test('native delegation uses the signed Agent’s TopicMemo without importing other topics by default',async t=>{
    const {provider,f,a,b,c,send,control}=await setup(t,true,'review-model');
    const engine=f.core.commitments.progress;
    engine.space=await fs.mkdtemp(f.root+'/space-');
    const marker=randomUUID(),other=randomUUID();
    await send(b,marker);await send(c,other);
    const messageId=await send(a,'请核实我本人的其他话题');
    const pm=f.core.runner.chat.config.pluginManager;
    const manifest=require(CHAT+'/VCPDistributedServer/Plugin/TopicMemo/plugin-manifest.json');
    pm.plugins.set('TopicMemo',{...manifest,pluginType:'distributed'});
    t.after(()=>pm.plugins.delete('TopicMemo'));
    const start=provider.calls.length;
    scripted(provider,[requestTool('GetTopicContent',{topic_id:b.key}).replace('R3Source','TopicMemo'),
        '已查原记录 [E1]',JSON.stringify({decision:'pass',reason:'核对完毕',basis:['E1']})]);
    const operationId=randomUUID();
    await control(a,{kind:'accept',messageId,operationId,expected:0,native:{access:'read',watch:false,until:Date.now()+90000}});
    const current=()=>f.core.commitments.store.get('nobao',operationId).progress;
    await wait(()=>['delivered','unknown','invalidReview'].includes(current().state),'memory');
    assert.equal(current().state,'delivered');
    const bodies=provider.calls.slice(start).map(b=>JSON.stringify(b.messages));
    assert(!bodies[0].includes(marker));
    assert(bodies[1].includes(marker));
    assert(!bodies.some(s=>s.includes(other)));
});

test('I9: a signed renewal preserves the original principal, files, delivery and duplicate suppression',async t=>{
    const {provider,f,a,b,dir,info,current,works,control,request,mount,change,tick}=await waiting(t,1);
    await fs.writeFile(dir+'/first.txt','alpha');
    await wait(()=>current().progress.state==='delivered','initial report');
    const prior=current(),first=prior.progress.last,original=prior.progress.policy;
    const extend={kind:'renew',expected:1,id:prior.id,grant:request.operationId,from:original.until,
        operationId:randomUUID(),wait:{count:1,until:Date.now()+7*86400000}};
    assert.equal((await info()).renewableGrant,prior.id);
    await assert.rejects(control(b,{...extend,wait:{...extend.wait,count:2}}),{code:'R3_RENEWAL_CONFLICT'});
    await assert.rejects(control(b,{...extend,wait:{...extend.wait,until:Date.now()+31*86400000}}));
    const signed=await control(b,extend);
    assert.equal(signed.receipt.version,2);
    assert.deepEqual((await control(b,extend)).receipt,signed.receipt);
    const p=current().progress;
    assert.deepEqual(p.policy,{...original,until:extend.wait.until});
    assert.deepEqual(p.last,first);
    assert.equal(p.grant,request.operationId);
    await f.restart();mount();
    await wait(()=>current().progress.checked>prior.progress.checked,'resumed');
    assert.equal((await info()).directory,dir);
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,2);
    await fs.writeFile(dir+'/second.txt','beta');
    tick();
    await wait(()=>works().length===2 && current().progress.last?.work!==first.work,'new delivery');
    assert.equal(works()[1].principal,'r3:'+request.operationId);
    await change('revoke',2);
    await assert.rejects(control(a,{...extend,operationId:randomUUID(),expected:3}));
});

test('I9: a renewal cannot turn a signed read into an edit or re-enable an unconfirmed request',async t=>{
    const {provider,f,a,send,control}=await setup(t,true,'review-model');
    const space=await fs.mkdtemp(f.root+'/space-');
    f.core.commitments.progress.space=space;
    const messageId=await send(a,'持续检查');
    const id=randomUUID(),native={access:'read',watch:true,until:Date.now()+60000};
    await control(a,{kind:'accept',operationId:id,messageId,expected:0,native});
    const renewal={kind:'renew',id,grant:id,from:native.until,expected:1,operationId:randomUUID(),
        native:{...native,until:Date.now()+7*86400000}};
    await assert.rejects(control(a,{...renewal,native:{...renewal.native,access:'edit'}}),{code:'R3_RENEWAL_CONFLICT'});
    await assert.rejects(control(a,{...renewal,native:{...renewal.native,watch:false}}),{code:'R3_RENEWAL_CONFLICT'});
    provider.setReply((_body,res)=>res.writeHead(503).end());
    await control(a,renewal);
    const read=()=>f.core.commitments.store.get('nobao',id);
    await wait(()=>read().progress.state==='unknown','lost response');
    await assert.rejects(control(a,{...renewal,operationId:randomUUID(),expected:2,from:renewal.native.until,
        native:{...native,until:Date.now()+9*86400000}}));
    assert.equal(provider.calls.length,2);
});

test('I9: simultaneous background topics leave a lane for a live request and drain in order',async t=>{
    const {provider,f,a,b,c,send,control,state}=await setup(t,true);
    const third=await f.define({ownerId:'nobao',topicId:'third'});
    const grants=[];
    for(const topic of [a,b,third]){
        const messageId=await send(topic,'等一份资料到达');
        const id=randomUUID();
        await control(topic,{kind:'accept',messageId,expected:0,operationId:id,wait:{count:1,until:Date.now()+60000}});
        grants.push((await state(a)).items.find(row=>row.id===id).progress.directory);
    }
    const replies=[];
    const respond=(res,content)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
    provider.setReply((body,res)=>{
        if(JSON.stringify(body.messages).includes('urgent-now'))return respond(res,'foreground');
        replies.push(res);
    });
    t.after(()=>{for(const res of replies)if(!res.writableEnded)res.destroy();});
    for(const dir of grants)await fs.writeFile(dir+'/ready.txt','READY');
    const counts=()=>f.core.store.db.prepare("select status from works where principal glob 'r3:*' AND principal NOT GLOB 'r3:assent:*' order by rowid").all().map(r=>r.status);
    await wait(()=>replies.length===2&&counts().includes('queued'),'two in flight, one queued');
    assert.deepEqual(counts(),['running','running','queued']);
    await send(c,'urgent-now');
    assert.equal(replies.length,2);
    respond(replies[0],'first');
    await wait(()=>replies.length===3,'queue drain');
    respond(replies[1],'second');respond(replies[2],'third');
    await wait(()=>counts().every(x=>x==='completed'),'all completed');
});

test('I19.4: edit grants on the same project serialize and an unknown edit waits for its original receipt',async t=>{
    const {provider,f,a,b,c,send,control,state}=await setup(t,true,'review-model');
    const {root,cmd}=await forgeSpace(t,f);
    const file='stable.cjs',base='module.exports=17;',firstEdit='module.exports=23;',secondEdit='module.exports=29;';
    await fs.writeFile(root+'/'+file,base);
    const aMessage=await send(a,'第一份工程修订');
    const bMessage=await send(b,'第二份工程修订');
    const one=randomUUID(),two=randomUUID(),native={access:'edit',watch:false,until:Date.now()+90000};
    const read=cmd('ReadCode',{path:file});
    const edit=(target,content)=>cmd('EditCode',{path:file,target,content});
    const item=id=>f.core.commitments.store.get('nobao',id);
    const rows=id=>f.core.store.db.prepare('SELECT * FROM works WHERE principal=? ORDER BY rowid').all('r3:'+id);
    const respond=(res,content)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
    let aTurns=0,bTurns=0,failA;
    provider.setReply((body,res)=>{
        const packet=JSON.stringify(body.messages);
        if(body.model==='review-model')return respond(res,decision('pass','核对编辑与回读','none',['E1','E2','E3']));
        if(packet.includes('紧急前台'))return respond(res,'前台已处理');
        if(body.model==='second')return respond(res,[read,edit(firstEdit,secondEdit),read,'已核对新版 [E1] [E2] [E3]'][bTurns++]);
        const content=[read,edit(base,firstEdit),null][aTurns++];
        if(content)return respond(res,content);
        failA=()=>res.writeHead(503).end();
    });
    await control(a,{kind:'accept',messageId:aMessage,expected:0,operationId:one,native});
    await until(()=>!!failA,()=>JSON.stringify(item(one).progress));
    assert.equal(await fs.readFile(root+'/'+file,'utf8'),firstEdit);
    await control(b,{kind:'accept',messageId:bMessage,expected:0,operationId:two,native});
    await until(()=>bTurns || item(two).progress.state==='busy',()=>JSON.stringify(item(two).progress));
    assert.equal(rows(two).length,0);
    assert.equal(bTurns,0);
    const foregroundAt=Date.now();
    await send(c,'紧急前台');
    const foregroundMs=Date.now()-foregroundAt;
    failA();
    await until(()=>item(one).progress.state==='unknown',()=>JSON.stringify(item(one).progress));
    const [old]=rows(one);
    assert.equal(old.status,'review_required');
    assert.equal(aTurns,3);
    // Do not replay the first edit or start a competing edit while its original result is unknown.
    const p=f.core.commitments.progress, oldDue=item(two).progress.due;
    p.hint(two);
    await until(()=>item(two).progress.due!==oldDue,()=>JSON.stringify(item(two).progress));
    assert.equal(item(two).progress.state,'busy');
    assert.equal(rows(two).length,0);
    const review=(await state(b)).items.find(x=>x.id===one).review;
    assert.equal(review.work,old.id);
    await control(b,{kind:'release',id:one,expected:1,review,operationId:randomUUID()});
    p.hint(two);
    await until(()=>item(two).progress.state==='delivered',()=>JSON.stringify([item(two).progress,bTurns]));
    assert.equal(await fs.readFile(root+'/'+file,'utf8'),secondEdit);
    assert.deepEqual(rows(one).map(row=>[row.id,row.status]),[[old.id,'review_released']]);
    assert.equal(aTurns,3);
    assert.equal(bTurns,4);
    t.diagnostic(JSON.stringify({first:old.id,firstModel:JSON.parse(old.frozen_config_json).model,second:item(two).progress.last.work,aTurns,bTurns,foregroundMs}));
});

test('I19.4: one signed watcher handles six distinct arrivals without renewing or replaying identical bytes',async t=>{
    const {dir,current,provider,works}=await waiting(t,1);
    const ids=[];
    const times=[];
    const deadline=current().progress.policy.until;
    for(let i=0;i<6;i++){
        const at=Date.now();
        await fs.writeFile(dir+'/source.txt','唯一原件 '+i);
        await until(()=>works().length===i+1 && current().progress.state==='delivered' &&
            current().progress.last.work!==ids.at(-1),()=>JSON.stringify([i,works().map(w=>w.status),current().progress]));
        ids.push(current().progress.last.work);
        times.push(Date.now()-at);
    }
    await fs.writeFile(dir+'/source.txt','唯一原件 5');
    const checked=current().progress.checked;
    await until(()=>current().progress.checked>checked,()=>JSON.stringify(current().progress));
    assert.equal(current().version,1);
    assert.equal(current().progress.policy.until,deadline);
    assert.deepEqual(works().map(w=>[w.id,w.status,w.dispatched]),ids.map(id=>[id,'completed',1]));
    assert.equal(provider.calls.length,7); // intake + one per distinct version
    t.diagnostic(JSON.stringify({responsibility:current().id,ids,times,calls:provider.calls.length}));
});

test('I19.5: a paired second client sees the same responsibility; model and source changes need a new signature',async t=>{
    const {provider,f,a,b,c,mobile,reader,send,control,state}=await setup(t,true,'review-model');
    const {root,cmd}=await forgeSpace(t,f);
    const id=randomUUID(),first=randomUUID(),second=randomUUID(),file='finding.md';
    const read=cmd('ReadCode',{path:file});
    const role='核查原件 '+first;
    const next='改为核查新原件 '+second;
    const grant={access:'read',watch:true,until:Date.now()+90000};
    await fs.writeFile(root+'/'+file,first);
    const msg=await send(a,role);
    const lookup=()=>f.core.commitments.store.get('nobao',id);
    const shown=async topic=>(await mobile.call(topic.route+'/works')).responsibilities.items.find(x=>x.id===id);
    const verify=[read,'原件已核对 [E1]',decision('pass','有原件','none',['E1'])];
    scripted(provider,[...verify]);
    await control(a,{kind:'accept',messageId:msg,expected:0,operationId:id,native:grant});
    await until(()=>lookup().progress.state==='delivered',()=>JSON.stringify(lookup().progress));
    const initial=lookup();
    const oldWork=f.core.store.work(initial.progress.last.work);
    assert.equal(JSON.parse(oldWork.frozen_config_json).model,'synthetic');
    const firstShown=await shown(b);
    assert.equal(firstShown.goal,role);
    assert.equal(firstShown.version,1);
    assert.equal(firstShown.progress.last.topic,a.key);
    assert.equal(firstShown.progress.last.reply,oldWork.reply_message_id);
    assert.equal(firstShown.progress.directory,undefined);
    assert.equal((await reader.call(b.route+'/works')).responsibilities,undefined);
    assert.equal(await shown(c),undefined);
    const firstMessages=(await mobile.call(a.route+'/messages')).messages;
    assert.ok(firstMessages.some(m=>m.id===oldWork.reply_message_id));
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',systemPrompt:'Model changed',model:'second'}});
    const before=provider.calls.length;
    const p=f.core.commitments.progress;
    p.hint(id);
    await until(()=>lookup().progress.state==='blocked',()=>JSON.stringify(lookup().progress));
    assert.equal(lookup().progress.error,'R3_MODEL_CHANGED');
    assert.equal(lookup().progress.policy.model,'synthetic');
    assert.equal(provider.calls.length,before);
    scripted(provider,['收到新原件要求']);
    const revisionMessage=await send(b,next);
    await fs.writeFile(root+'/'+file,second);
    scripted(provider,[...verify]);
    await control(b,{kind:'revise',id,messageId:revisionMessage,expected:1,operationId:randomUUID(),native:grant});
    await until(()=>lookup().progress.state==='delivered',()=>JSON.stringify(lookup().progress));
    const revised=await shown(a);
    const newWork=f.core.store.work(revised.progress.last.work);
    assert.equal(revised.id,id);
    assert.equal(revised.version,2);
    assert.equal(revised.goal,next);
    assert.equal(revised.progress.last.topic,b.key);
    assert.equal(JSON.parse(newWork.frozen_config_json).model,'second');
    assert.equal(f.core.store.work(oldWork.id).status,'completed');
    assert.equal(f.core.store.work(oldWork.id).reply_message_id,oldWork.reply_message_id);
    const secondMessages=(await mobile.call(b.route+'/messages')).messages;
    assert.ok(secondMessages.some(m=>m.id===newWork.reply_message_id));
    assert.equal(secondMessages.some(m=>m.id===oldWork.reply_message_id),false);
    const configDevice=await f.pair('desktop',['read','execute','config']);
    const gone=await f.request('/core/api/personal/remove-definition',{headers:{authorization:'Bearer '+configDevice.token,
        'x-vcp-core-storage-id':f.core.store.storageId},body:{kind:'agent',id:'nobao',topicId:b.descriptor.topicId,requestId:randomUUID()}});
    assert.equal(gone.status,200);
    const calls=provider.calls.length;
    await fs.writeFile(root+'/'+file,'源话题删除以后才到的新材料');
    p.hint(id);
    await until(()=>lookup().progress.state==='blocked',()=>JSON.stringify(lookup().progress));
    assert.equal(lookup().progress.error,'CORE_TOPIC_NOT_FOUND');
    assert.equal(provider.calls.length,calls);
    assert.equal((await shown(a)).goal,null);
    assert.equal((await shown(a)).progress,undefined);
    assert.equal((await state(a)).items[0].goal,null);
    t.diagnostic(JSON.stringify({id,from:[initial.version,oldWork.id,oldWork.reply_message_id],
        to:[revised.version,newWork.id,newWork.reply_message_id],newCallsAfterSourceRemoval:0}));
});

test('I9: model backoff defers other new work and never replays a dispatched failure',async t=>{
    const {provider,f,a,b,send,control,current,works,dir,state}=await waiting(t,1);
    const other=await f.define({ownerId:'nobao',topicId:'later'});
    const next=randomUUID();
    await control(other,{kind:'accept',messageId:await send(other,'等另一份材料'),operationId:next,
        expected:0,wait:{count:1,until:Date.now()+120000}});
    const folder=(await state(b)).items.find(x=>x.id===next).progress.directory;
    provider.setReply((_body,res)=>res.writeHead(503).end());
    await fs.writeFile(dir+'/ready.txt','first');
    await recoveryUntil(()=>current().progress.state==='unknown');
    const original=works()[0];
    const model=JSON.parse(original.frozen_config_json).model;
    assert(f.core.runner.backgroundUntil(model)>Date.now());
    const calls=provider.calls.length;
    await fs.writeFile(folder+'/ready.txt','second');
    const later=()=>f.core.commitments.store.get('nobao',next).progress;
    await wait(()=>later().state==='providerWait','backoff');
    assert.equal(provider.calls.length,calls);
    assert.equal(works().find(w=>w.id!==original.id).dispatched,0);
    scripted(provider,['恢复后的新任务']);
    const now=later().due+50;
    const clock=t.mock.method(Date,'now',()=>now);
    f.core.runner.wake();
    await wait(()=>works().some(w=>w.status==='completed'),'new work only');
    clock.mock.restore();
    assert.equal(provider.calls.length,calls+1);
    assert.equal(f.core.store.work(original.id).status,'review_required');
    assert.equal((await state(a)).items.length,2);
});

test('I9: missing workspace waits without a model call, a same-name replacement cannot inherit authority',async t=>{
    const {provider,f,a,send,control,state}=await setup(t,true,'review-model');
    const engine=f.core.commitments.progress;
    const space=engine.space=await fs.mkdtemp(f.root+'/mounted-');
    const id=randomUUID(),messageId=await send(a,'持续检查此工作区');
    await control(a,{kind:'accept',operationId:id,messageId,expected:0,
        native:{access:'edit',watch:true,until:Date.now()+60000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const fingerprint=current().policy.spaceIdentity;
    assert.match(fingerprint,/^[a-f0-9]{64}$/);
    const calls=provider.calls.length;
    await fs.rename(space,space+'.offline');
    engine.hint(id);
    await wait(()=>current().state==='retry','resource offline');
    assert.match((await state(a)).items[0].progress.label,/原工作区/);
    assert.equal(provider.calls.length,calls);
    await fs.mkdir(space,{mode:0o700});
    engine.hint(id);
    await wait(()=>current().state==='blocked','different directory');
    assert.equal(current().error,'R3_SPACE_CHANGED');
    assert.equal(current().due,null);
    assert.equal(provider.calls.length,calls);
    await fs.rmdir(space);
    await fs.rename(space+'.offline',space);
    assert.equal(engine.spaceIdentity(),fingerprint);
    await control(a,{kind:'pause',operationId:randomUUID(),expected:1,id});
    await control(a,{kind:'resume',operationId:randomUUID(),expected:2,id});
    await wait(()=>current().state==='settling','original resource restored');
    await control(a,{kind:'revoke',operationId:randomUUID(),expected:3,id});
    assert.equal(provider.calls.length,calls);
});

test('I9: expiry keeps responsibility, a real re-sign resumes the same folder and version history',async t=>{
    const {f,a,send,control,state,provider}=await setup(t,true);
    const id=randomUUID(),messageId=await send(a,'等候新资料'),until=Date.now()+900;
    await control(a,{kind:'accept',operationId:id,messageId,expected:0,wait:{count:2,until}});
    const p=()=>f.core.commitments.store.get('nobao',id).progress;
    await wait(()=>p().state==='expired','wall clock expiry');
    const item=(await state(a)).items[0];
    assert.equal(item.state,'accepted');
    assert.equal(item.progress.due,null);
    const dir=item.progress.directory;
    const extend={kind:'renew',id,from:until,grant:id,operationId:randomUUID(),expected:1,
        wait:{count:2,until:Date.now()+30*86400000-1000}};
    await assert.rejects(control(a,{kind:'enable',id,operationId:randomUUID(),expected:1,
        wait:{count:2,until:Date.now()+60000}}),{code:'R3_RENEWAL_REQUIRED'});
    await control(a,extend);
    await fs.writeFile(dir+'/one.txt','hello');
    await wait(()=>p().count===1,'same folder resumed');
    assert.equal(p().policy.directory,dir);
    assert.equal(p().policy.until,extend.wait.until);
    assert.equal(provider.calls.length,1);
});

test('I19: headless Core recovers a signed wait and sees duplicate arrivals as one delivery',async t=>{
    const {f,ctx,dir,provider,works,current,mount,request}=await waiting(t,1);
    const {fork}=require('node:child_process');
    const {once}=require('node:events');
    const env={...ctx,VCP_CORE_DATA_DIR:f.directory,VCP_CORE_MODE:'remote',VCP_CORE_WORKSPACE:f.workspace,
        VCP_CORE_REMOTE_ORIGIN:f.endpoint,VCP_CORE_R3_STATUS_IPC:'1'};
    const events=[];
    const log=event=>events.push([Date.now(),event]);
    await f.stopCore();
    let child;
    async function start(){
        child=fork(require.resolve('./fixtures/r3HeadlessChild.cjs'),[],{
            execArgv:[],stdio:['ignore','ignore','inherit','ipc'],
            env:{PATH:process.env.PATH,HOME:f.root,TMPDIR:f.root,VCP_TEST_SERVER:BOX}
        });
        const ready=once(child,'message',{signal:AbortSignal.timeout(4000)});
        child.send({env,url:provider.url});
        assert.equal((await ready)[0],'ready');
        const id=randomUUID();
        const status=once(child,'message',{signal:AbortSignal.timeout(4000)});
        child.send({kind:'r3:status',id});
        const [reply]=await status;
        assert.equal(reply.kind,'r3:status-result');
        assert.equal(reply.id,id);
        const health=reply.health;
        assert.equal(health.authority,'enrolled');
        assert.equal(health.responsibilities.accepted,1);
        log('online');
        return child;
    }
    async function halt(){
        if(!child || child.exitCode!==null || child.signalCode!==null)return;
        const exit=once(child,'exit');
        if(child.connected)child.disconnect();
        const limit=setTimeout(()=>child.kill(),4000);
        try{assert.deepEqual(await exit,[0,null]);}finally{clearTimeout(limit);}
    }
    try{
        await start();
        const first=child;
        const exited=once(first,'exit');
        first.kill('SIGTERM');
        await exited;
        await start();
        assert.notEqual(first.pid,child.pid);
        assert.equal(provider.calls.length,1);
        const nonce=randomUUID();
        await fs.writeFile(dir+'/first.txt',nonce);
        await fs.writeFile(dir+'/duplicate.txt',nonce);
        log('arrived');
        await until(()=>provider.calls.length===2,()=>JSON.stringify(events));
        assert.ok(JSON.stringify(provider.calls[1].messages).includes(nonce));
        log('observed');
        // Verify the committed result before starting the foreground Core again.
        const db=new (require('node:sqlite').DatabaseSync)(ctx.VCP_CORE_R3_HOME+'/responsibilities.sqlite',{readOnly:true});
        try{
            const row=db.prepare('SELECT body FROM responsibilities WHERE id=?');
            await until(()=>JSON.parse(row.get(request.operationId).body).progress.state==='delivered',()=>JSON.stringify(events));
            log('delivered');
        }finally{db.close();}
    }finally{await halt();}
    await f.restart();mount();
    await until(()=>current().progress.state==='delivered',()=>current().progress.state);
    assert.deepEqual(works().map(w=>[w.status,w.dispatched]),[['completed',1]]);
    assert.equal(current().progress.last.work,works()[0].id);
    assert.equal(provider.calls.length,2);
    log('reconciled');
    const item=current();
    t.diagnostic(JSON.stringify({events,id:item.id,version:item.version,topic:item.current.topic,until:item.progress.policy.until,
        work:item.progress.last.work,reply:item.progress.last.reply,dispatches:1}));
});

test('I19: signer outage fences the deadline but does not hide the headless responsibility count',async t=>{
    const {f,ctx,a,state,works}=await waiting(t,1);
    const {readHealth}=require(BOX+'/modules/commitments/health');
    const status=()=>readHealth(f.core,ctx.VCP_CORE_R3_FINGERPRINT);
    const anchor=ctx.VCP_CORE_R3_ANCHOR+'/anchor.json';
    assert.equal(status().authority,'enrolled');
    const due=status().responsibilities.nextDue;
    assert.ok(due>Date.now());
    await fs.rename(anchor,anchor+'.offline');
    try{
        const health=status();
        assert.equal(health.authority,'unverified');
        assert.deepEqual(health.responsibilities,
            {accepted:1,paused:0,expired:0,unconfirmed:0,blocked:1,nextDue:null});
        assert.equal((await state(a)).items[0].progress.state,'authorityUnavailable');
        assert.equal(works().length,0);
    }finally{await fs.rename(anchor+'.offline',anchor);}
    assert.equal(status().authority,'enrolled');
    assert.equal(status().responsibilities.nextDue,due);
    assert.equal(status().responsibilities.blocked,0);
    f.core.commitmentUnavailable=true;
    try{assert.equal(status().responsibilities,'unavailable');}
    finally{f.core.commitmentUnavailable=false;}
});

test('I10: probes cannot lock an enrollment or hide an actual lockdown after the files return',async t=>{
    const {f,ctx,a,state,current,works,dir,tick,send}=await waiting(t,1);
    const {readHealth}=require(BOX+'/modules/commitments/health');
    const status=()=>readHealth(f.core,ctx.VCP_CORE_R3_FINGERPRINT);
    const anchor=ctx.VCP_CORE_R3_ANCHOR+'/anchor.json';
    const unavailable=anchor+'.offline';
    assert.equal(status().authority,'enrolled');
    await fs.rename(anchor,unavailable);
    try{
        assert.equal(status().authority,'unverified');
        assert.equal((await state(a)).items[0].progress.due,null);
    }finally{await fs.rename(unavailable,anchor);}
    assert.equal(status().authority,'enrolled');
    await fs.rename(anchor,unavailable);
    try{
        await fs.writeFile(dir+'/material.txt','an event');
        tick();
        await wait(()=>current().progress.state==='retry','authority lockdown');
    }finally{await fs.rename(unavailable,anchor);}
    assert.equal(status().authority,'unverified');
    assert.equal((await state(a)).items[0].progress.state,'authorityUnavailable');
    assert.equal(works().length,0);
    await send(a,'普通聊天继续可用');
    assert.equal(works().length,0);
});

async function forgeSpace(t,f){
    const root=await fs.mkdtemp(f.root+'/space-');
    f.core.commitments.progress.space=root;
    const manager=f.core.runner.chat.config.pluginManager;
    const prev={space:process.env.VCP_CORE_R3_NATIVE_SPACE,db:process.env.VCP_CORE_DATA_DIR};
    const owner=process.env.VCP_CORE_R3_NATIVE_OWNER;
    process.env.VCP_CORE_R3_NATIVE_OWNER='nobao';
    process.env.VCP_CORE_R3_NATIVE_SPACE=root;
    process.env.VCP_CORE_DATA_DIR=f.directory;
    const plugin=BOX+'/Plugin/ProjectForge';
    const service=require(plugin+'/index.cjs');
    manager.plugins.set('ProjectForge',JSON.parse(await fs.readFile(plugin+'/plugin-manifest.json.block')));
    manager.serviceModules.set('ProjectForge',{module:service});
    t.after(async()=>{
        manager.plugins.delete('ProjectForge');manager.serviceModules.delete('ProjectForge');
        await service.shutdown();
        delete require.cache[require.resolve(plugin+'/index.cjs')];
        for(const [name,value] of [['VCP_CORE_R3_NATIVE_OWNER',owner],['VCP_CORE_R3_NATIVE_SPACE',prev.space],['VCP_CORE_DATA_DIR',prev.db]]){
            if(value===undefined)delete process.env[name];else process.env[name]=value;
        }
    });
    const cmd=(action,args)=>requestTool(action,args).replace('R3Source','ProjectForge');
    return {root,cmd,service};
}

async function explorationFixture(t){
    const fixture=await setup(t,true,'review-model');
    const {provider,f,a,control,send}=fixture;
    const {root,cmd}=await forgeSpace(t,f);
    const operationId=randomUUID();
    const messageId=await send(a,'请持续留意适合我的改进机会，按证据决定是否值得提醒');
    const native={access:'read',watch:true,explore:true,until:Date.now()+120000};
    const request={kind:'accept',messageId,operationId,native,expected:0};
    const status=()=>f.core.commitments.store.get('nobao',operationId).progress;
    const tick=()=>f.core.commitments.progress.hint(operationId);
    const total=()=>f.core.store.db.prepare('select count(*) n from messages where conversation_id=?').get(a.key).n;
    const note=JSON.stringify({kind:'suggest',finding:'旧方案需手工核对。',value:'可减少重复检查',next:'先用合成记录做对照',limits:'尚未运行',basis:['E1']});
    const verdict=JSON.stringify({decision:'pass',reason:'已核对相关资料',basis:['E1']});
    const read=cmd('ReadCode',{path:'facts.md'});
    return {...fixture,request,root,status,cmd,tick,total,note,read,verdict};
}

test('I12: signed exploration, evidence, silence on duplicate and dismissal without escalation',async t=>{
    const {provider,a,b,c,control,state,request,root,status,tick,total,note,read,verdict}=await explorationFixture(t);
    const native=request.native;
    await assert.rejects(control(a,{...request,native:{...native,access:'edit'}}));
    await assert.rejects(control(a,{...request,native:{...native,watch:false}}));
    await control(a,request);
    await wait(()=>status().state==='waiting'&&status().checked,'empty workspace');
    assert.equal(provider.calls.length,1);
    await assert.rejects(control(a,{...request,native:{access:'read',watch:true,until:native.until}}),
        {code:'COMMITMENT_COMMAND_CONFLICT'});
    scripted(provider,[read,note,verdict]);
    await fs.writeFile(root+'/facts.md','旧方案每次都需手工核对。');tick();
    await wait(()=>status().state==='delivered','reviewed note');
    const items=(await state(b)).items;
    assert.equal(items.length,1);
    const [o]=items[0].progress.opportunities;
    assert.equal(o.source.name,'facts.md');
    assert.equal(o.value,'可减少重复检查');
    assert.equal(total(),3);
    assert.equal((await state(c)).items.length,0);
    assert.match(JSON.stringify(provider.calls[1]),/主动探索/);
    assert.doesNotMatch(JSON.stringify(provider.calls[1]),/EditCode/);
    const first=status().checked;
    await fs.copyFile(root+'/facts.md',root+'/copy.md');tick();
    await wait(()=>status().checked>first,'dedup');
    assert.equal(provider.calls.length,4);
    const dismiss={kind:'dismiss',id:request.operationId,expected:1,operationId:randomUUID(),candidate:{key:o.key,value:o.value}};
    await assert.rejects(control(b,{...dismiss,candidate:{...dismiss.candidate,value:'tampered'}}));
    const decision=await control(b,dismiss);
    assert.deepEqual((await control(b,dismiss)).receipt,decision.receipt);
    assert.equal((await state(a)).items[0].progress.opportunities.length,0);
    scripted(provider,[read,note]);
    await fs.writeFile(root+'/noise.md','irrelevant change');tick();
    await wait(()=>status().state==='quiet','same evidence stays quiet');
    assert.equal(total(),3);assert.equal(provider.calls.length,6);
    assert.equal(status().policy.access,'read');
    assert.equal(status().policy.watch,true);
});

test('I12: no candidate on first quiet decision or an ungrounded claim from a listing',async t=>{
    const {provider,a,control,request,root,status,cmd,tick,total,note}=await explorationFixture(t);
    await fs.writeFile(root+'/facts.md','not relevant');
    scripted(provider,[cmd('ListFiles'),'{"kind":"quiet"}']);
    await control(a,request);
    await wait(()=>status().state==='quiet','quiet');
    assert.equal(total(),2);assert.equal(provider.calls.length,3);
    scripted(provider,[cmd('ListFiles'),note,note]);
    await fs.writeFile(root+'/other.md','a name alone is not evidence');tick();
    await wait(()=>['needsEvidence','stalled'].includes(status().state),'reject unsupported discovery');
    assert.equal(total(),2);assert(!status().last);
});

test('I11: native Outline uses the real project index; malformed paths are denied before tool effects',async t=>{
    const {provider,f,a,send}=await setup(t,true,'review-model');
    const {root,cmd,service}=await forgeSpace(t,f);
    await fs.writeFile(root+'/example.js','function weekNumber(day){ return day; }\n');
    scripted(provider,[cmd('Outline',{path:'example.js'}),'已取得函数位置']);
    await send(a,'列出该文件的函数');
    const result=f.core.store.db.prepare("select result_json from work_invocations where plugin_name='ProjectForge'").get();
    assert.match(result.result_json,/weekNumber/);
    const runtime=require(BOX+'/modules/requestExecutionContext');
    await runtime.runCoreTurn({workId:randomUUID(),signal:new AbortController().signal,
        fence(){},clientKind:'desktop',coreNativeAuthority:{agentId:'nobao',assertCurrent(){}}},async()=>{
        for(const path of ['../external','/rooted','hidden/.private','a,b','alias:12']){
            assert.throws(()=>service.assertCoreAuthority({command:'ReadCode',path}));
        }
    });
});

test('I11: live routes reject an unbound service even with a familiar name',async t=>{
    const {f}=await setup(t,true,'review-model');
    const manager=f.core.runner.chat.config.pluginManager;
    const real=manager.plugins.get('AgentAssistant');
    const old=manager.serviceModules.get('AgentAssistant');
    t.after(()=>{
        if(real)manager.plugins.set('AgentAssistant',real);else manager.plugins.delete('AgentAssistant');
        if(old)manager.serviceModules.set('AgentAssistant',old);else manager.serviceModules.delete('AgentAssistant');
    });
    manager.plugins.set('AgentAssistant',{name:'AgentAssistant',communication:{protocol:'direct'}});
    manager.serviceModules.set('AgentAssistant',{module:{processToolCall(){throw Error('must not dispatch');}}});
    assert.throws(()=>manager.assertScopedTool('AgentAssistant',{},{}),{code:'R3_RESOURCE_UNBOUND'});
    assert(!manager.describeCoreTools({}).some(x=>x.name==='AgentAssistant'));
});

test('I12: a corrected original retires the old suggestion and can produce a new reviewed one',async t=>{
    const {provider,a,f,control,state,request,root,status,tick,total,note,read,verdict}=await explorationFixture(t);
    const file=root+'/facts.md';
    await fs.writeFile(file,'旧方案每次都需手工核对。');
    scripted(provider,[read,note,verdict]);
    await control(a,request);
    await wait(()=>status().state==='delivered','first recommendation');
    const [first]=status().opportunities;
    assert(first.originals[0].sha256);
    scripted(provider,[read,note.replace('旧方案需手工核对。','新规则已提供校验，但漏了异常。'),verdict]);
    await fs.writeFile(file,'新规则已有自动校验，但异常数据没有校验。');tick();
    await wait(()=>status().last.work!==first.work,'new version');
    const open=(await state(a)).items[0].progress.opportunities;
    assert.equal(open.length,1);
    assert.notEqual(open[0].key,first.key);
    assert.equal(total(),4);
    assert.equal(f.core.commitments.store.list('nobao').length,1);
    const clock=t.mock.method(Date,'now',()=>open[0].until+1);
    assert.equal((await state(a)).items[0].progress.opportunities.length,0);
    clock.mock.restore();
});

test('I12: a quiet model may decline weak signals without manufacturing tool activity',async t=>{
    const {provider,a,control,request,root,status,total}=await explorationFixture(t);
    await fs.writeFile(root+'/noise.md','unrelated');
    scripted(provider,['{"kind":"quiet"}']);
    await control(a,request);
    await wait(()=>status().state==='quiet','quiet without tool');
    assert.equal(provider.calls.length,2);
    assert.equal(total(),2);
    assert(!status().last);
});

test('I19: same Agent reads the same ProjectForge revision in chat and after a real workspace outage',async t=>{
    const {f,a,provider,send,control}=await setup(t,true,'review-model');
    const {root,cmd}=await forgeSpace(t,f);
    // No desktop reporter in this fixture. Ask the native prompt renderer for both cards.
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',
        systemPrompt:'Fixture {{VCPToolCallFormat}} {{VCPProjectForge}}'}},()=>{});
    const id=randomUUID(),marker=randomUUID(),file='receipt.md';
    const read=cmd('ReadCode',{path:file});
    await fs.writeFile(root+'/'+file,marker);
    scripted(provider,[read,'已核实。']);
    const messageId=await send(a,'请只读核查 receipt.md 原件。');
    const receipts=()=>f.core.store.db.prepare("SELECT result_json FROM work_invocations WHERE plugin_name='ProjectForge' AND status='returned' ORDER BY rowid")
        .all().map(row=>JSON.parse(JSON.parse(row.result_json).result));
    const [front]=receipts();
    assert.ok(front.text.includes(marker));
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const before=provider.calls.length;
    scripted(provider,[read,'已核实原件 [E1]',decision('pass','原件已经核对','none',['E1'])]);
    await control(a,{kind:'accept',messageId,operationId:id,expected:0,native:{access:'read',watch:false,until:Date.now()+90000}});
    const start=Date.now();
    await fs.rename(root,root+'.offline');
    await wait(()=>current().state==='retry','offline on first check');
    assert.equal(current().error,'R3_SPACE_OFFLINE');
    assert.equal(provider.calls.length,before);
    const due=current().due;
    await fs.rename(root+'.offline',root);
    // No hint, fake time or due-index edits: the host must wake on the original timer.
    await until(()=>current().state==='delivered',()=>JSON.stringify([current().state,current().error]));
    const done=Date.now();
    assert.ok(done>=due);
    assert.equal(current().due,null);
    assert.deepEqual(receipts(),[front,front]);
    for(const index of [0,before]){
        const packet=JSON.stringify(provider.calls[index].messages);
        assert.match(packet,/ReadCode/);
        assert.doesNotMatch(packet,/EditCode/);
    }
    t.diagnostic(JSON.stringify({start,due,done,id,until:current().policy.until,version:front.version,sha256:front.sha256,
        calls:f.core.store.db.prepare("SELECT id,work_id,status FROM work_invocations WHERE plugin_name='ProjectForge' ORDER BY rowid").all()}));
});

test('I11: ordinary desktop reads a fresh original with the native protocol and no edit grant',async t=>{
    const {provider,f,a,send}=await setup(t,true,'review-model');
    const {root,cmd}=await forgeSpace(t,f);
    // No desktop reporter in this fixture. Ask the native prompt renderer for both cards.
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',
        systemPrompt:'Fixture {{VCPToolCallFormat}} {{VCPProjectForge}}'}},()=>{});
    const marker=randomUUID();
    await fs.writeFile(root+'/facts.md',marker);
    scripted(provider,[cmd('ReadCode',{path:'facts.md'}),'已核对。']);
    await send(a,'请只查一次当前工作区里的 facts.md 原件');
    const packet=JSON.stringify(provider.calls[0]);
    assert.match(packet,/<<<\[TOOL_REQUEST\]>>>/);
    assert.match(packet,/<<<\[END_TOOL_REQUEST\]>>>/);
    assert.match(packet,/ProjectForge/);
    assert.doesNotMatch(packet,/EditCode/);
    assert(!packet.includes(marker));
    assert(JSON.stringify(provider.calls[1]).includes(marker));
    assert.equal(f.core.commitments.store.list('nobao').length,0);
});

async function publicExploration(t){
    const api=await setup(t,true,'review-model');
    const {f,send,a}=api;
    const version=researchFixture(t,f);
    const messageId=await send(a,'请持续留意上游，自己发现改进机会。');
    const id=randomUUID();
    const research={explore:true,until:Date.now()+100000};
    const intent={kind:'accept',expected:0,operationId:id,messageId,research};
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const tick=()=>f.core.commitments.progress.hint(id);
    const note=JSON.stringify({kind:'suggest',finding:'存在对文档的引用',value:'降低核对成本',next:'验证链接',limits:'只查公开代码',basis:['alpha.js']});
    const read=requestTool('Read',{path:'alpha.js'});
    const pass=JSON.stringify({decision:'pass',reason:'有源码依据',basis:['E1'],issue:'none'});
    return {...api,version,intent,current,tick,note,read,pass,id};
}

test('I13: public suggestions bind returned blobs, keep scope through renewal and respect signed dismissal',async t=>{
    const {a,b,provider,state,control,current,version,intent,tick,note,read,pass,id}=await publicExploration(t);
    scripted(provider,[read,note,pass]);
    await control(a,intent);
    await wait(()=>current().state==='delivered','public suggestion');
    const [o]=(await state(b)).items[0].progress.opportunities;
    assert.equal(o.originals[0].blob,'1'.repeat(40));
    assert.deepEqual(o.originals[0].lines,[1]);
    assert.equal(o.head,version.head);
    assert.equal(current().last.checks[0].decision,'pass');
    assert.match(provider.calls[1].messages[0].content,/开放探索/);
    await assert.rejects(control(a,{...intent,research:{until:intent.research.until}}),{code:'COMMITMENT_COMMAND_CONFLICT'});
    const renew={kind:'renew',id,operationId:randomUUID(),expected:1,grant:id,from:intent.research.until,research:{until:Date.now()+180000}};
    await assert.rejects(control(b,renew));
    await control(b,{...renew,research:{...renew.research,explore:true}});
    assert.equal(current().policy.explore,true);
    await control(b,{kind:'dismiss',operationId:randomUUID(),id,expected:2,candidate:{key:o.key,value:o.value}});
    assert.equal((await state(a)).items[0].progress.opportunities.length,0);
    scripted(provider,[read,note]);
    version.head='b'.repeat(40);version.changed=['beta.md'];tick();
    await wait(()=>current().state==='quiet','no duplicate');
    assert.equal(current().opportunities.length,0);
    assert.equal(provider.calls.length,6);
});

test('I13: a changed original retires an old public suggestion even if no new report is warranted',async t=>{
    const {a,provider,control,current,version,intent,tick,note,read,pass}=await publicExploration(t);
    scripted(provider,[read,note,pass]);
    await control(a,intent);
    await wait(()=>current().state==='delivered','initial finding');
    const last=current().last;
    scripted(provider,['{"kind":"quiet"}']);
    version.head='c'.repeat(40);version.changed=['alpha.js'];tick();
    await wait(()=>current().state==='quiet','quiet on new upstream');
    assert.equal(current().head,version.head);
    assert.equal(current().opportunities.length,0);
    assert.deepEqual(current().last,last);
    const checked=current().checked;tick();
    await wait(()=>current().checked>checked,'same revision');
    assert.equal(provider.calls.length,5);
});

test('I13: a made-up path cannot become an upstream opportunity',async t=>{
    const {a,provider,control,current,intent,note,read}=await publicExploration(t);
    scripted(provider,[read,note.replace('alpha.js','other.js'),'{"kind":"quiet"}']);
    await control(a,intent);
    await wait(()=>current().state==='quiet','declined after correction');
    assert.equal(current().last,undefined);
    assert.equal(current().hold.checks[0].issue,'discovery');
    assert.equal(provider.calls.length,4);
});

test('I13: the old signed public instruction stays identical, and a reviewer is required for open exploration',async t=>{
    const {f,a,control,send,state}=await setup(t,true);
    researchFixture(t,f);
    const legacy=require(BOX+'/modules/commitments/investigation').policy({model:'synthetic'},undefined,f.core.runner.chat.config.pluginManager);
    assert.equal(legacy.instruction,'6140edb5c3e436c86ba996ab9322f854ebf12ac6cbade0928da9b3c3d01130cb');
    assert.equal((await state(a)).canExplorePublic,false);
    const messageId=await send(a,'请持续留意上游');
    const intent={kind:'accept',operationId:randomUUID(),messageId,expected:0,research:{explore:true,until:Date.now()+120000}};
    await assert.rejects(control(a,intent),{code:'R3_REVIEW_MODEL_REQUIRED'});
    assert.equal(f.core.commitments.store.list('nobao').length,0);
});

test('I13: neither a partial review nor an unrelated repository can authorize an open suggestion',async t=>{
    const {a,provider,control,current,intent,read,note,pass}=await publicExploration(t);
    await assert.rejects(control(a,{...intent,research:{...intent.research,repository:'unbound'}}));
    const two=JSON.parse(note);two.basis.push('beta.md');
    scripted(provider,[read,requestTool('Read',{path:'beta.md'}),JSON.stringify(two),pass]);
    await control(a,intent);
    await wait(()=>current().state==='invalidReview','partial review refused');
    assert.equal(current().hold.code,'R3_BASIS_INCOMPLETE');
    assert(!current().last && !current().opportunities?.length);
});

async function comparisonFixture(t){
    const api=await publicExploration(t);
    const {f,intent,state,a}=api;
    const engine=f.core.commitments.progress;
    const local=require(BOX+'/modules/commitments/integrated');
    const manifest=local.manifest('e'.repeat(40));
    engine.reference=JSON.stringify(manifest);
    const integrated=(await state(a)).integrated;
    const file='@integrated/modules/commitments/acceptance.js';
    assert(integrated?.files[file]);
    intent.research.integrated=integrated;
    const readLocal=requestTool('Read',{path:file,query:'verdict'});
    const suggestion=JSON.stringify({...JSON.parse(api.note),decision:'covered',basis:['alpha.js',file]});
    const review=JSON.stringify({...JSON.parse(api.pass),basis:['E1','E2']});
    return {...api,engine,manifest,file,readLocal,suggestion,review};
}

for(const decision of ['adopt','covered','defer'])test('I14: bind two different originals for '+decision,async t=>{
    const {provider,control,a,b,c,current,state,intent,read,readLocal,suggestion,review,file,id}=await comparisonFixture(t);
    scripted(provider,[read,readLocal,suggestion.replace('covered',decision),review]);
    await control(a,intent);
    await wait(()=>current().state==='delivered','reviewed comparison');
    const item=(await state(b)).items[0];
    const [o]=item.progress.opportunities;
    assert.equal(o.decision,decision);
    assert.equal(o.revision,'e'.repeat(40));
    assert.equal(o.originals[1].blob,intent.research.integrated.files[file]);
    assert(o.originals[1].local && !o.originals[0].local);
    assert.equal((await state(c)).items.length,0);
    assert.match(JSON.stringify(provider.calls.at(-1)),/integratedRevision/);
    assert.equal(provider.calls.length,5);
    const {integrated,...old}=intent.research;
    await assert.rejects(control(a,{...intent,research:old}),{code:'COMMITMENT_COMMAND_CONFLICT'});
    await assert.rejects(control(b,{kind:'renew',operationId:randomUUID(),id,grant:id,expected:1,
        from:old.until,research:{...old,until:old.until+60000}}));
});

test('I14: old public exploration cannot read the installed source even by guessing a name',async t=>{
    const {provider,control,a,current,intent,readLocal}=await comparisonFixture(t);
    delete intent.research.integrated;
    scripted(provider,[readLocal,'{"kind":"quiet"}']);
    await control(a,intent);
    await wait(()=>current().state==='quiet','unbound reference');
    const payload=JSON.stringify(provider.calls.at(-1));
    assert(!payload.includes('function verdict('));
    assert(!current().last);
});

test('I14: reject a widened reference and a stale local digest before signing',async t=>{
    const {control,a,intent,manifest,engine,file}=await comparisonFixture(t);
    const research=structuredClone(intent.research);
    research.integrated.files['@integrated/../../private.js']='d'.repeat(64);
    await assert.rejects(control(a,{...intent,research}),{code:'R3_REFERENCE_CHANGED'});
    manifest.files[file]='0'.repeat(64);engine.reference=JSON.stringify(manifest);
    await assert.rejects(control(a,intent),{code:'R3_REFERENCE_CHANGED'});
});

test('I14: one-sided opinions never become recommendations',async t=>{
    const {provider,control,a,current,intent,read,note}=await comparisonFixture(t);
    scripted(provider,[read,JSON.stringify({...JSON.parse(note),decision:'adopt'}),'{"kind":"quiet"}']);
    await control(a,intent);
    await wait(()=>current().state==='quiet','single source declined');
    assert(!current().last);
    assert.equal(current().hold.checks[0].issue,'discovery');
});

test('I14: when the signed release changes during review, a late pass cannot publish',async t=>{
    const {provider,control,a,current,call,intent,engine,read,readLocal,suggestion,review,manifest}=await comparisonFixture(t);
    const replies=[read,readLocal,suggestion];
    let allow;
    provider.setReply((body,res)=>{
        const answer=content=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
        if(body.model==='review-model')allow=()=>answer(review);
        else answer(replies.shift());
    });
    await control(a,intent);
    await wait(()=>!!allow,'review in flight');
    engine.reference=JSON.stringify({...manifest,revision:'f'.repeat(40)});
    allow();
    await wait(()=>['blocked','unknown'].includes(current().state),'old release fenced');
    assert.equal((await call(a,'messages')).messages.length,2);
    assert(!current().last&&!current().opportunities?.length);
    assert.equal(provider.calls.length,5);
});

test('I14: a verdict covering only the upstream half is not enough to publish',async t=>{
    const {provider,control,a,current,intent,read,readLocal,suggestion,pass}=await comparisonFixture(t);
    scripted(provider,[read,readLocal,suggestion,pass]);
    await control(a,intent);
    await wait(()=>current().state==='invalidReview','two-sided verification');
    assert.equal(current().hold.code,'R3_BASIS_INCOMPLETE');
    assert(!current().last&&!current().opportunities?.length);
});

test('I14: long two-sided findings can pass, oversized reports get length feedback without new reads',async t=>{
    const {provider,control,a,current,intent,read,readLocal,suggestion,review}=await comparisonFixture(t);
    const draft=n=>JSON.stringify({...JSON.parse(suggestion),finding:'证'.repeat(n)});
    scripted(provider,[read,readLocal,draft(1201),draft(830),review]);
    await control(a,intent);
    await wait(()=>current().state==='delivered','shortened finding reviewed');
    assert.equal(current().last.checks[0].issue,'length');
    assert.match(current().last.checks[0].reason,/finding.*1200/);
    assert.equal(current().opportunities[0].finding.length,830);
    assert.equal(current().last.refs.length,2);
    assert.equal(current().last.checks[1].decision,'pass');
});

test('I14: quoted VCP placeholders remain inert before review and in the stored finding',()=>{
    const {parse}=require(BOX+'/modules/commitments/exploration');
    const raw=JSON.stringify({kind:'suggest',decision:'covered',finding:'回调占位符 {{VCP_ASYNC_RESULT...}}',
        value:'包含 {{example}}',next:'核实',limits:'未执行',basis:['one','two']});
    const sources=['one','two'].map((name,i)=>({id:'E'+(i+1),name,lines:[[1,'x']]}));
    const output=parse(raw,sources,true);
    assert(!output.text.includes('{{'));
    assert.match(output.note.finding,/｛｛VCP_ASYNC_RESULT/);
    assert.equal(parse(raw,sources),null);
    assert.equal(parse(raw.replace('回调','<<<[TOOL_REQUEST]>>>'),sources,true),null);
});

async function trialFixture(t){
    const api=await comparisonFixture(t);
    const exp=require(BOX+'/modules/commitments/experiment');
    api.intent.research.trial=api.engine.trial=exp.fingerprint();
    const plan={hypothesis:'未收到事件仍能核实归档',initial:'covered',control:'finish',
        variant:'offline,finish,reopen,hide',predict:'visible,visible'};
    const run=requestTool('Experiment',plan);
    const report=JSON.stringify({...JSON.parse(api.suggestion),decision:'defer',
        reflection:'原以为两组都可取回，但归档不可用时未能验证，暂缓结论。'});
    const verdict=JSON.stringify({...JSON.parse(api.review),basis:['E1','E2','E3']});
    return {...api,exp,plan,run,report,verdict};
}

test('I15: the signed plan runs in isolation, a false prediction changes advice and all evidence is reviewed',async t=>{
    const {provider,control,a,b,state,current,intent,read,readLocal,run,report,verdict}=await trialFixture(t);
    scripted(provider,[read,readLocal,run,report,verdict]);
    await control(a,intent);
    await wait(()=>current().state==='delivered','independent experiment');
    const [o]=(await state(b)).items[0].progress.opportunities;
    const [e]=o.experiments;
    assert.deepEqual(e.matched,[true,false]);
    assert.equal(e.plan.initial,'covered');
    assert.equal(o.decision,'defer');
    assert.equal(e.observations.variant.observed,'unknown');
    assert.equal(e.observations.variant.state,'completed');
    assert.equal(e.observations.control.otherTopic,false);
    assert.equal(e.observations.control.verified,true);
    assert.equal(e.observations.control.visible,true);
    assert.equal(e.program,intent.research.trial);
    assert.equal(e.revision,intent.research.integrated.revision);
    assert.deepEqual(current().last.checks[0].basis,['E1','E2','E3']);
    assert(JSON.parse(provider.calls.at(-1).messages[1].content).sources[2].trial);
    const {trial,...legacy}=intent.research;
    await assert.rejects(control(a,{...intent,research:legacy}),{code:'COMMITMENT_COMMAND_CONFLICT'});
});

test('I15: no experiment receipt, no publication, even if a model claims to have run it',async t=>{
    const {provider,control,a,current,intent,read,readLocal,report}=await trialFixture(t);
    scripted(provider,[read,readLocal,report,'{"kind":"quiet"}']);
    await control(a,intent);
    await wait(()=>current().state==='quiet','withdraw unverified claim');
    assert(!current().last);
    assert.equal(current().hold.checks[0].issue,'experiment');
});

test('I15: source-only review cannot approve an experimental claim',async t=>{
    const {provider,control,a,current,intent,read,readLocal,run,report,review}=await trialFixture(t);
    scripted(provider,[read,readLocal,run,report,review]);
    await control(a,intent);
    await wait(()=>current().state==='invalidReview','review omitted experiment');
    assert.equal(current().hold.code,'R3_BASIS_INCOMPLETE');
    assert(!current().last);
});

test('I15: signed probe, no scripts, archive restoration, missed events and failure are distinguishable',async t=>{
    const {a,control,intent,exp,plan}=await trialFixture(t);
    await assert.rejects(control(a,{...intent,research:{...intent.research,trial:'0'.repeat(64)}}),{code:'R3_REFERENCE_CHANGED'});
    for(const op of ['finish,exec','../test','hide,finish','reopen,finish','finish,fail','finish']){
        assert(!exp.design({...plan,variant:op}));
    }
    const p=exp.design({...plan,control:'fail',variant:'offline,finish,hide,reopen,restore,refresh'});
    const signal=new AbortController().signal;
    const observed=await exp.run(p,intent.research,signal,()=>{});
    assert.deepEqual(observed.matched,[true,true]);
    assert.equal(observed.observations.control.observed,'failed');
    assert.deepEqual(observed.observations.variant.events,[]);
    assert.equal(observed.observations.variant.verified,true);
    await assert.rejects(exp.run(p,intent.research,AbortSignal.abort(),()=>{}));
});

test('I15: the prior comparison grant cannot start a probe or renew into validation',async t=>{
    const {a,control,intent,provider,current,read,readLocal,suggestion,review,exp,id}=await trialFixture(t);
    const {trial,...comparison}=intent.research;
    const execute=t.mock.method(exp,'run',()=>{throw Error('unexpected execution');});
    scripted(provider,[read,readLocal,suggestion,review]);
    await control(a,{...intent,research:comparison});
    await wait(()=>current().state==='delivered','old comparison');
    assert(!current().policy.trial);
    await assert.rejects(control(a,{kind:'renew',id,operationId:randomUUID(),expected:1,grant:id,from:comparison.until,
        research:{...intent.research,until:comparison.until+60000}}),{code:'R3_RENEWAL_CONFLICT'});
    const {Investigation}=require(BOX+'/modules/commitments/investigation');
    const turn=new Investigation({root:'/not-used',load:()=>({p:current()})},{},new AbortController().signal,()=>{});
    assert.throws(()=>turn.allowed('R3Source',{command:'Experiment'}),{code:'RESEARCH_SCOPE_DENIED'});
    await assert.rejects(turn.use({command:'Experiment'}),{code:'RESEARCH_SCOPE_DENIED'});
    assert.equal(execute.mock.callCount(),0);
});

test('I15: a different executable hash is rejected even for a valid design',async t=>{
    const {intent,exp,plan}=await trialFixture(t);
    const policy={...intent.research,trial:'0'.repeat(64)};
    await assert.rejects(exp.run(exp.design(plan),policy,new AbortController().signal,()=>{}),{code:'R3_REFERENCE_CHANGED'});
});

test('I15: revocation fences a late experiment receipt before a plan is recorded',async t=>{
    const {control,a,intent,read,readLocal,run,provider,exp,current,call,id}=await trialFixture(t);
    const {promise,resolve}=Promise.withResolvers();
    let started=false;
    t.mock.method(exp,'run',async()=>{started=true;return promise;});
    scripted(provider,[read,readLocal,run]);
    await control(a,intent);
    await wait(()=>started,'probe started');
    await control(a,{kind:'revoke',id,operationId:randomUUID(),expected:1});
    resolve({shouldNeverBeCommitted:true});
    await wait(()=>!current().due,'revoked');
    assert(!current().last && !current().pending?.trials);
    assert.equal((await call(a,'messages')).messages.length,2);
});

async function labFixture(t){
    const api=await setup(t,true,'review-model');
    const {f,send,state,a}=api;
    const {root,cmd,service}=await forgeSpace(t,f);
    const code='module.exports=x=>x>10?0:5;';
    await fs.writeFile(root+'/fee.cjs',code);
    const id=randomUUID();
    const messageId=await send(a,'持续跟进免运费规则，自己设计通用实验。');
    const lab=(await state(a)).lab;
    assert.match(lab,/^[0-9a-f]{64}$/);
    const native={access:'read',lab,watch:true,until:Date.now()+180000};
    const intent={kind:'accept',operationId:id,messageId,expected:0,native};
    const run=(design,probe='return subject(input);')=>cmd('RunExperiment',{path:'fee.cjs',hypothesis:'满十元免运费',design,probe});
    const read=cmd('ReadCode',{path:'fee.cjs'});
    const first=run('check("a",9,5);check("b",10,0);');
    const second=run('check("b",10,0);check("c",11,0);');
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const verdict=decision('pass','已核对源码和实测结果','none',['E1','E2','E3']);
    return {...api,root,code,service,cmd,id,intent,run,read,first,second,current,verdict};
}

test('I16: a boundary counterexample forces a new test and both runs must remain visible',async t=>{
    const {a,b,provider,control,current,state,intent,read,first,second,verdict,code,root}=await labFixture(t);
    scripted(provider,[read,first,'临界值和预期不同 [E2]',read,second,'十元仍收五元，十一元免费 [E2][E4]',
        decision('pass','已核对','none',['E1','E2','E3','E4'])]);
    await control(a,intent);
    await until(()=>['delivered','unknown','invalidReview','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(0,900));
    const p=(await state(b)).items[0].progress;
    assert.equal(p.state,'delivered',JSON.stringify(p).slice(0,500));
    assert.equal(p.last.checks[0].issue,'experiment');
    assert.deepEqual(p.last.experiments.map(r=>r.cases.map(c=>c.matched)),[[true,false],[false,true]]);
    assert.equal(p.last.experiments[0].cases[1].actual,5);
    assert.notEqual(p.last.experiments[0].program,p.last.experiments[1].program);
    assert.equal(await fs.readFile(root+'/fee.cjs','utf8'),code);
    assert.deepEqual(await fs.readdir(root),['fee.cjs']);
    assert.match(JSON.stringify(provider.calls[1]),/RunExperiment/);
    assert.doesNotMatch(JSON.stringify(provider.calls[1]),/EditCode/);
});

test('I16: partial review of a rerun is not enough',async t=>{
    const {a,provider,control,current,intent,read,first,second}=await labFixture(t);
    scripted(provider,[read,first,second,'边界差异 [E2]',approve]);
    await control(a,intent);
    await wait(()=>current().state==='invalidReview','partial verdict');
    assert.equal(current().hold.code,'R3_BASIS_INCOMPLETE');
    assert(!current().last);
});

test('I16: old grants cannot discover or acquire generated execution by renewal',async t=>{
    const {a,provider,control,current,intent,read,service,id}=await labFixture(t);
    const {lab,...legacy}=intent.native;
    assert(!service.describeScope(legacy).some(c=>c.command==='RunExperiment'));
    await assert.rejects(control(a,{...intent,native:{...intent.native,access:'edit'}}));
    await assert.rejects(control(a,{...intent,native:{...intent.native,lab:'0'.repeat(64)}}));
    scripted(provider,[read,'已读 [E1]',decision('pass','已核实','none',['E1'])]);
    await control(a,{...intent,native:legacy});
    await wait(()=>current().state==='delivered','legacy');
    await assert.rejects(control(a,intent),{code:'COMMITMENT_COMMAND_CONFLICT'});
    await assert.rejects(control(a,{kind:'renew',id,operationId:randomUUID(),expected:1,grant:id,from:legacy.until,
        native:{...intent.native,until:legacy.until+60000}}),{code:'R3_RENEWAL_CONFLICT'});
});

test('I16: generated code is isolated, cannot change a snapshot, and malformed measurements never count',async t=>{
    const {root,code}=await labFixture(t);
    const {runExperiment}=require(BOX+'/Plugin/ProjectForge/experiment.cjs');
    const snap=require(BOX+'/modules/commitments/nativeWork').snapshot(root);
    const test=(design,probe,signal=new AbortController().signal)=>
        runExperiment(root,snap,'fee.cjs',{hypothesis:'免运费条件',design,probe},signal,()=>{});
    const inputs='check("a",8,5);check("b",15,0);';
    const inspect=await test('const fs=require("node:fs");check("a",8,fs.existsSync("./fee.cjs"));check("b",15,false);',
        'return Boolean(process.env.HOME || process.env.API_Key || typeof expected!=="undefined");');
    assert.deepEqual(inspect.experiment.cases.map(c=>c.matched),[true,true]);
    const writes=await test(inputs,'require("node:fs").writeFileSync("./fee.cjs","x");return 0;');
    assert.equal(writes.experiment.stage,'measure');
    assert(writes.experiment.error);
    assert.equal(await fs.readFile(root+'/fee.cjs','utf8'),code);
    assert.equal((await test(inputs,'return 1/0;')).experiment.stage,'measure');
    assert.equal((await test('check("x",8,5);check("y",8,5);','return 1;')).experiment.stage,'design');
    assert.equal((await test('check("x",','return 0;')).experiment.stage,'design');
    await assert.rejects(test(inputs,'return subject(input);',AbortSignal.abort()));
});

test('I16: a data-only project can recover from a bad probe and publish a reviewed result',async t=>{
    const {a,root,provider,control,current,intent,cmd,verdict}=await labFixture(t);
    await fs.writeFile(root+'/people.json','[{"id":"X"},{"id":"Y"}]');
    const run=probe=>cmd('RunExperiment',{path:'people.json',hypothesis:'名单核对',
        design:'check("x","X",true);check("z","Z",false);',probe});
    scripted(provider,[cmd('ReadCode',{path:'people.json'}),run('return subject.missing(input);'),
        run('return subject.some(x=>x.id===input);'),'已复核名单 [E3]',verdict]);
    await control(a,intent);
    await wait(()=>current().state==='delivered','data experiment');
    const runs=current().last.experiments;
    assert.deepEqual(runs.map(x=>x.stage),['measure','observed']);
    assert(!runs[0].cases);
    assert.deepEqual(runs[1].cases.map(x=>x.actual),[true,false]);
});

test('I16: changing expectations for the same input cannot erase a counterexample',()=>{
    const lab=require(BOX+'/modules/commitments/workspaceExperiments');
    const samples=rows=>rows.map((cases,i)=>({id:'E'+(i+1),measurement:{key:String(i),version:'v',file:'file',experiment:{stage:'observed',cases}}}));
    const original={input:1,expected:true,actual:false,matched:false},changed={...original,expected:false,matched:true};
    const t={snapshot:'v',measurements:['0','1']};
    assert(lab.feedback(t,samples([[original],[changed,{...changed,input:2}]])));
    assert(lab.feedback(t,samples([[original],[original]])));
    assert(!lab.feedback(t,samples([[original],[original,{...changed,input:2}]])));
    assert.throws(()=>lab.feedback({...t,snapshot:'new'},samples([[original],[changed]])),{code:'R3_ACCEPTANCE_MISMATCH'});
});

test('I16: an ongoing check offers a signature, and an empty test inventory is known before execution',async t=>{
    const {a,provider,send,cmd,f,state,root}=await labFixture(t);
    await fs.writeFile(root+'/events.json','[]');
    await send(a,'请持续核对报名名单，自己进行通用实验。');
    assert.equal((await state(a)).mode,'offer');
    assert(!JSON.stringify(provider.calls.at(-1)).includes('RunExperiment'));
    scripted(provider,[cmd('RunTests'),'没有现成测试。']);
    await send(a,'这份目录有没有自带的测试？');
    const row=f.core.store.db.prepare("SELECT status,result_json FROM work_invocations WHERE plugin_name='ProjectForge' ORDER BY rowid DESC LIMIT 1").get();
    assert.equal(row.status,'returned');
    const returned=JSON.parse(row.result_json);
    assert.equal(returned.status,'success');
    assert.deepEqual(returned.receipt,{
        command:'RunTests',statusScope:'tool_call',executionStatus:'not_executed',
        verificationStatus:'not_executed',deliveryStatus:'not_applicable',
        summary:'工具调用已返回，但没有执行测试，不能认定测试通过。'
    });
    const {tests}=JSON.parse(returned.result);
    assert.equal(tests.reason,'NO_NODE_TEST_FILES');
    assert.equal(tests.verified,false);
    assert.equal(tests.available,false);
    assert.equal(tests.executed,false);
    const seen=JSON.stringify(provider.calls.at(-1).messages);
    assert(seen.includes('verificationStatus')&&seen.includes('not_executed'));
    assert(seen.includes('不能认定测试通过'));
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM works WHERE status='review_required'").get().n,0);
});

test('RunTests: failed assertion remains a returned call but the model receives failed verification',async t=>{
    const {a,provider,send,f}=await setup(t);
    const {root,cmd}=await forgeSpace(t,f);
    await fs.writeFile(root+'/fail.test.cjs',"require('node:test')('fail',()=>require('node:assert/strict').equal(1,2));\n");
    scripted(provider,[cmd('RunTests'),'测试未通过。']);
    await send(a,'运行隔离工程测试，按实际回执告知结果。');
    const row=f.core.store.db.prepare("SELECT status,result_json FROM work_invocations WHERE plugin_name='ProjectForge' ORDER BY rowid DESC LIMIT 1").get();
    assert.equal(row.status,'returned');
    const returned=JSON.parse(row.result_json);
    assert.equal(returned.status,'success');
    assert.equal(returned.receipt.statusScope,'tool_call');
    assert.equal(returned.receipt.executionStatus,'completed');
    assert.equal(returned.receipt.verificationStatus,'failed');
    assert.equal(returned.receipt.deliveryStatus,'not_applicable');
    const {tests}=JSON.parse(returned.result);
    assert.equal(tests.executed,true);
    assert.equal(tests.verified,false);
    assert.equal(tests.exit,1);
    const seen=JSON.stringify(provider.calls.at(-1).messages);
    assert(seen.includes('verificationStatus')&&seen.includes('failed'));
    assert(seen.includes('不能认定测试通过'));
});

async function buildFixture(t,create=false){
    const api=await setup(t,true,'review-model');
    const {f,a,send,state}=api;
    const {root,cmd,service}=await forgeSpace(t,f);
    const code='module.exports=x=>x>10?0:5;\n';
    if(!create)await fs.writeFile(root+'/fee.cjs',code);
    await fs.writeFile(root+'/task.md','订单满十元免运费，否则收五元。');
    await fs.writeFile(root+'/fee.test.cjs',`const test=require('node:test'),assert=require('node:assert/strict');
const fee=require('./fee.cjs');
test('free',()=>assert.equal(fee(10),0));
test('below',()=>assert.equal(fee(9),5));
test('small',()=>assert.equal(fee(8),5));`);
    const id=randomUUID(),messageId=await send(a,'请持续维护这个工程，核实之后实施。');
    const native={access:'edit',watch:true,build:(await state(a)).build,until:Date.now()+120000};
    assert.match(native.build,/^[a-f0-9]{64}$/);
    const intent={kind:'accept',operationId:id,messageId,expected:0,native};
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const read=cmd('ReadCode',{path:'fee.cjs'});
    const submit=(content,extra={})=>cmd('Develop',{operation:create?'create':'repair',path:'fee.cjs',
        ...(!create&&{target:'x>10'}),content,hypothesis:'满十元免运费',
        design:'check("a",9,5);check("b",10,0);',probe:'return subject(input);',...extra});
    return {...api,root,cmd,service,id,code,intent,current,read,submit};
}

test('I17: failed candidates stay private, frozen counterexamples survive and the verified repair lands once',async t=>{
    const {a,root,control,provider,current,intent,read,submit}=await buildFixture(t);
    // Legitimate project teardown may log after the runner's footer. The
    // existing Develop regression gate must accept that ordinary report.
    await fs.appendFile(root+'/fee.test.cjs',"\nprocess.once('exit',()=>console.log('cleanup complete'));\n");
    scripted(provider,[read,submit('x>11'),submit('x>=10',{design:'check("wrong",8,0);check("bad",10,5);'}),
        read,'核实后修复 [E1][E2][E3][E4]',decision('pass','已对照两次实验与落盘','none',['E1','E2','E3','E4'])]);
    await control(a,intent);
    await until(()=>['unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(0,500));
    const p=current();assert.equal(p.state,'delivered',JSON.stringify(p).slice(0,500));
    const [first,last]=p.last.builds;
    assert.equal(first.applied,false);
    assert.equal(first.testsAfter.verified,false);
    assert.equal(last.original,first.original);
    assert.equal(last.testsBefore.verified,false);
    assert.equal(last.testsAfter.verified,true);
    assert.equal(last.testsAfter.independentVerified,false);
    assert.equal(last.testsAfter.verificationScope,'runner_report_only');
    assert.match(last.testsAfter.output,/ℹ duration_ms [^\n]+\ncleanup complete\s*$/);
    assert(last.applied&&last.verified&&last.batch);
    assert(last.after.cases.every(row=>row.matched));
    assert.equal(last.before.cases[1].matched,false);
    assert.equal(await fs.readFile(root+'/fee.cjs','utf8'),'module.exports=x=>x>=10?0:5;\n');
});

test('I17: only an explicit measurement wrapper can be removed, retaining frozen cases and both receipts',async t=>{
    const {a,root,control,provider,current,intent,read,submit,code}=await buildFixture(t);
    await fs.writeFile(root+'/fee.cjs',code+'module.exports.quote=module.exports;\n');
    const wrapped='return {order:input, cost:subject.quote(input)};';
    const repair=submit('x>=10',{probe:wrapped});
    const corrected=submit('x>=10',{probe:'return subject.quote(input);',
        design:'check("changed",7,7);check("wrong",10,5);'});
    scripted(provider,[read,repair,corrected,read,'先纠正测量返回形状，再验证修复 [E1][E2][E3][E4]',
        decision('pass','复核原测量与两次回执','none',['E1','E2','E3','E4'])]);
    await control(a,intent);
    await until(()=>['unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(0,500));
    const p=current();assert.equal(p.state,'delivered',JSON.stringify(p).slice(0,500));
    const [first,last]=p.last.builds;
    assert.equal(first.applied,false);
    assert.match(first.reason,/仅更正 probe/);
    assert(first.before.cases.every(c=>!c.matched));
    assert(first.after.cases.every(c=>!c.matched));
    assert.equal(last.original,first.original);
    assert.deepEqual(last.before.cases.map(c=>[c.input,c.expected,c.actual,c.matched]),
        [[9,5,5,true],[10,0,5,false]]);
    assert(last.after.cases.every(c=>c.matched));
    assert(last.applied && last.verified && last.batch && last.testsAfter.verified);
});

test('I17: mismatched values, module-returned objects and partial matches cannot relax a frozen probe',()=>{
    const {wrappedProbe}=require(BOX+'/Plugin/ProjectForge/develop.cjs');
    const row={input:2,expected:4,actual:{source:2,result:5},matched:false};
    const original={probe:'return {source:input, result:subject(input)};',rows:[row,row],
        before:{stage:'observed',cases:[row,row]}};
    assert.equal(wrappedProbe(original).call,'subject(input)');
    assert(!wrappedProbe({...original,probe:'return subject(input);'}));
    assert(!wrappedProbe({...original,probe:'return {source:input, result:5};'}));
    for(const other of [{...row,actual:7},{...row,expected:{result:5}}, {...row,matched:true}])
        assert(!wrappedProbe({...original,after:{stage:'observed',cases:[row,other]}}));
});

test('I17: a new module is created only after passing the original tests and its generated cases',async t=>{
    const {a,cmd,root,control,provider,current,intent,read,submit}=await buildFixture(t,true);
    scripted(provider,[cmd('ReadCode',{path:'task.md'}),submit('module.exports=x=>x>=10?0:5;'),read,
        '已创建并验证 [E1][E2][E3]',decision('pass','符合要求','none',['E1','E2','E3'])]);
    await control(a,intent);
    await until(()=>['unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(0,500));
    const p=current();assert.equal(p.state,'delivered',JSON.stringify(p).slice(0,500));
    assert.equal(p.last.builds[0].original,null);
    assert(p.last.builds[0].applied&&p.last.builds[0].testsAfter.verified);
    assert.match(await fs.readFile(root+'/fee.cjs','utf8'),/x>=10/);
});

test('I17: original project suite vetoes a bad repair even if all proposed tests pass',async t=>{
    const {a,root,control,provider,current,intent,read,submit,code}=await buildFixture(t);
    let release;
    const replies=[read,submit('x===10 || x===8 || x>10')];
    provider.setReply((body,res)=>{
        const send=content=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
        if(replies.length)return send(replies.shift());
        release=()=>send('未写入');
    });
    await control(a,intent);
    await until(()=>release,()=>JSON.stringify(current()).slice(0,450));
    assert.equal(await fs.readFile(root+'/fee.cjs','utf8'),code);
    const evidence=JSON.stringify(provider.calls.at(-1));
    assert.match(evidence,/候选未通过/);
    await control(a,{kind:'revoke',operationId:randomUUID(),id:intent.operationId,expected:1});
    release();
    assert.equal(await fs.readFile(root+'/fee.cjs','utf8'),code);
    assert(!current().last);
});

test('I17: no old authority, no raw edit shortcut and no writes to tests or configuration',async t=>{
    const {a,service,provider,control,intent,read,current,id}=await buildFixture(t);
    const {build,...legacy}=intent.native;
    assert(!service.describeScope(legacy).some(c=>c.command==='Develop'));
    assert(!service.describeScope(intent.native).some(c=>c.command==='EditCode'));
    await assert.rejects(control(a,{...intent,native:{...intent.native,access:'read'}}));
    await assert.rejects(control(a,{...intent,native:{...intent.native,build:'0'.repeat(64)}}),{code:'R3_REFERENCE_CHANGED'});
    const {eligible}=require(BOX+'/Plugin/ProjectForge/develop.cjs');
    for(const name of ['a.test.cjs','a.spec.js','tests/a.js','../x.js','.env','a.json','config.cjs','d/node_modules/x.js','/etc/x.js'])
        assert(!eligible(name),name);
    scripted(provider,[read,'检查 [E1]',decision('pass','核对','none',['E1'])]);
    await control(a,{...intent,native:legacy});
    await wait(()=>current().state==='delivered','legacy');
    await assert.rejects(control(a,intent),{code:'COMMITMENT_COMMAND_CONFLICT'});
    await assert.rejects(control(a,{kind:'renew',id,grant:id,expected:1,operationId:randomUUID(),from:legacy.until,
        native:{...intent.native,until:legacy.until+50000}}),{code:'R3_RENEWAL_CONFLICT'});
});

test('I17: a source-only verdict cannot certify a write, even if it was applied',async t=>{
    const {a,state,provider,control,current,intent,read,submit}=await buildFixture(t);
    scripted(provider,[read,submit('x>=10'),read,'结果 [E3]',decision('pass','已读','none',['E1','E3']),decision('pass','仍不完整','none',['E1','E3'])]);
    await control(a,intent);
    await until(()=>current().state==='invalidReview',()=>JSON.stringify(current()).slice(0,450));
    assert.equal(current().hold.code,'R3_BASIS_INCOMPLETE');
    assert((await state(a)).items[0].progress.written);
    assert(!current().last);
});

for(const held of [false,true])test('I17: incomplete coverage rechecks only the original review, held='+held,async t=>{
    const {f,a,provider,control,current,intent,read,submit,id,root}=await buildFixture(t);
    const engine=f.core.commitments.progress;
    const old=held&&t.mock.method(engine.acceptance,'recheckBuild',()=>false);
    scripted(provider,[read,submit('x>=10'),read,'结果 [E1][E2][E3]',decision('pass','遗漏一项','none',['E1','E3']),
        decision('pass','已核对全部证据','none',['E1','E2','E3'])]);
    await control(a,intent);
    if(held){
        await until(()=>current().state==='invalidReview',()=>JSON.stringify(current()).slice(0,400));
        old.mock.restore();
        engine.hint(id);
    }
    await until(()=>current().state==='delivered',()=>JSON.stringify(current()).slice(0,520));
    assert.deepEqual(current().last.checks.map(c=>c.decision),['incomplete','pass']);
    assert.deepEqual(JSON.parse(provider.calls.at(-1).messages[1].content).requiredBasis,['E1','E2','E3']);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,3);
    assert.equal(current().last.builds.length,1);
    assert.equal(await fs.readFile(root+'/fee.cjs','utf8'),'module.exports=x=>x>=10?0:5;\n');
});

test('I17: scoped development never grants generic writes to another registered service',async t=>{
    const {a,provider,control,current,intent,root,f}=await buildFixture(t);
    const manager=f.core.runner.chat.config.pluginManager,name='UnrelatedWriter';
    let effects=0;
    manager.plugins.set(name,{name,pluginType:'hybridservice',communication:{protocol:'direct'}});
    manager.serviceModules.set(name,{module:{
        assertCoreAuthority(){return {access:'edit',space:root};},
        processToolCall(){effects++;return {status:'success',result:'edited'};}
    }});
    t.after(()=>{manager.plugins.delete(name);manager.serviceModules.delete(name);});
    scripted(provider,[requestTool('Change').replace('R3Source',name),'不能操作。']);
    await control(a,intent);
    await until(()=>['unknown','invalidReview','blocked','needsEvidence','stalled'].includes(current().state),
        ()=>JSON.stringify(current()).slice(0,400));
    assert.equal(effects,0);
    assert(!current().last);
});

async function groupFixture(t,recovery=false){
    const api=await setup(t,true,'review-model',recovery);
    const {a,f,send,state}=api;
    const {root,cmd,service}=await forgeSpace(t,f);
    const raw='module.exports=(a,b)=>b-a;';
    for(const file of ['checkin.cjs','export.cjs'])await fs.writeFile(root+'/'+file,raw);
    await fs.writeFile(root+'/index.cjs',"module.exports=[require('./checkin.cjs'),require('./export.cjs')];");
    await fs.writeFile(root+'/duration.test.cjs',`const test=require('node:test'),assert=require('node:assert/strict');
const entry=require('./index.cjs');
test('same day',()=>assert.deepEqual(entry.map(f=>f(11,17)),[6,6]));
test('equal',()=>assert.deepEqual(entry.map(f=>f(3,3)),[0,0]));`);
    const messageId=await send(a,'让签到和导出共享同一跨午夜计时规则，单位是分钟。');
    const native={access:'edit',watch:false,group:true,build:(await state(a)).build,until:Date.now()+120000};
    const id=randomUUID(),intent={kind:'accept',operationId:id,messageId,expected:0,native};
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const read=path=>cmd('ReadCode',{path});
    const changes=[{path:'duration.cjs',operation:'create',content:'module.exports=(a,b)=>(b-a+1440)%1440;'},
        ...['checkin.cjs','export.cjs'].map(path=>({path,operation:'repair',target:'(a,b)=>b-a',content:"require('./duration.cjs')"}))];
    const submit=(items,extra={})=>cmd('Develop',{operation:'group',path:'index.cjs',changes:JSON.stringify(items),
        hypothesis:'两个调用方都要复用跨午夜分钟差',design:'check("午夜",[1439,1],[2,2]);check("同日",[1,8],[7,7]);',
        probe:'return subject.map(entry=>entry(...input));',...extra});
    const receipts=()=>f.core.store.db.prepare("SELECT result_json FROM work_invocations WHERE plugin_name='ProjectForge' AND status='returned' ORDER BY rowid").all()
        .map(r=>JSON.parse(JSON.parse(r.result_json).result)).filter(r=>r.development).map(r=>r.development);
    return {...api,root,read,service,intent,current,changes,raw,submit,receipts};
}

test('I18: isolated grouped candidates retain both failed callers and hold without native group support',async t=>{
    const {a,control,root,provider,intent,read,changes,raw,current,submit,receipts}=await groupFixture(t);
    const forge=require(CHAT+'/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
    if(forge.supportsApplyGroup)t.mock.method(forge,'supportsApplyGroup',async()=>false);
    const [shared,checkin,report]=changes;
    scripted(provider,[[read('index.cjs'),read('checkin.cjs'),read('export.cjs')].join('\n'),
        submit([shared,checkin]),submit([shared,report]),submit(changes,{
            design:'check("偷换",0,0);check("换",1,1);',append:'check("整点",[1430,0],[10,10]);check("相同",[9,9],[0,0]);'}),
        '候选验证完成，尚未写入。[E1][E2][E3][E4][E5][E6]']);
    await control(a,intent);
    await until(()=>['needsEvidence','unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(0,500));
    const p=current();
    assert.equal(p.state,'needsEvidence',JSON.stringify(p).slice(0,1100));
    assert.equal(p.hold.code,'R3_GROUP_PREPARED');
    assert(!p.last);
    const [first,second,last]=receipts();
    assert.deepEqual(first.after.cases[0].actual,[2,-1438]);
    assert.deepEqual(second.after.cases[0].actual,[-1438,2]);
    assert(!first.applied&&!second.applied);
    assert.deepEqual(last.rows.slice(0,2),first.rows);
    assert.equal(last.rows.length,4);
    assert(last.testsBefore.verified&&last.testsAfter.verified&&last.after.cases.every(c=>c.matched));
    assert(last.prepared&&!last.applied&&!last.verified);
    assert.equal(p.hold.prepared.version,last.candidateVersion);
    assert.equal(last.changes[0].expectedHash,null);
    assert(last.changes.every(c=>c.candidateHash.length===64));
    // Reconstruct only from the held difference, with inputs not supplied
    // to the candidate generator. Real isolated Node and the public entry.
    const {snapshot}=require(BOX+'/modules/commitments/nativeWork');
    const {withSnapshot}=require(BOX+'/Plugin/ProjectForge/tests.cjs');
    const {runExperiment}=require(BOX+'/Plugin/ProjectForge/experiment.cjs');
    await withSnapshot(root,snapshot(root),async dir=>{
        for(const item of last.changes){
            const file=dir+'/'+item.path;
            const value=item.expectedHash?(await fs.readFile(file,'utf8')).replace(item.target,()=>item.content):item.content;
            await fs.writeFile(file,value);
            assert.equal(createHash('sha256').update(value).digest('hex'),item.candidateHash);
        }
        const held=snapshot(dir);
        assert.equal(held.version,last.candidateVersion);
        const {experiment}=await runExperiment(dir,held,'index.cjs',{hypothesis:'交叉检验',
            design:'check("次日",[21,20],[1439,1439]);check("日内",[0,1439],[1439,1439]);',
            probe:'return subject.map(fn=>fn(input[0],input[1]));'},new AbortController().signal,()=>{});
        assert(experiment.cases.every(c=>c.matched));
    });
    await assert.rejects(fs.stat(root+'/duration.cjs'),{code:'ENOENT'});
    for(const file of ['checkin.cjs','export.cjs'])assert.equal(await fs.readFile(root+'/'+file,'utf8'),raw);
});

test('I18: strict group manifest requires a current read, distinct files and source-only changes',()=>{
    const {groupPlan}=require(BOX+'/Plugin/ProjectForge/develop.cjs');
    const old={name:'main.cjs',sha256:'3'.repeat(64)};
    const repair={path:'main.cjs',operation:'repair',target:'before',content:'after'};
    const add={path:'new.cjs',operation:'create',content:'module.exports=5;'};
    const plan=(items,read=true)=>groupPlan({changes:JSON.stringify(items)},{files:[old]},()=>read);
    assert(plan([repair,add],false).requiresRead);
    for(const item of [repair,{...add,path:'main.cjs'},{...add,overwrite:true},{...add,operation:'delete'},
        ...['tests/t.js','a.test.cjs','eslint.config.js','../e.cjs','newdir/a.js','.env.js'].map(path=>({...add,path}))]){
        assert(plan([repair,item]).reason,JSON.stringify(item));
    }
    assert.equal(plan([repair,add]).changes[0].expectedHash,old.sha256);
});

test('I18: old single-file grant cannot become a group by replay or renewal',async t=>{
    const {a,control,provider,current,intent,read,submit}=await buildFixture(t);
    scripted(provider,[read,submit('x>=10'),read,'修正 [E1][E2][E3]',decision('pass','符合要求','none',['E1','E2','E3'])]);
    await control(a,intent);
    const expanded={...intent.native,group:true};
    await assert.rejects(control(a,{...intent,native:expanded}),{code:'COMMITMENT_COMMAND_CONFLICT'});
    await until(()=>current().state==='delivered',()=>current().state);
    await assert.rejects(control(a,{kind:'renew',id:intent.operationId,grant:intent.operationId,expected:1,
        operationId:randomUUID(),from:expanded.until,native:{...expanded,until:expanded.until+50000}}),
        {code:'R3_RENEWAL_CONFLICT'});
    const develop=require(BOX+'/Plugin/ProjectForge/develop.cjs');
    const r=await develop({args:{operation:'group',path:'main.cjs'},grant:{},state:{}});
    assert.match(r.reason,/签署范围/);
});

test('I18: identical nested directory substitution and links fence group validation',async t=>{
    const {snapshot}=require(BOX+'/modules/commitments/nativeWork');
    const develop=require(BOX+'/Plugin/ProjectForge/develop.cjs');
    const base=await fs.mkdtemp('/tmp/r3-i18-');
    t.after(()=>fs.rm(base,{recursive:true,force:true}));
    const root=base+'/project',dir=root+'/src';
    await fs.mkdir(root,{mode:0o700});await fs.mkdir(dir);
    await fs.writeFile(dir+'/f.js','module.exports=x=>x;');
    await fs.link(dir+'/f.js',base+'/other');
    assert.throws(()=>snapshot(root),{code:'R3_UNSAFE_ENTRY'});
    await fs.unlink(base+'/other');
    await fs.symlink('f.js',dir+'/other.js');
    assert.throws(()=>snapshot(root),{code:'R3_UNSAFE_ENTRY'});
    await fs.unlink(dir+'/other.js');
    const state=snapshot(root);
    await fs.rename(dir,base+'/saved');
    await fs.cp(base+'/saved',dir,{recursive:true});
    assert.equal(state.version,snapshot(root).version);
    assert.notEqual(state.directories,snapshot(root).directories);
    const args={path:'src/f.js',operation:'group',hypothesis:'基准',probe:'return subject(input);',
        design:'check("a",0,0);check("b",1,1);',changes:JSON.stringify([
            {path:'src/x.js',operation:'create',content:'module.exports=1;'},
            {path:'src/y.js',operation:'create',content:'module.exports=2;'}])};
    let released=false;
    await assert.rejects(develop({root,state,args,src:state.files[0],signal:new AbortController().signal,
        grant:{group:true,beginBuild:()=>({}),endBuild:()=>{released=true;}},check:()=>{}}),{code:'SOURCE_CHANGED'});
    assert(released);
    assert.deepEqual(await fs.readdir(dir),['f.js']);
});

test('I18: known committed group survives lost reply; every target read back before independent review',async t=>{
    const {a,control,root,provider,intent,read,changes,current,submit,receipts}=await groupFixture(t);
    const forge=require(CHAT+'/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
    const call=forge.processToolCall;
    let writes=0;
    t.mock.method(forge,'processToolCall',async(args,context)=>{
        const result=await call(args,context);
        if(args.command==='ApplyGroup'){writes++;throw Error('lost-ack');}
        return result;
    });
    const refs=Array.from({length:7},(_,i)=>'E'+(i+1));
    scripted(provider,[[read('index.cjs'),read('checkin.cjs'),read('export.cjs')].join('\n'),
        submit(changes),changes.map(c=>read(c.path)).join('\n'),'改好且读回 '+refs.map(id=>'['+id+']').join(''),
        decision('pass','修改前后均已核对','none',refs)]);
    await control(a,intent);
    await until(()=>['needsEvidence','unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(-600));
    const p=current();
    assert.equal(p.state,'delivered',JSON.stringify(p).slice(-750));
    assert.equal(writes,1);
    const [r]=receipts();
    assert(r.applied&&r.verified&&r.batch&&r.operationId);
    assert.equal(p.last.builds[0].changes.length,3);
    const status=await forge.operationStatus(r.operationId);
    assert.equal(status.state,'committed');
    assert.equal(status.result.batchId,r.batch);
    assert.equal(status.result.files.length,3);
    for(const c of r.changes)assert.equal(createHash('sha256').update(await fs.readFile(root+'/'+c.path)).digest('hex'),c.candidateHash);
});

test('I18: readback and independent review cannot omit another target with identical bytes',()=>{
    const {feedback,covered,required}=require(BOX+'/modules/commitments/development');
    const changes=['a.cjs','b.cjs'].map(path=>({path,candidateHash:'new',expectedHash:'old'}));
    const d={operation:'group',file:'a.cjs',original:'old',applied:true,candidate:'all',candidateVersion:'all',verified:true,changes};
    const t={builds:['r'],applied:'all',snapshot:'all'};
    const src=(n,name,sha256)=>({id:'E'+n,file:{name,sha256}});
    const sources=[src(1,'a.cjs','old'),src(2,'b.cjs','old'),{id:'E3',development:d,buildKey:'r'},src(4,'a.cjs','new')];
    assert.match(feedback(t,sources),/b.cjs/);
    sources.push(src(5,'b.cjs','new'));
    const refs=required(t,sources,{mentions:[]});
    assert.equal(refs.length,5);
    for(const id of refs)assert.equal(covered(t,sources,refs.filter(x=>x!==id)),false);
    assert.equal(covered(t,sources,refs),true);
});

test('I18: unknown group receipt halts without replay or independent pass even when bytes match',async t=>{
    const {a,control,root,provider,intent,read,changes,current,submit}=await groupFixture(t);
    const forge=require(CHAT+'/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
    const call=forge.processToolCall;
    let writes=0;
    t.mock.method(forge,'processToolCall',async(args,context)=>{
        if(args.command==='ApplyGroup')writes++;
        return call(args,context);
    });
    t.mock.method(forge,'operationStatus',async()=>({state:'unknown'}));
    scripted(provider,[[read('index.cjs'),read('checkin.cjs'),read('export.cjs')].join('\n'),submit(changes),
        submit(changes),'声称交付']);
    await control(a,intent);
    await until(()=>['needsEvidence','unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(-600));
    const p=current();
    assert.equal(p.state,'unknown');
    assert(!p.last&&!p.pending.applied);
    assert.equal(writes,1);
    assert.match(p.pending.groupOperation.id,/^[a-f0-9]{64}$/);
    assert.equal((await fs.readFile(root+'/duration.cjs','utf8')),changes[0].content);
});

for(const drift of [false,true])test('I18: prepared group interrupted after one file, unrelated source changed='+drift,async t=>{
    const {DatabaseSync}=require('node:sqlite');
    const {a,f,control,root,provider,intent,read,changes,current,submit,receipts,raw}=await groupFixture(t);
    const forge=require(CHAT+'/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
    const call=forge.processToolCall;
    let writes=0,interrupted=false;
    t.mock.method(forge,'processToolCall',async(args,context)=>{
        if(args.command!=='ApplyGroup')return call(args,context);
        writes++;
        const journal=new DatabaseSync(f.directory+'/projectforge.sqlite');
        try{
            journal.exec("CREATE TRIGGER i18_interrupt BEFORE UPDATE ON file_commit_changes BEGIN SELECT RAISE(ABORT, 'i18 interrupted'); END;");
            return await call(args,context);
        }catch(e){
            assert.match(e.message,/i18 interrupted/);
            assert.equal(await fs.readFile(root+'/duration.cjs','utf8'),changes[0].content);
            assert.equal(await fs.readFile(root+'/export.cjs','utf8'),raw);
            if(drift)await fs.appendFile(root+'/index.cjs','\n// third-party change');
            interrupted=true;
            throw e;
        }finally{
            journal.exec('DROP TRIGGER IF EXISTS i18_interrupt');
            journal.close();
        }
    });
    const refs=Array.from({length:7},(_,i)=>'E'+(i+1));
    scripted(provider,[[read('index.cjs'),read('checkin.cjs'),read('export.cjs')].join('\n'),
        submit(changes),changes.map(c=>read(c.path)).join('\n'),'核实 '+refs.map(id=>'['+id+']').join(''),
        decision('pass','重新核对后已恢复','none',refs)]);
    await control(a,intent);
    await until(()=>['needsEvidence','unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(-600));
    const p=current();
    assert(interrupted);
    assert.equal(writes,1);
    if(drift){
        assert.equal(p.state,'unknown');
        assert(!p.last);
        assert.equal((await forge.operationStatus(p.pending.groupOperation.id)).state,'prepared');
        assert.match(await fs.readFile(root+'/index.cjs','utf8'),/third-party/);
        for(const name of ['checkin.cjs','export.cjs'])assert.equal(await fs.readFile(root+'/'+name,'utf8'),raw);
    }else{
        assert.equal(p.state,'delivered');
        assert.equal(receipts().length,1);
        assert.equal((await forge.operationStatus(receipts()[0].operationId)).state,'committed');
    }
});

test('I18: native syntax rejection in an unexercised file is not an unknown write or a pass',async t=>{
    const {a,control,root,provider,intent,read,changes,current,submit,receipts}=await groupFixture(t);
    const bad=[...changes,{path:'unused.cjs',operation:'create',content:'const = ;'}];
    const refs=Array.from({length:8},(_,i)=>'E'+(i+1));
    scripted(provider,[[read('index.cjs'),read('checkin.cjs'),read('export.cjs')].join('\n'),
        submit(bad),submit(changes),changes.map(c=>read(c.path)).join('\n'),'已核对 '+refs.map(id=>'['+id+']').join(''),
        decision('pass','拒绝后修正并重新核实','none',refs)]);
    await control(a,intent);
    await until(()=>['needsEvidence','unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(-600));
    const p=current();
    assert.equal(p.state,'delivered',JSON.stringify(p).slice(-750));
    const [first,second]=receipts();
    assert.equal(first.rejected,'syntaxRejected');
    assert(!first.verified&&!first.applied);
    assert(second.verified&&second.applied);
    assert.notEqual(first.operationId,second.operationId);
    await assert.rejects(fs.stat(root+'/unused.cjs'),{code:'ENOENT'});
});

test('I18/I19: a second signed editor waits for native group completion and reads the new original',async t=>{
    const {f,a,b,send,control,provider,root,intent,read,changes,current,submit,receipts}=await groupFixture(t);
    const id=randomUUID(), messageId=await send(b,'给新签到入口追加人工核对标识。');
    const other=()=>f.core.commitments.store.get('nobao',id).progress;
    const rows=()=>f.core.store.db.prepare('SELECT status FROM works WHERE principal=?').all('r3:'+id);
    const refs=Array.from({length:7},(_,i)=>'E'+(i+1));
    const result='module.exports=require(\'./duration.cjs\');';
    const marker='/* second signed edit */';
    const edit=requestTool('EditCode',{path:'checkin.cjs',target:result,content:result+' '+marker}).replace('R3Source','ProjectForge');
    const first=[ [read('index.cjs'),read('checkin.cjs'),read('export.cjs')].join('\n'),submit(changes),
        changes.map(c=>read(c.path)).join('\n'),'逐项读回 '+refs.map(r=>'['+r+']').join('') ];
    const next=[read('checkin.cjs'),edit,read('checkin.cjs'),'第二版本确认 [E1][E2][E3]'];
    let aTurns=0,bTurns=0,aDone=false,allowReadback,seen;
    const respond=(res,content)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
    provider.setReply((body,res)=>{
        if(body.model==='review-model'){
            const basis=aDone?['E1','E2','E3']:refs;
            aDone=true;
            return respond(res,decision('pass','逐项核对实际原件','none',basis));
        }
        if(body.model==='second'){
            if(bTurns===1)seen=JSON.stringify(body.messages);
            return respond(res,next[bTurns++]);
        }
        const i=aTurns++;
        if(i===2){allowReadback=()=>respond(res,first[i]);return;}
        return respond(res,first[i]);
    });
    t.after(()=>allowReadback?.());
    await control(a,intent);
    await until(()=>!!allowReadback,()=>JSON.stringify(current()).slice(-1000));
    assert.equal(await fs.readFile(root+'/checkin.cjs','utf8'),result);
    assert.equal(receipts().length,1);
    assert.equal(receipts()[0].applied,true);
    await control(b,{kind:'accept',messageId,expected:0,operationId:id,
        native:{access:'edit',watch:false,until:Date.now()+90000}});
    await until(()=>other().state==='busy'||bTurns,()=>JSON.stringify(other()));
    assert.equal(other().state,'busy');
    assert.equal(rows().length,0);
    assert.equal(bTurns,0);
    allowReadback(); allowReadback=null;
    await until(()=>current().state==='delivered',()=>JSON.stringify(current()).slice(-1000));
    f.core.commitments.progress.hint(id);
    await until(()=>other().state==='delivered',()=>JSON.stringify(other()).slice(-1000));
    assert.equal(aTurns,4);
    assert.equal(bTurns,4);
    assert.equal(rows().length,2); // Production and its existing independent review.
    assert.match(seen,/duration\.cjs/);
    assert.equal(await fs.readFile(root+'/checkin.cjs','utf8'),result+' '+marker);
    assert.equal(await fs.readFile(root+'/export.cjs','utf8'),result);
    assert.equal(receipts().length,1);
});

test('I18 boundary: archive the visible answer after batch five and publish only after independent review',async t=>{
    const {f,a,b,mobile,call,control,provider,intent,read,changes,current,submit,receipts}=await groupFixture(t);
    // Production parses an unset limit as NaN; the handler uses its default 5.
    f.core.runner.chat.config.maxVCPLoopNonStream=NaN;
    const forge=require(CHAT+'/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
    const raw=forge.processToolCall;
    let writes=0;
    t.mock.method(forge,'processToolCall',async(args,context)=>{
        if(args.command==='ApplyGroup')writes++;
        return raw(args,context);
    });
    const run=requestTool('RunTests').replace('R3Source','ProjectForge');
    const refs=Array.from({length:9},(_,i)=>'E'+(i+1));
    const final='组内三份源码已核对。'+refs.map(id=>'['+id+']').join('');
    const ordinary=provider.calls.length;
    const steps=[
        [read('index.cjs'),read('checkin.cjs'),read('export.cjs')].join('\n'),
        run,
        submit(changes,{probe:'return unboundInput;'}),
        submit(changes),
        changes.map(x=>read(x.path)).join('\n'),
        final,
        decision('pass','逐项读回并核定实验与副本一致。','none',refs)
    ];
    provider.setReply((body,res)=>{
        const next=steps.shift();
        assert(next,'no extra model request');
        if(!steps.length){
            assert.equal(body.model,'review-model');
            assert(JSON.stringify(body.messages).includes(final));
        }
        // Match compatible content blocks seen at the production response seam.
        const content=next===final?[{type:'text',text:next}]:next;
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
    });
    const {receipt}=await control(a,intent);
    assert.equal(receipt.state,'accepted');
    await until(()=>['needsEvidence','unknown','invalidReview','delivered','stalled','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(-650));
    assert.equal(current().state,'delivered');
    assert.equal(provider.calls.length,ordinary+7);
    assert.equal(writes,1);
    const [first,last]=receipts();
    assert.equal(first.applied,false);
    assert.equal(first.after.stage,'measure');
    assert.deepEqual(first.rows,last.rows);
    assert.equal(last.applied,true);
    assert.equal((await forge.operationStatus(last.operationId)).state,'committed');
    const works=f.core.store.db.prepare("SELECT status,error_code FROM works WHERE principal LIKE 'r3:%' AND principal NOT GLOB 'r3:assent:*' ORDER BY rowid").all();
    assert.deepEqual(works.map(x=>[x.status,x.error_code]),[['completed',null],['completed',null]]);
    const desktopMessages=(await call(a,'messages')).messages;
    const mobileMessages=(await mobile.call(a.route+'/messages')).messages;
    for(const messages of [desktopMessages,mobileMessages]){
        assert.equal(messages.filter(x=>x.content===final).length,1);
        assert.equal(messages.at(-1).id,current().last.reply);
    }
    assert.equal((await mobile.call(b.route+'/works')).responsibilities.items[0].progress.state,'delivered');
});

const atBoundary=(content,native={})=>({choices:[{finish_reason:'stop',message:{role:'assistant',content},...native}]});
for(const [name,reply] of [
    ['text tool',path=>atBoundary(requestTool('ReadCode',{path}).replace('R3Source','ProjectForge'))],
    ['native tool',()=>({choices:[{finish_reason:'stop',message:{content:'还要查询',tool_calls:[
        {id:'c1',type:'function',function:{name:'ProjectForge',arguments:'{"command":"ListFiles"}'}}]}}]})],
    ['malformed native envelope',()=>({choices:[{finish_reason:'stop',message:{content:'不能归档',tool_calls:'invalid'}}]})],
    ['unfinished textual wrapper',()=>atBoundary('尚未收尾 <<<[TOOL_REQUEST]')],
    ['bare textual wrapper',()=>atBoundary('尚未收尾 [TOOL_REQUEST]')],
    ['legacy tool text fragment',()=>atBoundary('seed:tool_call<function name="ProjectForge"')],
    ['masked native truncation',()=>atBoundary('未完成的结果',{native_finish_reason:'length'})],
    ['non-stop',()=>atBoundary('未完成的结果',{finish_reason:'length'})],
    ['nontext body',()=>atBoundary({text:'不是有效的消息'})],
    ['structured tool content',()=>atBoundary([{type:'text',text:'尚有操作'},{type:'tool_use',name:'ReadCode'}])],
    ['reasoning only',()=>({choices:[{finish_reason:'stop',message:{content:'',reasoning_content:'只有思考'}}]})],
    ['inline reasoning only',()=>atBoundary('<think>只有思考</think>')],
    ['empty',()=>atBoundary('  ')],
    ['malformed JSON',()=>'{ "choices": [']
])test('I18 boundary: '+name+' stays unconfirmed without another batch',async t=>{
    const {f,a,mobile,call,control,provider,intent,read,current,receipts}=await groupFixture(t);
    f.core.runner.chat.config.maxVCPLoopNonStream=1;
    const initial=provider.calls.length;
    let responses=0;
    provider.setReply((_body,res)=>{
        responses++;
        assert(responses<=2,'no additional requests or reviewer at invalid boundary');
        const value=responses===1?atBoundary(read('index.cjs')):reply('checkin.cjs');
        res.end(typeof value==='string'?value:JSON.stringify(value));
    });
    await control(a,intent);
    await until(()=>['unknown','delivered','invalidReview','stalled','needsEvidence','blocked'].includes(current().state),
        ()=>JSON.stringify(current()).slice(-550));
    assert.equal(current().state,'unknown');
    assert(!current().last);
    assert.equal(provider.calls.length,initial+2);
    assert.equal(receipts().length,0);
    const works=f.core.store.db.prepare("SELECT status,error_code FROM works WHERE principal LIKE 'r3:%' AND principal NOT GLOB 'r3:assent:*'").all();
    assert.deepEqual(works.map(x=>[x.status,x.error_code]),[['review_required','EXECUTION_UNCONFIRMED']]);
    assert.equal(f.core.store.db.prepare("SELECT count(*) AS n FROM work_invocations").get().n,1);
    const expected={
        'masked native truncation':/上游明确按长度上限停止/,
        'non-stop':/上游明确按长度上限停止/,
        'reasoning only':/上游只返回了思考内容/,
        'empty':/没有返回可用的正文/,
        'malformed JSON':/无效的 JSON 正文/,
        'malformed native envelope':/不符合模型回复格式/,
        'nontext body':/不符合模型回复格式/
    }[name]||/没有可确认的最终结果/;
    for(const history of [await call(a,'messages'),await mobile.call(a.route+'/messages')]){
        assert.equal(history.messages.length,3);
        assert.match(history.messages.at(-1).content,expected);
        assert.match(history.messages.at(-1).content,/我不会自动重做/);
        assert.doesNotMatch(history.messages.at(-1).content,/未完成的结果|只有思考|尚未收尾|tool_call|\[TOOL_REQUEST\]/);
    }
});

function engineeringFailover(f,{enabled=true,backups=['backup-model']}={}){
    const Router=require(BOX+'/modules/semanticModelRouter');
    const router=new Router();
    router.config=router.normalizeConfig({enabled:true,autoModelName:'Engineering',defaultPreset:'engineering',
        presets:{engineering:{defaultModel:'primary-model',fallbackModels:backups,routes:[],nativeToolFailover:enabled}}});
    f.core.runner.chat.config.semanticModelRouter=router;
    f.core.runner.chat.config.apiConnectionTimeoutMs=160;
    return router;
}
function answerProvider(res,text,usage){
    const choice={message:{role:'assistant',content:text},finish_reason:'stop'};
    res.writeHead(200,{'content-type':'application/json'});
    res.end(JSON.stringify({choices:[choice],...(usage&&{usage})}));
}
const r3Rows=f=>f.core.store.db.prepare("SELECT id FROM works WHERE principal LIKE 'r3:%' AND principal NOT GLOB 'r3:assent:*' ORDER BY rowid").all()
    .map(({id})=>f.core.store.work(id));

for(const mode of ['first request','after real commit','upstream 503','explicit rate limit'])
test('signed fallback starts only on confirmed initial refusal ('+mode+')',async t=>{
    const firstTimeout=mode!=='after real commit';
    const {a,f,provider,intent,root,control,current,read,submit,changes,receipts,call,mobile}=await groupFixture(t,mode==='explicit rate limit');
    const router=engineeringFailover(f);
    assert.deepEqual(router.nativeToolFailover('Engineering'),['primary-model','backup-model']);
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'Engineering',systemPrompt:'Do the signed synthetic work.'}});
    const toRead=['index.cjs','checkin.cjs','export.cjs'].map(read).join('\n');
    const verify=changes.map(x=>read(x.path)).join('\n');
    let timeoutPacket, resumedPacket, draftCount=0;
    const refs=Array.from({length:7},(_,i)=>'E'+(i+1));
    provider.setReply((body,res)=>{
        if(body.model==='review-model')return answerProvider(res,decision('pass','原件、整组写入及读回已核对。','none',refs));
        const useTimeout=body.model==='primary-model' && (firstTimeout?draftCount===0:draftCount===2);
        if(useTimeout){
            timeoutPacket=body;
            if(mode==='upstream 503')return res.writeHead(503,{'content-type':'application/json'}).end('{"error":{"code":"service_unavailable"}}');
            if(mode==='explicit rate limit')return res.writeHead(429,{'content-type':'application/json'}).end('{"error":{"code":"rate_limit_exceeded"}}');
            return;
        }
        if(timeoutPacket&&!resumedPacket)resumedPacket=body;
        answerProvider(res,([toRead,submit(changes),verify,'验证完成。'+refs.map(i=>'['+i+']').join('')])[draftCount++]);
    });
    const lead=provider.calls.length, started=Date.now();
    const {receipt}=await control(a,intent);
    assert.equal(receipt.state,'accepted');
    assert.deepEqual(f.core.commitments.store.prior(intent.operationId).background.providerChain,['primary-model','backup-model']);
    if(mode!=='explicit rate limit'){
        await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-600));
        assert.equal(r3Rows(f).length,1);
        const issue=f.core.store.providerIssue(r3Rows(f)[0]);
        assert.equal(issue.category,mode==='upstream 503'?'upstream_http_error':'local_headers_timeout');
        assert.equal(issue.fallback,'withheld');
        assert.equal(provider.calls.length,lead+(firstTimeout?1:3));
        assert.equal(receipts().length,firstTimeout?0:1);
        assert.equal(resumedPacket,undefined);
        return;
    }
    await recoveryUntil(()=>['delivered','unknown','stalled','invalidReview','needsEvidence','blocked'].includes(current().state),48000);
    assert(Date.now()-started>=30000);
    assert.equal(current().state,'delivered',JSON.stringify(current()).slice(-950));
    assert.equal(current().last.providerFailover.issue.category,'upstream_rate_limit');
    assert.equal(timeoutPacket.model,'primary-model');
    assert.equal(resumedPacket.model,'backup-model');
    const [refusedWork,resumedWork]=r3Rows(f);
    assert.equal(timeoutPacket.requestId,refusedWork.id);
    assert.equal(resumedPacket.requestId,resumedWork.id);
    assert.deepEqual(resumedPacket,{...timeoutPacket,model:'backup-model',requestId:resumedWork.id});
    assert.deepEqual(provider.calls.slice(lead).map(x=>x.model),
        ['primary-model','backup-model','backup-model','backup-model','backup-model','review-model']);
    assert.equal(receipts().length,1);
    assert.equal(receipts()[0].verified,true);
    assert.equal((await fs.readFile(root+'/duration.cjs','utf8')).includes('1440'),true);
    const final=(await call(a,'messages')).messages.filter(m=>m.id===current().last.reply);
    assert.equal(final.length,1);
    assert.equal(final[0].content,'验证完成。'+refs.map(i=>'['+i+']').join(''));
    assert.equal(r3Rows(f).filter(w=>w.reply_message_id).length,1);
    const expected='上游明确返回请求过快';
    for(const view of [await call(a,'works'),await mobile.call(a.route+'/works')]){
        const delivered=view.responsibilities.items.find(item=>item.progress?.last?.reply===final[0].id);
        assert.match(delivered.progress.label,new RegExp('本次已使用备援。主路：'+expected));
        assert.doesNotMatch(delivered.progress.label,/https?:\/\/|fixture-secret|PRIVATE_DRAFT/);
    }
});

const providerFaultCases=[
    ['timeout', null, null,'local_headers_timeout','本地等待模型响应头'],
    ['quota',429,{error:{code:'insufficient_quota',message:'SECRET_FULL_URL https://private.invalid'}},'upstream_quota','上游明确返回额度不足'],
    ['rate',429,{error:{code:'rate_limit_exceeded',message:'SECRET_FULL_URL'}},'upstream_rate_limit','上游明确返回请求过快'],
    ['429 unknown',429,{error:{message:'SECRET_FULL_URL'}},'upstream_429_unspecified','没有说明是速率限制还是额度不足'],
    ['429 body stalls',429,null,'upstream_429_unspecified','没有说明是速率限制还是额度不足'],
    ['gateway timeout',504,{error:{message:'SECRET_FULL_URL'}},'upstream_timeout','上游明确返回请求超时'],
    ['regular upstream error',401,{error:{message:'SECRET_FULL_URL'}},'upstream_http_error','上游返回错误'],
    ['unconfirmed upstream',502,{error:'UPSTREAM_UNCONFIRMED'},'upstream_unconfirmed','上游原因未知'],
    ['socket reset',null,null,'network_connection','网络连接错误'],
    ['body reset',200,null,'network_connection','已收到响应头，但没有读到完整正文'],
    ['body limit',200,{choices:[{finish_reason:'stop',native_finish_reason:'max_tokens',
        message:{role:'assistant',content:'PRIVATE_PARTIAL_DRAFT'}}],usage:{completion_tokens:42}},
        'upstream_output_limit','生成输出上限'],
    ['generic length',200,{choices:[{finish_reason:'length',message:{role:'assistant',content:'PRIVATE_PARTIAL_DRAFT'}}]},
        'upstream_length_limit','没有说明是上下文还是输出额度'],
    ['context rejected',400,{error:{code:'context_length_exceeded',message:'SECRET_FULL_URL'}},
        'upstream_context_limit','上游明确报告超过其上下文上限']
];
for(const [name,status,payload,category,notice] of providerFaultCases)test('I18 provider: '+name+' is described in the original signed conversation',async t=>{
    const {a,f,provider,intent,control,current,call,mount,root}=await groupFixture(t);
    const lead=provider.calls.length;
    f.core.runner.chat.config.apiConnectionTimeoutMs=140;
    provider.setReply((_body,res)=>{
        if(name==='socket reset')return res.destroy();
        if(name==='body reset'){
            res.writeHead(200,{'content-type':'application/json','content-length':1000,'x-newapi-request-id':'fixture-req-1234'});
            res.write('{"choices":[');
            return setTimeout(()=>res.destroy(),30);
        }
        if(status) {
            res.writeHead(status,{'content-type':'application/json','x-newapi-request-id':'fixture-req-1234'});
            if(name==='429 body stalls')return res.flushHeaders();
            return res.end(JSON.stringify(payload));
        }
    });
    await control(a,intent);
    await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-1300));
    const [w]=r3Rows(f);
    assert.equal(w.status,'review_required');
    assert.equal(w.reply_message_id,'reply_'+w.id);
    const issue=f.core.store.providerIssue(w);
    assert.equal(issue.category,category);
    assert.equal(issue.layer,name==='body reset'?'provider_body':status===200?'provider_result':status?'provider_http':name==='timeout'?'core_provider_headers':'provider_transport');
    assert.equal(issue.status,status);
    assert.equal(issue.requestId,status?'fixture-req-1234':null);
    if(status!==200)assert.equal(issue.fallback,'not_authorized');
    if(name==='body limit')assert.equal(issue.observedTokens,42);
    assert(issue.elapsedMs>=0);
    if(name==='timeout')assert.equal(issue.limitMs,140);
    assert(!/SECRET_FULL_URL|https:\/\/private/.test(JSON.stringify(issue)));
    const idsBefore=await fs.readdir(root);
    const final=async()=>{
        const readback=(await call(a,'messages')).messages;
        const answers=readback.filter(m=>m.id===w.reply_message_id);
        assert.equal(answers.length,1);
        assert.equal(readback.filter(m=>m.role==='user').length,1);
        assert.match(answers[0].content,new RegExp(notice));
        assert.match(answers[0].content,/我不会自动重做/);
        assert.doesNotMatch(answers[0].content,/SECRET_FULL_URL|private\.invalid|PRIVATE_PARTIAL_DRAFT/);
        const mobile=await f.mobile();
        assert.deepEqual((await mobile.call(a.route+'/messages')).messages,readback);
        return answers[0];
    };
    const original=await final();
    assert.equal(provider.calls.length,lead+1);
    await f.restart();mount();
    assert.deepEqual(await final(),original);
    assert.equal(provider.calls.length,lead+1);
    assert.deepEqual(await fs.readdir(root),idsBefore);
});

test('I18 provider: signed primary times out, give one notice and stop',async t=>{
    const {a,f,provider,intent,control,current,call}=await groupFixture(t);
    engineeringFailover(f);
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'Engineering',systemPrompt:'Synthetic only.'}});
    const lead=provider.calls.length;
    provider.setReply(()=>{});
    await control(a,intent);
    await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-1300));
    const [w]=r3Rows(f);
    assert.deepEqual(provider.calls.slice(lead).map(x=>x.model),['primary-model']);
    assert.equal(f.core.store.providerIssue(w).category,'local_headers_timeout');
    assert.equal(f.core.store.providerIssue(w).fallback,'withheld');
    assert.match((await call(a,'messages')).messages.at(-1).content,/不符合安全切换条件/);
    await delay(250);
    assert.equal(provider.calls.length,lead+1);
});

for(const failure of ['timeout','empty'])
test('I18 provider: reviewer '+failure+' truthfully reports the known original write without showing the private draft',async t=>{
    const {a,f,provider,intent,control,current,read,submit,changes,receipts,call,root}=await groupFixture(t);
    const lead=provider.calls.length;
    f.core.runner.chat.config.apiConnectionTimeoutMs=170;
    const refs=Array.from({length:7},(_,i)=>'E'+(i+1));
    const turns=[['index.cjs','checkin.cjs','export.cjs'].map(read).join('\n'),submit(changes),
        changes.map(c=>read(c.path)).join('\n'),'PRIVATE_DRAFT_DO_NOT_PUBLISH '+refs.map(x=>'['+x+']').join('')];
    provider.setReply((body,res)=>{
        if(body.model==='review-model'){
            if(failure==='empty')return answerProvider(res,'  ');
            return;
        }
        answerProvider(res,turns.shift());
    });
    await control(a,intent);
    await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-1300));
    const [author,reviewer]=r3Rows(f);
    assert.equal(author.status,'completed');
    assert.equal(author.reply_message_id,null);
    assert.equal(reviewer.status,'review_required');
    assert.equal(f.core.store.providerIssue(reviewer).category,
        failure==='timeout'?'local_headers_timeout':'upstream_empty_reply');
    const messages=(await call(a,'messages')).messages;
    const notice=messages.find(x=>x.id==='reply_'+reviewer.id);
    assert.match(notice.content,/已确认这次有一笔整组写入，但尚未完成交付/);
    assert.doesNotMatch(JSON.stringify(messages),/PRIVATE_DRAFT_DO_NOT_PUBLISH/);
    assert.equal(receipts().length,1);
    assert.equal(receipts()[0].applied,true);
    assert.equal(receipts()[0].verified,true);
    assert.equal((await fs.readdir(root)).filter(x=>x==='duration.cjs').length,1);
    assert.equal(provider.calls.length,lead+5);
});

test('I18 provider: signed wall-clock expiry is different from a provider timeout and never retries',async t=>{
    const {a,f,provider,intent,control,current,call}=await groupFixture(t);
    const lead=provider.calls.length;
    f.core.runner.chat.config.apiConnectionTimeoutMs=16000;
    provider.setReply(()=>{});
    intent.native.until=Date.now()+2400;
    await control(a,intent);
    await until(()=>r3Rows(f)[0]?.reply_message_id,()=>JSON.stringify(current()).slice(-600));
    const [w]=r3Rows(f);
    const receipt=f.core.store.providerIssue(w);
    assert.equal(receipt.category,'local_grant_deadline');
    assert.equal(receipt.layer,'r3_signed_deadline');
    assert.equal(current().state,'expired');
    assert.match((await call(a,'messages')).messages.at(-1).content,/签署的执行期限已到/);
    assert.equal(provider.calls.length,lead+1);
});

test('I18 provider: upstream relay with no confirmed 504 result is not a fallback signal',async t=>{
    const {a,f,provider,intent,control,current,call}=await groupFixture(t);
    engineeringFailover(f);
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'Engineering',systemPrompt:'Synthetic only.'}});
    const lead=provider.calls.length;
    provider.setReply((_body,res)=>res.writeHead(504,{'content-type':'application/json'})
        .end('{"error":{"code":"UPSTREAM_UNCONFIRMED"}}'));
    await control(a,intent);
    await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-1300));
    assert.deepEqual(provider.calls.slice(lead).map(x=>x.model),['primary-model']);
    assert.match((await call(a,'messages')).messages.at(-1).content,/上游原因未知/);
});

test('I18 provider: a named router without declared native compatibility is not signed for fallback',async t=>{
    const {a,f,provider,intent,control,current}=await groupFixture(t);
    engineeringFailover(f,{enabled:false});
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'Engineering',systemPrompt:'Synthetic only.'}});
    const lead=provider.calls.length;
    await assert.rejects(control(a,intent),{code:'R3_MODEL_UNAVAILABLE'});
    assert.equal(f.core.commitments.store.get('nobao',intent.operationId) ?? null,null);
    assert.equal(provider.calls.length,lead);
});

test('I18 provider: a local context budget stop reports measured estimates without an upstream request',async t=>{
    const {a,f,provider,intent,control,current,call}=await groupFixture(t);
    // The budget fault targets the approved draft, not the preceding
    // owner decision. No draft or review may have started at injection.
    const lead=provider.calls.length;
    assert.equal((await control(a,intent)).receipt.state,'accepted');
    assert.equal(provider.assentCalls.length,1);
    assert.equal(r3Rows(f).length,0);
    for(const [key,value] of [['ContextBudgetGuard','enforce'],['ContextBudgetHardCap','1']]){
        const before=process.env[key];
        process.env[key]=value;
        t.after(()=>before===undefined?delete process.env[key]:process.env[key]=before);
    }
    await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-1000));
    const [w]=r3Rows(f);
    const receipt=f.core.store.providerIssue(w);
    assert.equal(receipt.category,'local_context_budget');
    assert.equal(receipt.layer,'vcp_context_budget');
    assert.equal(receipt.limitTokens,1);
    assert(receipt.observedTokens>receipt.limitTokens);
    assert.equal(receipt.requestId,null);
    assert.equal(provider.calls.length,lead);
    assert.equal(w.reply_message_id,'reply_'+w.id);
    assert.match((await call(a,'messages')).messages.at(-1).content,/本地上下文预算超限，未发出这一轮/);
});

test('I18 provider: a reconciled source hash cannot override an unconfirmed prior tool receipt',async t=>{
    const {a,f,provider,intent,root,control,current,read,submit,changes,call}=await groupFixture(t);
    engineeringFailover(f);
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'Engineering',systemPrompt:'Synthetic only.'}});
    const lead=provider.calls.length;
    let turn=0;
    let originalEffect;
    provider.setReply((body,res)=>{
        if(body.model==='backup-model')return answerProvider(res,'This must not be dispatched.');
        if(++turn===1)return answerProvider(res,['index.cjs','checkin.cjs','export.cjs'].map(read).join('\n'));
        if(turn===2)return answerProvider(res,submit(changes));
        const [w]=r3Rows(f);
        // Only this test withholds one original tool receipt after the real
        // local grouped write. A readable file is not proof of that receipt.
        originalEffect=f.core.store.db.prepare("SELECT id FROM work_invocations WHERE work_id=? AND plugin_name='ProjectForge' AND status='returned' ORDER BY rowid DESC LIMIT 1").get(w.id);
        if(originalEffect) f.core.store.db.prepare("UPDATE work_invocations SET status='unknown' WHERE id=?").run(originalEffect.id);
    });
    await control(a,intent);
    await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-1100));
    const [w]=r3Rows(f);
    assert(originalEffect);
    assert(f.core.store.unresolved(w.id));
    assert.equal(f.core.store.providerIssue(w).fallback,'withheld');
    assert.deepEqual(provider.calls.slice(lead).map(x=>x.model),['primary-model','primary-model','primary-model']);
    assert((await fs.readFile(root+'/duration.cjs','utf8')).includes('1440'));
    assert.match((await call(a,'messages')).messages.at(-1).content,/原操作结果仍待核对。我不会自动重做/);
});

for(const [code,category,label] of [['ENOTFOUND','network_dns','DNS 解析错误'],['CERT_HAS_EXPIRED','network_tls','TLS 校验错误']])
test('I18 provider: typed '+code+' transport failure yields an original conversation notice',async t=>{
    const {a,f,intent,control,current,call}=await groupFixture(t);
    const local=await localProvider(t,{assent:true});
    f.core.runner.chat.config.apiUrl=local.url;
    // The first exchange is the independently counted assent. Only the
    // signed draft's transport is faulted, before any execution attempt.
    assert.equal((await control(a,intent)).receipt.state,'accepted');
    assert.equal(local.assentCalls.length,1);
    assert.equal(r3Rows(f).length,0);
    const target=new URL(local.url);
    const {Agent}=require('node:http');
    const real=Agent.prototype.createConnection;
    let attempts=0;
    t.mock.method(Agent.prototype,'createConnection',function(opts,callback){
        if(String(opts.port)!==target.port || (opts.host||opts.hostname)!==target.hostname)
            return real.call(this,opts,callback);
        attempts++;
        setImmediate(()=>callback(Object.assign(new Error('private-test-endpoint.invalid'),{code})));
    });
    await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-900));
    const [w]=r3Rows(f);
    const receipt=f.core.store.providerIssue(w);
    assert.equal(receipt.category,category);
    assert.equal(receipt.layer,'provider_transport');
    assert.equal(receipt.requestId,null);
    assert.equal(w.reply_message_id,'reply_'+w.id);
    const readback=(await call(a,'messages')).messages.at(-1);
    assert.match(readback.content,new RegExp(label));
    assert.doesNotMatch(readback.content,/private-test-endpoint/);
    assert.equal(attempts,1);
    assert.equal(local.calls.length,0);
});

test('I18 provider: restart while the result of an applied write is in flight never dispatches the backup',async t=>{
    const {a,f,provider,intent,root,control,current,read,submit,changes,receipts,call,mount,ctx}=await groupFixture(t);
    engineeringFailover(f);
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'Engineering',systemPrompt:'Synthetic only.'}});
    f.core.runner.chat.config.apiConnectionTimeoutMs=500;
    const lead=provider.calls.length;
    let seen=0;
    provider.setReply((_body,res)=>{
        if(++seen===1)return answerProvider(res,['index.cjs','checkin.cjs','export.cjs'].map(read).join('\n'));
        if(seen===2)return answerProvider(res,submit(changes));
    });
    await control(a,intent);
    await until(()=>seen===3,()=>JSON.stringify(current()).slice(-950));
    const [original]=r3Rows(f);
    assert.equal(original.status,'running');
    assert.equal(receipts().length,1);
    assert.equal(receipts()[0].verified,true);
    Object.assign(ctx,{VCP_CORE_R3_NATIVE_SPACE:root,VCP_CORE_R3_NATIVE_OWNER:'nobao'});
    await f.restart();mount();
    await until(()=>current().state==='unknown',()=>JSON.stringify({
        state:current().state,error:current().error,
        work:r3Rows(f).map(w=>({status:w.status,error:w.error_code,issue:f.core.store.providerIssue(w)}))
    }));
    assert.deepEqual(provider.calls.slice(lead).map(x=>x.model),['primary-model','primary-model','primary-model']);
    assert.equal(r3Rows(f).length,1);
    const final=r3Rows(f)[0];
    const notice=f.core.store.providerIssue(final);
    assert.equal(final.id,original.id);
    assert.equal(final.status,'review_required');
    assert.equal(notice.category,'host_interrupted');
    assert.equal(notice.requestId,null);
    assert.equal(final.reply_message_id,'reply_'+original.id);
    const messages=(await call(a,'messages')).messages;
    assert.equal(messages.filter(m=>m.id===final.reply_message_id).length,1);
    assert.match(messages.at(-1).content,/VCP 在归档最终回复前中断.*已确认这次有一笔整组写入.*不会自动重做/);
    assert((await fs.readFile(root+'/duration.cjs','utf8')).includes('1440'));
    assert.equal(receipts().length,1);
    const mobile=await f.mobile();
    assert.deepEqual((await mobile.call(a.route+'/messages')).messages,messages);
});

for(const [name,response,category,label] of [
    ['empty HTTP body','', 'upstream_empty_body','HTTP 200，但正文是空的'],
    ['empty visible reply',JSON.stringify(atBoundary('  ')),'upstream_empty_reply','没有返回可用的正文'],
    ['reasoning only',JSON.stringify({choices:[{finish_reason:'stop',message:{content:'',reasoning_content:'PRIVATE_REASONING_NOT_PUBLISHED'}}]}),
        'upstream_reasoning_only','只返回了思考内容'],
    ['invalid JSON','{"choices":[ "PRIVATE_REASONING_NOT_PUBLISHED"','upstream_invalid_reply','返回了无效的 JSON 正文']
]) test('I18 provider: '+name+' after the last permitted tool gets one honest original reply',async t=>{
    const {f,a,provider,intent,read,control,current,call,mount,ctx,root}=await groupFixture(t);
    engineeringFailover(f);
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'Engineering',systemPrompt:'Synthetic only.'}});
    f.core.runner.chat.config.maxVCPLoopNonStream=1;
    const lead=provider.calls.length;
    provider.setReply((_body,res)=>{
        if(provider.calls.length===lead+1)return answerProvider(res,read('index.cjs'));
        res.writeHead(200,{'content-type':'application/json','x-request-id':'local-invalid-123'});
        res.end(response);
    });
    await control(a,intent);
    await until(()=>current().state==='unknown',()=>JSON.stringify(current()).slice(-850));
    const [original]=r3Rows(f);
    assert.equal(original.status,'review_required');
    assert.equal(original.error_code,'EXECUTION_UNCONFIRMED');
    const receipt=f.core.store.providerIssue(original);
    assert.equal(receipt?.category,category);
    assert.equal(receipt?.layer,'provider_result');
    assert.equal(receipt?.status,200);
    assert.equal(receipt?.requestId,'local-invalid-123');
    assert.equal(receipt?.fallback,'withheld');
    const once=async()=>{
        const readback=(await call(a,'messages')).messages;
        const answers=readback.filter(m=>m.id==='reply_'+original.id);
        assert.equal(answers.length,1);
        assert.match(answers[0].content,new RegExp(label));
        assert.match(answers[0].content,/收到 1 条原工具回执。.*我不会自动重做。/);
        assert.doesNotMatch(answers[0].content,/PRIVATE_REASONING_NOT_PUBLISHED/);
        const mobile=await f.mobile();
        assert.deepEqual((await mobile.call(a.route+'/messages')).messages,readback);
        assert.equal(f.core.store.db.prepare("SELECT count(*) AS n FROM work_invocations WHERE work_id=? AND status='returned'").get(original.id).n,1);
        assert.deepEqual(provider.calls.slice(lead).map(x=>x.model),['primary-model','primary-model']);
        await assert.rejects(fs.stat(root+'/duration.cjs'),{code:'ENOENT'});
        return answers[0];
    };
    const prior=await once();
    Object.assign(ctx,{VCP_CORE_R3_NATIVE_SPACE:root,VCP_CORE_R3_NATIVE_OWNER:'nobao'});
    await f.restart();mount();
    assert.deepEqual(await once(),prior);
});

test('R3 recovery: same-topic chat is text only while the original result is unknown',async t=>{
    const {provider,f,a,dir,current,works,call}=await waiting(t,1);
    provider.setReply((_body,res)=>res.writeHead(503).end('busy'));
    await fs.writeFile(dir+'/one.txt','secret original evidence');
    await recoveryUntil(()=>current().progress.state==='unknown');
    const original=works()[0];
    const answer='我可以继续分析，原工作还在待核。';
    provider.setReply((_body,res)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:answer}}]})));
    const input={text:'现在可以继续分析吗？',requestId:randomUUID()};
    const receipt=await call(a,'send',input);
    await wait(()=>f.core.store.work(receipt.id).status==='completed','discussion');
    assert.equal((await call(a,'send',input)).id,receipt.id);
    assert.equal(f.core.store.work(original.id).status,'review_required');
    assert.equal(works().length,1);
    const sent=provider.calls.at(-1);
    assert.equal(sent.stream,false);assert(!sent.tools);
    assert(!JSON.stringify(sent.messages).includes('secret original evidence'));
    assert.equal(sent.messages.at(-1).content,input.text);
    assert.equal(f.core.store.db.prepare('SELECT content FROM messages WHERE source_work_id=?').get(receipt.id).content,answer);
    await assert.rejects(call(a,'send',{...input,requestId:randomUUID(),reviewDiscussion:1}),{code:'INVALID_CORE_SUBMISSION'});
    const next=await call(a,'send',{text:'继续。',requestId:randomUUID()});
    await wait(()=>f.core.store.work(next.id).status==='completed','next discussion');
    assert(provider.calls.at(-1).messages.some(m=>m.content===answer));
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations WHERE work_id=?').get(next.id).n,0);
});

const recoveryReply=(res,content)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
const refused=res=>res.writeHead(429,{'content-type':'application/json'}).end(JSON.stringify({error:{code:'rate_limit_exceeded'}}));
async function recoveryUntil(condition,ms=10000){
    const end=Date.now()+ms;
    while(Date.now()<end){
        if(await condition())return;
        await new Promise(r=>setTimeout(r,80));
    }
    assert.fail('recovery observation deadline reached');
}
test('R3 recovery: signed review thinks once, never replays unknown and retains the notice',async t=>{
    const {provider,f,dir,current,works,info,mount}=await waiting(t,1,undefined,true);
    let advice=0,original=0;
    provider.setReply((body,res)=>{
        if(JSON.stringify(body.messages).includes('recoveryEvidence')){
            advice++;assert(!JSON.stringify(body).includes('unknown-input'));
            return recoveryReply(res,'CHECK_REPLY');
        }
        original++;
        res.writeHead(503).end('busy');
    });
    await fs.writeFile(dir+'/one.txt','unknown-input');
    await recoveryUntil(()=>current().progress.state==='unknown'&&advice===1&&!f.core.runner.advice.pending.size);
    const work=works()[0];
    assert.equal(work.status,'review_required');
    assert.equal(original,1);assert.equal(advice,1);
    const result=f.core.runner.advice.read(work,require(BOX+'/core/workRecovery').readEvidence(f.core.store,work.id));
    assert.deepEqual(result,{state:'ready',action:'CHECK_REPLY'});
    for(let i=0;i<3;i++)await info();
    await f.restart();mount();
    await info();
    await new Promise(r=>setTimeout(r,500));
    assert.equal(advice,1);assert.equal(original,1);
    assert.equal(works()[0].status,'review_required');
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM messages WHERE id=?").get('notice_'+work.id).n,1);
});
test('R3 recovery: explicit upstream refusal continues once under unchanged signed evidence',async t=>{
    const {provider,f,dir,current,works,mount}=await waiting(t,1,undefined,true);
    let attempts=0;
    provider.setReply((body,res)=>{
        attempts++;
        if(attempts===1)return refused(res);
        recoveryReply(res,'已核实 one.txt 的资料。');
    });
    await fs.writeFile(dir+'/one.txt','new example');
    await recoveryUntil(()=>works()[0]?.status==='review_released');
    const pending=current().progress.pending;
    assert.equal(pending.rejectedWork,works()[0].id);
    assert.equal(attempts,1);
    await f.restart();mount();
    await recoveryUntil(()=>current().progress.state==='delivered',45000);
    assert.equal(attempts,2);
    const rows=works();
    assert.equal(rows.length,2);assert.equal(rows[0].status,'review_released');
    assert.equal(rows[1].status,'completed');
    assert.equal(rows[0].principal,rows[1].principal);
    assert.notEqual(rows[0].request_id,rows[1].request_id);
    assert.equal(rows[0].user_message_id,rows[1].user_message_id);
    assert.equal(f.core.store.providerIssue(rows[0]).category,'upstream_rate_limit');
});

test('R3 live recovery: fresh scoped thoughts, conversation and automatic continuation',
    {skip:!process.env.R3_LIVE_TEST_ADAPTER},async t=>{
    const model=require(process.env.R3_LIVE_TEST_ADAPTER);
    const {provider,f,a,dir,current,works,call,info}=await waiting(t,1,undefined,true);
    const events=[];
    provider.setReply(async (body,res)=>{
        if(events.length===0){events.push('held');return res.writeHead(503).end('controlled unavailable');}
        // Both paths carry recoveryEvidence. Distinguish the bounded
        // discussion by its actual user question, never by request order.
        assert.match(JSON.stringify(body),/recoveryEvidence/);
        const kind=body.messages.some(m=>m.role==='user' && String(m.content).includes('6 加 9'))?'dialogue':'diagnosis';
        assert(!JSON.stringify(body).includes('isolated-input-secret'));
        events.push(kind);
        return model(body,res,kind);
    });
    await fs.writeFile(dir+'/one.txt','isolated-input-secret');
    await recoveryUntil(()=>current().progress.state==='unknown' && events.includes('diagnosis') &&
        !f.core.runner.advice.pending.size,115000);
    const first=works()[0];
    const advice=f.core.runner.advice.read(first,require(BOX+'/core/workRecovery').readEvidence(f.core.store,first.id));
    console.log('R3_ADVICE',advice?.state,advice?.action);
    assert.equal(advice?.state,'ready');
    const client=await f.desktop('live-recovery');
    const status=await client.runtime.getExecutionStatus(a.descriptor);
    assert(status.executions.some(row=>row.id===first.id&&row.recovery?.canDiscuss));
    const sent=await client.runtime.prepareSharedSend({descriptor:a.descriptor,serverSession:true,
        message:{role:'user',id:randomUUID(),content:'请解释为什么要核对回执，再告诉我 6 加 9 等于多少。只需两句话，数字用阿拉伯数字。'}});
    const ask={id:sent.serverSession.executionId};
    await recoveryUntil(()=>f.core.store.work(ask.id).status==='completed',140000);
    const reply=f.core.store.db.prepare("SELECT content FROM messages WHERE source_work_id=? AND role='assistant'").get(ask.id);
    assert.match(reply.content,/15/);
    assert.equal(works()[0].status,'review_required');
    assert.equal(works().length,1);
    assert.deepEqual(events,['held','diagnosis','dialogue']);
    assert.match((await info()).label,/核对建议/);
    assert.equal(first.conversation_id,f.core.store.work(ask.id).conversation_id);
    const history=(await client.runtime.coreSingle.history(a.descriptor)).history;
    assert(history.some(row=>row.role==='assistant'&&row.content===reply.content));
    console.log('R3_SAME_TOPIC',true,first.status,'originalAttempts',works().length,'desktopHistory',true);
    await client.close();
});
test('R3 live recovery: confirmed refusal resumes after real backoff',
    {skip:!process.env.R3_LIVE_TEST_ADAPTER},async t=>{
    const model=require(process.env.R3_LIVE_TEST_ADAPTER);
    const {provider,f,dir,current,works}=await waiting(t,1,undefined,true);
    const times=[];
    provider.setReply((body,res)=>{
        times.push(Date.now());
        if(times.length===1)return refused(res);
        assert.equal(times.length,2);
        return model(body,res,'autonomous');
    });
    await fs.writeFile(dir+'/one.txt','合成校对稿，初版交付日期为五月二日，复核版交付日期为五月五日。');
    await recoveryUntil(()=>current().progress.state==='delivered',180000);
    assert.equal(times.length,2);
    const elapsed=times[1]-times[0];
    assert(elapsed>=30000);
    const [old,next]=works();
    assert.equal(old.status,'review_released');
    assert.equal(next.status,'completed');
    assert.equal(old.principal,next.principal);
    assert.equal(old.user_message_id,next.user_message_id);
    assert.equal(old.conversation_id,next.conversation_id);
    const reply=f.core.store.db.prepare("SELECT count(*) AS n FROM messages WHERE source_work_id=? AND role='assistant'").get(next.id);
    assert.equal(reply.n,1);
    console.log('R3_AUTONOMOUS',old.status,next.status,elapsed,'ms',reply.n,'reply');
});

test('R3 recovery: desktop and phone can discuss a lost tool receipt but cannot replay it',async t=>{
    const {f,a,provider,mobile,reader}=await setup(t,true,undefined,true);
    const owner=await f.desktop('recovery');
    const execute=f.core.runner.chat.executeTurn.bind(f.core.runner.chat);
    const native=require(BOX+'/modules/requestExecutionContext');
    let effects=0;
    f.core.runner.chat.executeTurn=async(...args)=>{
        if(effects)return execute(...args);
        native.assertDispatch();
        const lost=Error('synthetic tool acknowledgement lost');
        return native.runToolInvocation({pluginName:'FixtureBrowser',unconfirmedError:lost},async()=>{
            effects++;throw lost;
        });
    };
    const send=text=>owner.runtime.prepareSharedSend({descriptor:a.descriptor,serverSession:true,
        message:{id:randomUUID(),role:'user',content:text}});
    const old=(await send('执行一项合成操作。')).serverSession.executionId;
    const store=f.core.store;
    await recoveryUntil(()=>store.work(old)?.status==='review_required');
    const status=await owner.runtime.getExecutionStatus(a.descriptor);
    const held=status.executions.find(row=>row.id===old);
    assert.equal(held.recovery.canDiscuss,true);
    assert.equal(held.recovery.blocksSubmission,true); // Normal work is blocked. Literal discussion has its own grant.
    const before=store.db.prepare('SELECT * FROM work_invocations WHERE work_id=?').all(old);
    assert.equal(before[0].status,'unknown');
    provider.setReply((_body,res)=>recoveryReply(res,'可以核查原回执。'));
    const follow=(await send('这个操作的结果是什么？')).serverSession.executionId;
    await recoveryUntil(()=>store.work(follow)?.status==='completed');
    assert.equal(store.work(follow).conversation_id,a.key);
    await reader.call(a.route+'/send',{requestId:randomUUID(),text:'无权发送'},403);
    const next=await mobile.call(a.route+'/send',{requestId:randomUUID(),text:'只分析，不执行。'},202);
    await recoveryUntil(()=>store.work(next.id)?.status==='completed');
    assert.equal(store.work(old).status,'review_required');
    assert.deepEqual(store.db.prepare('SELECT * FROM work_invocations WHERE work_id=?').all(old),before);
    assert.equal(effects,1);
    assert(!provider.calls.some(body=>JSON.stringify(body).includes('执行一项合成操作')));
    await owner.close();
});
test('R3 recovery: cancellation during refusal backoff prevents a later dispatch',async t=>{
    const {f,provider,dir,current,works,change,mount}=await waiting(t,1,undefined,true);
    let attempts=0;
    provider.setReply((body,res)=>{attempts++;refused(res);});
    await fs.writeFile(dir+'/one.txt','isolated test');
    await recoveryUntil(()=>current().progress.state==='providerWait'&&current().progress.pending?.rejectedWork);
    await change('revoke',1);
    await f.restart();mount();
    await new Promise(r=>setTimeout(r,500));
    assert.equal(current().state,'revoked');
    assert.equal(works().length,1);
    assert.equal(attempts,1);
});
test('R3 recovery: a second refusal does not start a loop',async t=>{
    const {f,provider,dir,current,works}=await waiting(t,1,undefined,true);
    let attempts=0;
    provider.setReply((body,res)=>{
        if(JSON.stringify(body).includes('recoveryEvidence'))return recoveryReply(res,'CHECK_RECEIPT');
        attempts++;refused(res);
    });
    await fs.writeFile(dir+'/one.txt','isolated test');
    await recoveryUntil(()=>current().progress.state==='unknown' && !f.core.runner.advice.pending.size,48000);
    assert.equal(attempts,2);
    assert.deepEqual(works().map(w=>w.status),['review_released','review_required']);
    assert.equal(current().progress.due,null);
});

test('R3 recovery: a discussion cannot run a tool or silently gain rights after release',async t=>{
    const {f,a,b,provider,dir,current,works,call,control,state,request}=await waiting(t,1);
    provider.setReply((_b,res)=>res.writeHead(503).end('busy'));
    await fs.writeFile(dir+'/one.txt','synthetic problem');
    await recoveryUntil(()=>current().progress.state==='unknown');
    const original=works()[0];
    let response;
    provider.setReply((_b,res)=>{response=res;});
    const held=await call(a,'send',{text:'请分析需要什么证据。',requestId:randomUUID()});
    await recoveryUntil(()=>response);
    const review=(await state(b)).items[0].review;
    assert.equal(review.work,original.id);
    await control(b,{kind:'release',id:request.operationId,expected:1,operationId:randomUUID(),review});
    recoveryReply(response,'<<<[TOOL_REQUEST]>>>\ntool_name:「始」ProjectForge「末」,\ncommand:「始」RunTests「末」\n<<<[END_TOOL_REQUEST]>>>');
    await recoveryUntil(()=>!f.core.runner.running.size);
    assert.notEqual(f.core.store.work(held.id).status,'completed');
    assert.equal(f.core.store.work(original.id).status,'review_released');
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations WHERE work_id=?').get(held.id).n,0);
    assert.equal(works().length,1);
});

async function heldBeforeRecovery(t,reply){
    const fixture=await waiting(t,1,undefined,true);
    const {provider,f,dir,current,works}=fixture;
    // A real response arrives while autonomous handling is offline. The
    // original Core owns the transition and records every durable fact.
    provider.setReply((_body,res)=>{
        f.core.runner.advice=undefined;
        reply(res);
    });
    await fs.writeFile(dir+'/old.txt','历史测试材料，原版交付日期为五月一日，核准版为五月三日。');
    await recoveryUntil(()=>current().progress.state==='unknown');
    assert.equal(current().progress.due,null);
    assert.equal(works().length,1);
    assert.equal(works()[0].status,'review_required');
    return fixture;
}

test('R3 history: a confirmed old refusal resumes once; no extra user prompt',async t=>{
    const {provider,f,current,works,mount}=await heldBeforeRecovery(t,refused);
    const first=works()[0];
    assert.equal(f.core.store.providerIssue(first).category,'upstream_rate_limit');
    let attempts=0;
    const model=process.env.R3_LIVE_TEST_ADAPTER && require(process.env.R3_LIVE_TEST_ADAPTER);
    provider.setReply((body,res)=>{
        assert.equal(++attempts,1);
        return model?model(body,res,'historical'):recoveryReply(res,'已核对原资料。');
    });
    const start=Date.now();
    await f.restart({recoveryAdvice:true});mount();
    await recoveryUntil(()=>current().progress.state==='providerWait');
    assert.equal(current().progress.pending.rejectedWork,first.id);
    await f.restart({recoveryAdvice:true});mount();
    await recoveryUntil(()=>current().progress.state==='delivered',model?180000:48000);
    const elapsed=Date.now()-start;
    const [old,next]=works();
    assert.equal(attempts,1);
    assert.equal(works().length,2);
    assert.equal(old.id,first.id);
    assert.equal(old.status,'review_released');
    assert.equal(next.status,'completed');
    assert.equal(old.principal,next.principal);
    assert.equal(old.conversation_id,next.conversation_id);
    assert.equal(old.user_message_id,next.user_message_id);
    assert.notEqual(old.request_id,next.request_id);
    assert(elapsed>=30000);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM messages WHERE source_work_id=? AND role='assistant'").get(next.id).n,1);
    console.log('R3_HISTORICAL_RECOVERY',old.status,next.status,elapsed,'ms',attempts,'new request');
});

test('R3 history: an ambiguous response stays held across restarts and does not stall another topic',async t=>{
    const {provider,f,b,send,current,works,mount}=await heldBeforeRecovery(t,res=>res.writeHead(503).end('not confirmed'));
    let diagnostics=0,other=0;
    provider.setReply((body,res)=>{
        const text=JSON.stringify(body.messages);
        if(text.includes('recoveryEvidence')){
            diagnostics++;
            return recoveryReply(res,'CHECK_RECEIPT');
        }
        assert(text.includes('独立问题'));
        other++;
        recoveryReply(res,'另一话题可以正常处理。');
    });
    await f.restart({recoveryAdvice:true});mount();
    await recoveryUntil(()=>diagnostics===1&&!f.core.runner.advice.pending.size);
    await f.restart({recoveryAdvice:true});mount();
    await send(b,'独立问题');
    assert.equal(other,1);
    assert.equal(diagnostics,1);
    assert.equal(works().length,1);
    assert.equal(works()[0].status,'review_required');
    assert.equal(current().progress.state,'unknown');
    assert.equal(current().progress.due,null);
});


test('signed inbox never dispatches to a replaced provider endpoint',async t=>{
    const {f,provider,dir,current,works}=await waiting(t,1,'review-model',true);
    const other=await localProvider(t);
    f.core.runner.chat.config.apiUrl=other.url;
    await fs.writeFile(dir+'/one.txt','synthetic material');
    await recoveryUntil(()=>current().progress.state==='blocked');
    assert.equal(current().progress.error,'R3_MODEL_CHANGED');
    assert.equal(works().length,0);
    assert.equal(provider.calls.length,1);
    assert.equal(other.calls.length,0);
});

test('signed first refusal is not permission to send changed context',async t=>{
    const {f,provider,dir,current,works}=await waiting(t,1,undefined,true);
    provider.setReply((_body,res)=>refused(res));
    await fs.writeFile(dir+'/one.txt','test material');
    await recoveryUntil(()=>current().progress.state==='providerWait');
    const prior=works()[0];
    const progress=f.core.commitments.progress;
    assert.equal(f.core.store.providerIssue(prior).initialPacket.length,64);
    const packet=progress.packet.bind(progress);
    t.mock.method(progress,'packet',work=>{
        const body=packet(work);
        body.messages.push({role:'user',content:'different context'});
        return body;
    });
    await recoveryUntil(()=>current().progress.state==='blocked',42000);
    assert.equal(works()[1].error_code,'REFUSAL_SOURCE_CHANGED');
    assert.equal(works()[1].dispatched,0);
    assert.equal(provider.calls.length,2);
});

for(const mode of ['authorized','advertisement alone','unread path','late route replacement'])
test('public direct tool on verified excerpts only: '+mode,async t=>{
    const {provider,f,a,send,control}=await setup(t,true);
    researchFixture(t,f);
    const manager=f.core.runner.chat.config.pluginManager;
    const name='Inspect'+randomUUID().replaceAll('-','').slice(0,10);
    const runtime=require(BOX+'/modules/requestExecutionContext');
    const receipts=new WeakMap();
    const effects=[];
    const service={
        describeResearchScope({repository}){
            return {repository,access:'read',commands:['Measure']};
        },
        assertCoreAuthority(args){
            const grant=runtime.currentResearch().authorizeRead(args);
            receipts.set(args,grant);
            if(mode==='late route replacement')manager.serviceModules.set(name,{module:{...service}});
            return mode==='advertisement alone'?{...grant}:grant;
        },
        processToolCall(args){
            const receipt=receipts.get(args);
            effects.push(receipt);
            return {status:'success',result:'excerpts:'+receipt.lines.length};
        }
    };
    manager.plugins.set(name,{name,pluginType:'hybridservice',communication:{protocol:'direct'}});
    manager.serviceModules.set(name,{module:service});
    t.after(()=>{manager.plugins.delete(name);manager.serviceModules.delete(name);});
    const messageId=await send(a,'核对上游文本。');
    const operationId=randomUUID(),research={until:Date.now()+60000};
    const read=requestTool('Read',{path:'alpha.js'});
    const inspect=requestTool('Measure',{path:mode==='unread path'?'beta.md':'alpha.js'}).replace('R3Source',name);
    scripted(provider,[read,inspect,'依据 alpha.js 的已核实原件。']);
    await control(a,{kind:'accept',messageId,operationId,expected:0,research});
    const current=()=>f.core.commitments.store.get('nobao',operationId).progress;
    await until(()=>['unknown','delivered','blocked'].includes(current().state),()=>JSON.stringify(current()));
    assert.match(provider.calls[1].messages[0].content,new RegExp(name));
    assert.deepEqual(current().policy.reads,[{name,commands:['Measure']}]);
    if(mode==='authorized'){
        assert.equal(current().state,'delivered');
        assert.equal(effects.length,1);
        assert.equal(effects[0].head,'a'.repeat(40));
        assert.equal(effects[0].blob,'1'.repeat(40));
        assert.deepEqual(effects[0].lines,[[1,'see beta.md']]);
        assert.match(JSON.stringify(provider.calls.at(-1).messages),/excerpts:1/);
    }else assert.equal(effects.length,0);
});

test('existing public grants never inherit new peers or a substituted source route',async t=>{
    const {f}=await setup(t,true);
    researchFixture(t,f);
    const manager=f.core.runner.chat.config.pluginManager;
    const bind=signed=>require(BOX+'/modules/commitments/investigation').policy({model:'synthetic'},signed,manager);
    const prior=bind();
    assert(!prior.capabilities.includes('AgentAssistant'));
    await specialist(t,f,'替代伙伴');
    assert.deepEqual(bind(prior),prior);
    const current=bind();
    assert.deepEqual(current.peers,[{name:'替代伙伴',baseName:'SECOND_READER'}]);
    const old={...prior,capabilities:[...prior.capabilities,'AgentAssistant']};
    assert(!bind(old).capabilities.includes('AgentAssistant'));
    const original=manager.getServiceModule('R3Source');
    manager.serviceModules.set('R3Source',{module:{...original}});
    assert.throws(()=>bind(current),{code:'R3_SOURCE_DISABLED'});
});

test('new public investigations use the topic output budget and close a full evidence window once',async t=>{
    const {provider,f,a,send,control}=await setup(t,true);
    await f.define({ownerId:'nobao',topicId:'a',config:{name:'Nobao',model:'synthetic',systemPrompt:'Synthetic.',contextTokenLimit:49000,maxOutputTokens:64000}});
    researchFixture(t,f);
    const messageId=await send(a,'核对公开版本。');
    const operationId=randomUUID(),research={until:Date.now()+60000};
    const {Investigation}=require(BOX+'/modules/commitments/investigation');
    const reserve=Investigation.prototype.reserve;
    let batches=0;
    t.mock.method(Investigation.prototype,'reserve',function(value){
        assert.equal(this.budget.limit,49000);
        if(++batches===2)return reserve.call(this,'大'.repeat(150000));
        return reserve.call(this,value);
    });
    scripted(provider,[requestTool('Read',{path:'alpha.js'}),requestTool('Read',{path:'beta.md'}),'依据 alpha.js 的原文，其他部分未核实。']);
    await control(a,{kind:'accept',messageId,operationId,expected:0,research});
    const current=()=>f.core.commitments.store.get('nobao',operationId).progress;
    await until(()=>['delivered','unknown','blocked'].includes(current().state),()=>JSON.stringify(current()));
    assert.equal(current().state,'delivered');
    assert.equal(current().policy.maxOutputTokens,64000);
    assert.deepEqual(provider.calls.slice(1).map(b=>b.max_tokens),[64000,64000,64000]);
    assert.match(provider.calls.at(-1).messages.at(-1).content,/停止调用工具/);
    assert.deepEqual(current().last.refs.map(r=>r.name),['alpha.js']);
});

// Opt in to GitHub HTTPS reads. Only the branch advertisement is replayed.
// The native observer, Git objects, tool receipts, signer and Work are real.
// Model output is synthetic. A restart wakes the observer via normal startup.
test('public Git history replay: same revision stays quiet and a changed original invalidates its prior finding',
    {skip:process.env.VCP_TEST_R3_PUBLIC_HISTORY!=='1',timeout:220000},async t=>{
    const {f,provider,a,send,control,call,mount,ctx}=await setup(t,true,'review-model');
    const {PublicTree,remote}=require(BOX+'/modules/commitments/upstream');
    const manager=f.core.runner.chat.config.pluginManager;
    const manifest=JSON.parse(await fs.readFile(BOX+'/Plugin/R3Source/plugin-manifest.json.block'));
    manager.plugins.set(manifest.name,manifest);
    manager.serviceModules.set(manifest.name,{module:require(BOX+'/Plugin/R3Source/index.cjs')});
    t.after(()=>{manager.plugins.delete(manifest.name);manager.serviceModules.delete(manifest.name);});
    const revisions=[
        {head:'3090534ce02d34cc2c633e9679c8671aac4db2ce',blob:'4f78a3a59a98032780401c9753c90290de58d51c',listed:true},
        {head:'661e40006ac551c650b04b85de489b539c15d684',blob:'f7bed09f7f69d7fd6e4c077f7c11e83e3d4068e8',listed:false}
    ];
    let target=revisions[0];
    const advertised=[],gitCalls=[];
    const git=PublicTree.prototype.git;
    t.mock.method(PublicTree.prototype,'git',async function(...args){
        if(args[0]!=='ls-remote'){
            const result=await git.call(this,...args);
            gitCalls.push(args[0]);
            return result;
        }
        this.signal.throwIfAborted();
        this.check();
        assert.deepEqual(args,['ls-remote','--exit-code',remote,'refs/heads/main']);
        advertised.push(target.head);
        return target.head+'\trefs/heads/main\n';
    });
    const messageId=await send(a,'持续观察公开上游 Plugin.js 第 22 行的配置消费者清单变化，仅依据公开代码。');
    const id=randomUUID();
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    const waitFor=async check=>{
        const end=Date.now()+90000;
        while(Date.now()<end){
            const p=current();
            if(check(p))return p;
            if(['unknown','blocked','invalidReview','needsEvidence','retry'].includes(p.state))
                assert.fail(JSON.stringify({state:p.state,error:p.error,hold:p.hold?.code}));
            await delay(100);
        }
        assert.fail('native observer deadline exceeded');
    };
    const evidence=[];
    const turns=revisions.flatMap(({listed})=>[
        requestTool('Read',{path:'Plugin.js',query:'CORE_API_CONFIG_CONSUMERS ='}),
        JSON.stringify({kind:'suggest',finding:'Plugin.js 第 22 行'+(listed?'列出了':'未列出')+' CapturePreprocessor。',
            value:'复查服务依赖范围。',next:'检查实际用到的配置。',limits:'仅核对公开源码，没有运行上游。',basis:['Plugin.js']}),
        decision('pass','仅核对指定位置。','none',['E1'])
    ]);
    scripted(provider,turns);
    await control(a,{kind:'accept',expected:0,messageId,operationId:id,research:{explore:true,until:Date.now()+300000}});
    for(const version of revisions){
        if(version!==target){
            target=version;
            await f.restart();mount();
        }
        const p=await waitFor(p=>p.head===version.head && p.state==='delivered');
        const work=f.core.store.work(p.last.work);
        const rows=f.core.store.db.prepare('SELECT id,plugin_name,status,result_json FROM work_invocations WHERE work_id=?').all(work.id);
        assert.equal(rows.length,1);
        assert.equal(rows[0].plugin_name,'R3Source');
        assert.equal(rows[0].status,'returned');
        const read=JSON.parse(JSON.parse(rows[0].result_json).result);
        assert.equal(read.path,'Plugin.js');
        assert.equal(read.blob,version.blob);
        const match=read.lines.find(([line])=>line===22);
        assert(match && match[1].includes('CORE_API_CONFIG_CONSUMERS'));
        assert.equal(match[1].includes('CapturePreprocessor'),version.listed);
        assert.equal(p.last.checks[0].decision,'pass');
        assert.equal(p.opportunities.length,1);
        assert.equal(p.opportunities[0].originals[0].blob,version.blob);
        assert.equal(work.user_message_id,messageId);
        assert.equal(work.status,'completed');
        const history=(await call(a,'messages')).messages;
        assert.equal(history.filter(m=>m.id===p.last.reply).length,1);
        assert.equal(history.filter(m=>m.role==='user').length,1);
        evidence.push({...version,line:22,work:work.id,invocation:rows[0].id,reply:p.last.reply});
        const count=provider.calls.length;
        await f.restart();mount();
        const still=await waitFor(row=>row.checked>p.checked && row.state==='delivered');
        assert.deepEqual(still.last,p.last);
        assert.equal(provider.calls.length,count);
        assert.deepEqual((await call(a,'messages')).messages,history);
    }
    assert.deepEqual(advertised,revisions.flatMap(row=>[row.head,row.head]));
    assert.equal(provider.calls.length,7);
    assert.equal(turns.length,0);
    assert.equal(new Set(evidence.map(row=>row.reply)).size,2);
    assert.equal(r3Rows(f).length,4);
    assert(gitCalls.every(op=>['init','cat-file','fetch','merge-base','diff','ls-tree'].includes(op)));
    assert(gitCalls.includes('merge-base') && gitCalls.includes('diff'));
    assert.equal((await fs.stat(ctx.VCP_CORE_R3_HOME+'/upstream.git/Plugin.js').catch(e=>e.code)),'ENOENT');
    t.diagnostic(JSON.stringify({source:remote,mode:'historical ls-remote replay, synthetic model',id,evidence,
        observations:advertised.length,workCount:r3Rows(f).length,modelCalls:provider.calls.length,gitCalls}));
});

test('a natural handoff is a proposal only; the acknowledgement and revision belong to the readable origin',async t=>{
    const {f,a,b,send,state,control}=await setup(t,true,'review-model');
    const goal='请接手工程，查明问题并按项目说明设计验证。';
    const messageId=await send(a,goal);
    const itemId=randomUUID();
    const work=f.core.store.db.prepare('SELECT frozen_config_json FROM works WHERE user_message_id=?').get(messageId);
    assert.equal(JSON.parse(work.frozen_config_json).proposalOnly,true);
    assert.equal((await state(a)).items.length,0);
    await control(a,{kind:'accept',messageId,operationId:itemId,expected:0});
    const [item]=(await state(b)).items;
    assert.equal(item.originalGoal,goal);
    assert.equal(item.intentVersion,1);
    assert.ok(item.understanding);
    const revision=await send(b,'把校对目标改成只核实资料的版本和来源，暂不执行。');
    assert.equal(JSON.parse(f.core.store.db.prepare('SELECT frozen_config_json FROM works WHERE user_message_id=?').get(revision).frozen_config_json).proposalOnly,true);
    await control(b,{kind:'revise',messageId:revision,operationId:randomUUID(),expected:1,id:itemId});
    const [revised]=(await state(a)).items;
    assert.equal(revised.originalGoal,goal);
    assert.equal(revised.intentVersion,2);
    assert.ok(revised.understanding);
    f.core.store.db.prepare('UPDATE messages SET deleted=1 WHERE id=?').run(messageId);
    const [redacted]=(await state(b)).items;
    assert.equal(redacted.goal,null);
    assert.equal(redacted.originalGoal,undefined);
    assert.equal(redacted.progress,undefined);
});

test('only the isolated resolver read can be added to the old ProjectForge catalog without changing its state',()=>{
    const state=require(BOX+'/modules/nativePluginState');
    const manifest=JSON.parse(require('node:fs').readFileSync(BOX+'/Plugin/ProjectForge/plugin-manifest.json.block','utf8'));
    const without=command=>({...manifest,capabilities:{...manifest.capabilities,invocationCommands:
        manifest.capabilities.invocationCommands.filter(c=>c.command!==command)}});
    const record={name:manifest.name,manifest,enabled:true};
    const old={name:manifest.name,enabled:false,contract:state.contract(without('ListWorkspaces'))};
    assert.equal(state.apply(record,old).enabled,false);
    assert.equal(state.apply(record,{...old,contract:state.contract(without('Develop'))}).staleState,true);
});
test('isolated restart: an enrolled signer receives IPC readiness and can self-revoke over HTTPS during a responsibility store outage',async t=>{
    const {fork}=require('node:child_process');
    const {once}=require('node:events');
    const {f,ctx,provider,transport}=await setup(t,true);
    await f.stopCore();
    f.server.closeAllConnections();
    await new Promise(resolve=>f.server.close(resolve));
    const db=ctx.VCP_CORE_R3_HOME+'/responsibilities.sqlite';
    await fs.rename(db,db+'.offline');
    const child=fork(require.resolve('./fixtures/r3HeadlessChild.cjs'),[],{
        execArgv:[],stdio:['ignore','ignore','inherit','ipc'],
        env:{PATH:process.env.PATH,HOME:f.root,TMPDIR:f.root,VCP_TEST_SERVER:BOX}
    });
    const exit=once(child,'exit');
    try{
        const ready=once(child,'message',{signal:AbortSignal.timeout(10000)});
        const env={...ctx,VCP_CORE_DATA_DIR:f.directory,VCP_CORE_MODE:'remote',VCP_CORE_WORKSPACE:f.workspace,
            VCP_CORE_REMOTE_ORIGIN:f.endpoint,VCP_R3_ISOLATED_ENROLLMENT:'1'};
        child.send({env,url:provider.url,serveTLS:true});
        assert.equal((await ready)[0],'ready');
        // The ordered status response is a barrier for the enrollment
        // event, so a negative result does not depend on a sleep.
        const probe=async fingerprint=>{
            const id=randomUUID(),events=[];
            const done=Promise.withResolvers();
            const timeout=setTimeout(()=>done.reject(Error('status timeout')),5000);
            const onMessage=message=>{
                if(message.kind==='registration-ready')events.push(message.fingerprint);
                if(message.id===id && message.kind==='r3:status-result')done.resolve(message.health);
            };
            child.on('message',onMessage);
            try{
                child.send({kind:'enrollment',fingerprint});
                child.send({kind:'r3:status',id});
                const health=await done.promise;
                assert.equal(health.responsibilities,'unavailable');
                return {events,authority:health.authority};
            }finally{clearTimeout(timeout);child.off('message',onMessage);}
        };
        const original=ctx.VCP_CORE_R3_FINGERPRINT;
        assert.deepEqual(await probe(key().fingerprint),{events:[],authority:'enrolled'});
        assert.deepEqual(await probe(original),{events:[original],authority:'enrolled'});
        const ticket=await transport.authenticate();
        assert.equal(ticket.client.productionAdmission,'DENIED');
        assert.equal((await transport.revoke(ticket.session.sessionId)).revoked,true);
        assert.deepEqual(await probe(original),{events:[],authority:'not-enrolled'});
        await assert.rejects(transport.enroll(),{code:'TRUSTED_CLIENT_NOT_PROVISIONED'});
        await assert.rejects(fs.stat(db),{code:'ENOENT'});
        assert.equal(provider.calls.length,0);
    }finally{
        if(child.connected)child.disconnect();
        const timeout=setTimeout(()=>child.kill(),5000);
        try{assert.deepEqual(await exit,[0,null]);}finally{clearTimeout(timeout);}
    }
});

test('isolated restart: stale authority or a changed binding cannot signal a usable enrollment',async t=>{
    const {fork}=require('node:child_process');
    const {once}=require('node:events');
    const {f,ctx,provider,transport}=await setup(t,true);
    const anchor=ctx.VCP_CORE_R3_ANCHOR+'/anchor.json';
    const previous=await fs.readFile(anchor);
    const ticket=await transport.authenticate();
    assert.equal((await transport.revoke(ticket.session.sessionId)).revoked,true);
    const latest=await fs.readFile(anchor);
    assert.notDeepEqual(previous,latest);
    await f.stopCore();
    async function check(config,authority){
        const child=fork(require.resolve('./fixtures/r3HeadlessChild.cjs'),[],{
            execArgv:[],stdio:['ignore','ignore','inherit','ipc'],
            env:{PATH:process.env.PATH,HOME:f.root,TMPDIR:f.root,VCP_TEST_SERVER:BOX}
        });
        const exit=once(child,'exit');
        const message=()=>once(child,'message',{signal:AbortSignal.timeout(10000)});
        try{
            const ready=message();
            const env={...config,VCP_CORE_DATA_DIR:f.directory,VCP_CORE_MODE:'remote',VCP_CORE_WORKSPACE:f.workspace,
                VCP_CORE_REMOTE_ORIGIN:f.endpoint,VCP_R3_ISOLATED_ENROLLMENT:'1'};
            child.send({env,url:provider.url});
            assert.equal((await ready)[0],'ready');
            const status=message(),id=randomUUID();
            child.send({kind:'r3:status',id});
            const [reply]=await status;
            assert.equal(reply.id,id);
            assert.equal(reply.health.authority,authority);
            if(authority==='identity-mismatch')assert.equal(reply.health.responsibilities,'unavailable');
        }finally{
            if(child.connected)child.disconnect();
            const timer=setTimeout(()=>child.kill(),5000);
            try{assert.deepEqual(await exit,[0,null]);}finally{clearTimeout(timer);}
        }
    }
    await fs.writeFile(anchor,previous);
    await check(ctx,'identity-mismatch');
    assert.deepEqual(await fs.readFile(anchor),previous);
    await fs.writeFile(anchor,latest);
    await check({...ctx,VCP_CORE_R3_FINGERPRINT:key().fingerprint},'identity-mismatch');
    await check(ctx,'not-enrolled');
    assert.deepEqual(await fs.readFile(anchor),latest);
    assert.equal(provider.calls.length,0);
});

test('persistent R3: old copies before pause, delivery or revocation are fenced without rewriting receipts',async t=>{
    const {f,ctx,request,current,change,works,provider,mount,dir,tick}=await waiting(t,1,undefined,false,180000,true);
    const file=ctx.VCP_CORE_R3_HOME+'/responsibilities.sqlite';
    const ledger=()=>f.core.commitments.store;
    const authority=()=>f.core.remote.trustedHuman.admission.store.snapshot();
    const decision=ledger().prior(request.operationId);
    const receipt=ledger().receipt(decision);
    const before=authority(),checked=current().progress.checked;
    tick();
    await wait(()=>current().progress.checked>checked,'poll without work');
    assert.deepEqual(authority(),before);
    const snapshot=()=>ledger().db.prepare('VACUUM INTO ?').run(file+'.old');
    const rejectOld=async()=>{
        const latest=authority();
        assert.ok(latest.epoch>before.epoch);
        assert.deepEqual(latest.clients,before.clients);
        await f.restart();
        await fs.rename(file,file+'.current');
        await fs.rename(file+'.old',file);
        const stale=await fs.readFile(file);
        assert.throws(mount,{code:'COMMITMENT_BINDING_CHANGED'});
        assert(!f.core.commitments);
        assert.deepEqual(await fs.readFile(file),stale);
        assert.deepEqual(authority(),latest);
        await f.restart();
        await fs.rename(file,file+'.stale-'+latest.epoch);
        await fs.rename(file+'.current',file);
        assert.throws(()=>attach(f.core,f.endpoint,{...ctx,VCP_CORE_R3_PERSISTENT:undefined}),
            {code:'TRUSTED_CLIENT_RECOVERY_LOCKDOWN'});
        mount();
        assert.deepEqual(ledger().receipt(decision),receipt);
    };
    snapshot();
    await change('pause',1);
    await rejectOld();
    assert.equal(current().state,'paused');
    assert.equal(works().length,0);
    await change('resume',2);
    snapshot();
    await fs.writeFile(dir+'/input.txt','synthetic');
    tick();
    await until(()=>current().progress.state==='delivered',()=>JSON.stringify(current()));
    await rejectOld();
    assert.equal(current().progress.state,'delivered');
    assert.equal(current().progress.last.work,works()[0].id);
    snapshot();
    await change('revoke',3);
    await rejectOld();
    assert.equal(current().state,'revoked');
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,2);
});

test('persistent R3: interruption between authority and SQLite commits locks dispatch and retains evidence',async t=>{
    const {f,ctx,request,mount,current,change,works,provider}=await waiting(t,1,undefined,false,180000,true);
    const store=f.core.commitments.store;
    const pair=f.core.remote.trustedHuman.admission.store;
    const original=store.prior(request.operationId),receipt=store.receipt(original);
    const sql=store.db.exec.bind(store.db);
    const before=pair.snapshot();
    const mock=t.mock.method(store.db,'exec',query=>{
        if(query==='COMMIT')throw Error('synthetic SQLite commit interruption');
        return sql(query);
    });
    await assert.rejects(change('pause',1));
    mock.mock.restore();
    assert.equal(current().state,'accepted');
    assert.deepEqual(store.receipt(original),receipt);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM commands').get().n,1);
    assert.throws(()=>pair.snapshot(),{code:'TRUSTED_CLIENT_RECOVERY_LOCKDOWN'});
    assert.throws(()=>f.core.commitments.progress.check(current()));
    const registry=ctx.VCP_CORE_R3_HOME+'/signers/authority.json';
    const evidence=await fs.readFile(registry);
    assert.equal(JSON.parse(evidence).epoch,before.epoch+1);
    assert.ok(await fs.stat(ctx.VCP_CORE_R3_HOME+'/signers/authority.lock'));
    await f.restart();
    assert.throws(mount,{code:'TRUSTED_CLIENT_RECOVERY_LOCKDOWN'});
    assert(!f.core.commitments);
    assert.deepEqual(await fs.readFile(registry),evidence);
    assert.equal(works().length,0);
    assert.equal(provider.calls.length,1);
});


test('cloud R3: only the provisioned device and owner can sign, native restart needs no online signer',async t=>{
    const {f,ctx,a,c,control,send,transport,dir,request,mount,current,works,tick}=await waiting(t,1,undefined,false,180000,'cloud');
    const other=await f.pair('desktop',['read','execute']);
    const headers={authorization:'Bearer '+other.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const denied=await f.request('/core/api/human-client/sessions/challenge',{headers,body:{}});
    assert.equal((await denied.json()).error.code,'TRUSTED_CLIENT_NOT_PROVISIONED');
    const wrongOrigin=await f.request('/core/api/human-client/sessions/challenge',{
        headers:{...headers,origin:'https://example.invalid'},body:{}});
    assert.equal((await wrongOrigin.json()).error.code,'ORIGIN_REJECTED');
    const {session}=await transport.authenticate();
    const body={sessionId:session.sessionId,request};
    const res=await f.request('/core/api/personal/'+a.key+'/responsibilities',{headers,body});
    assert.equal((await res.json()).error.code,'RESPONSIBILITY_FORBIDDEN');
    await assert.rejects(control(c,{...request,messageId:await send(c,'等资料到齐。'),operationId:randomUUID()}),
        {code:'RESPONSIBILITY_FORBIDDEN'});
    await f.restart();
    for(const changed of [{VCP_CORE_R3_DEVICE_ID:other.deviceId},{VCP_CORE_R3_NATIVE_OWNER:'someoneElse'}]){
        assert.throws(()=>attach(f.core,f.endpoint,{...ctx,...changed}),{code:'COMMITMENT_BINDING_CHANGED'});
        assert(!f.core.remote.trustedHuman);
    }
    mount();
    await fs.writeFile(dir+'/ready.txt','合成资料');
    tick();
    await wait(()=>current().progress.state==='delivered','delivery without renewed login');
    assert.equal(works().length,1);
    const reopened=await transport.authenticate();
    assert.equal(reopened.session.clientEnrollmentId,session.clientEnrollmentId);
    await transport.revoke(reopened.session.sessionId);
    const health=require(BOX+'/modules/commitments/health').readHealth(f.core,ctx.VCP_CORE_R3_FINGERPRINT);
    assert.equal(health.authority,'revoked');
    await assert.rejects(transport.enroll(),{code:'TRUSTED_CLIENT_NOT_PROVISIONED'});
});

test('cloud R3: native device revocation blocks a signed grant across restart',async t=>{
    const {f,ctx,desktop,transport,dir,mount,current,works,provider}=await waiting(t,1,undefined,false,180000,'cloud');
    const {administer}=require(BOX+'/core/pairDevice');
    const env={VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint};
    assert.equal(administer(env,['revoke',desktop.deviceId]).revoked,true);
    await assert.rejects(transport.authenticate(),{code:'PAIR_REQUIRED'});
    assert.throws(()=>f.core.commitments.progress.check(current()),{code:'R3_FENCED'});
    await f.restart();
    await fs.writeFile(dir+'/ready.txt','合成资料');
    mount();
    await wait(()=>current().progress.state==='blocked','device no longer active');
    const health=require(BOX+'/modules/commitments/health').readHealth(f.core,ctx.VCP_CORE_R3_FINGERPRINT);
    assert.equal(health.authority,'device-inactive');
    assert.equal(health.responsibilities.blocked,1);
    assert.equal(works().length,0);
    assert.equal(provider.calls.length,1);
});

test('cloud R3: device revocation between model dispatch and reply prevents late delivery',async t=>{
    const {f,desktop,provider,dir,tick,works,a,mobile}=await waiting(t,1,undefined,false,180000,'cloud');
    const {administer}=require(BOX+'/core/pairDevice');
    const env={VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint};
    let reply;
    provider.setReply((_body,res)=>{reply=()=>res.end(JSON.stringify({
        choices:[{message:{role:'assistant',content:'late cloud reply'},finish_reason:'stop'}]}));});
    await fs.writeFile(dir+'/arrival.txt','合成资料');
    tick();
    await wait(()=>!!reply,'model dispatched');
    assert.equal(administer(env,['revoke',desktop.deviceId]).revoked,true);
    reply();
    await wait(()=>works()[0]?.status==='review_required','late reply fenced');
    assert.equal((await mobile.call(a.route+'/messages')).messages.length,2);
    assert.equal(works().length,1);
});

require('./fixtures/r3Delivery.cjs')({setup,forgeSpace,scripted,until,decision});
test.after(async()=>{
    await require.cache[BOX+'/Plugin.js']?.exports.toolApprovalManager?.shutdown();
    require.cache[BOX+'/modules/toolCallRecordStore.js']?.exports.shutdown();
});

test('R3 signed workspace routes preserve the native Chinese reviewer label', async t=>{
    const {provider,f,a,send,control}=await setup(t,true,'独立复核-二');
    const {root,cmd}=await forgeSpace(t,f);
    const operationId=randomUUID();
    const messageId=await send(a,'请接手一次性检查。');
    await fs.writeFile(root+'/sample.md','synthetic alpha');
    scripted(provider,[cmd('ReadCode',{path:'sample.md'}),'alpha [E1]',
        JSON.stringify({decision:'pass',reason:'确认',basis:['E1']})]);
    await control(a,{kind:'accept',operationId,expected:0,messageId,
        native:{access:'read',watch:false,until:Date.now()+90000}});
    const current=()=>f.core.commitments.store.get('nobao',operationId).progress;
    await wait(()=>current().state==='delivered','reviewed delivery');
    assert.equal(current().policy.review.model,'独立复核-二');
    assert.equal(provider.calls.at(-1).model,'独立复核-二');
});

for(const limit of [0,2])test('signed research honors native correction allowance '+limit+' and quotes examples without dispatch',async t=>{
    const {provider,f,a,control,send}=await setup(t,true);
    researchFixture(t,f);
    f.core.runner.chat.config.maxProtocolCorrectionRetries=limit;
    const messageId=await send(a,'核对原件并引用示例。'),id=randomUUID();
    const read=path=>requestTool('Read',{path});
    const malformed=path=>read(path).replace('<<<[END_TOOL_REQUEST]>>>','line:invalid\n<<<[END_TOOL_REQUEST]>>>');
    scripted(provider,[malformed('alpha.js'),read('alpha.js'),malformed('beta.md'),read('beta.md'),
        '已查看两份原件。示例\n```text\n'+read('alpha.js')+'\n```']);
    await control(a,{kind:'accept',operationId:id,expected:0,messageId,research:{until:Date.now()+120000}});
    const current=()=>f.core.commitments.store.get('nobao',id).progress;
    await wait(()=>['delivered','unknown','blocked'].includes(current().state),'signed correction');
    assert.equal(provider.calls.length,limit?6:2);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,limit);
    if(limit){
        assert.equal(current().state,'delivered');
        assert.match(provider.calls.at(-2).messages.at(-1).content,/系统纠错提示/);
        assert.deepEqual(current().last.refs.map(r=>r.name),['alpha.js','beta.md']);
    }else assert.equal(current().last,undefined);
});

test('native delegation: FC and ToolQuery share a read-only catalog, help cannot count as evidence',async t=>{
    const {provider,f,a,send,control}=await setup(t,true,'review-model');
    const {root,cmd}=await forgeSpace(t,f);
    const manager=f.core.runner.chat.config.pluginManager;
    const query=require(BOX+'/Plugin/ToolQuery');
    query.initialize({},{pluginManager:manager});
    manager.plugins.set('ToolQuery',JSON.parse(await fs.readFile(BOX+'/Plugin/ToolQuery/plugin-manifest.json.block')));
    manager.serviceModules.set('ToolQuery',{module:query});
    t.after(()=>{manager.plugins.delete('ToolQuery');manager.serviceModules.delete('ToolQuery');});
    await fs.writeFile(root+'/value.cjs','module.exports=836;');
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',
        systemPrompt:'{{InfCatalog}} {{VCPToolCallFormat}} {{VCPDynamicTools}}'}},()=>{});
    const rules=f.core.local.ruleAuthoring;
    rules.ensureDeployed();
    rules.apply({action:'override',base:rules.snapshot(true).base,owner:{type:'agent',id:'nobao'},
        key:'official:builtin_hosted_native_fc',value:true},()=>{});
    const messageId=await send(a,'读取 value.cjs。'),operationId=randomUUID();
    const before=provider.calls.length;
    const help=requestTool('full',{targetTool:'ProjectForge'}).replace('R3Source','ToolQuery');
    scripted(provider,[help,cmd('ReadCode',{path:'value.cjs'}),'读到 836 [E1]',decision('pass','已核实','none',['E1'])]);
    await control(a,{kind:'accept',messageId,operationId,expected:0,native:{access:'read',watch:false,until:Date.now()+90000}});
    const current=()=>f.core.commitments.store.get('nobao',operationId).progress;
    await until(()=>['delivered','blocked','unknown','invalidReview'].includes(current().state));
    const [first,next]=provider.calls.slice(before);
    assert.equal(first.tools[0].function.name,'vcptools');
    assert.doesNotMatch(JSON.stringify(first.messages),/只能使用 VCP 文本协议|EditCode|RunExperiment|CreateFile|\{\{InfCatalog/);
    const answer=JSON.stringify(next.messages.slice(first.messages.length));
    assert.match(answer,/ReadCode/);
    assert.doesNotMatch(answer,/EditCode|RunExperiment|CreateFile/);
    assert.equal(current().state,'delivered');
    assert.deepEqual(current().last.refs.map(r=>r.name.split('#')[0]),['ProjectForge']);
});

for(const field of ['lab','build'])test('integrated reference: '+field+' change fences an admitted responsibility without replacing it',async t=>{
    const {a,control,f,intent,provider,service,id,root,code,read}=await (field==='lab'?labFixture(t):buildFixture(t));
    let answer;
    provider.setReply((body,res)=>{
        answer=()=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:read}}]}));
    });
    await control(a,intent);
    await wait(()=>!!answer,'signed turn in flight');
    const engine=f.core.commitments.progress;
    const record=()=>f.core.commitments.store.get('nobao',id);
    const before=record().progress;
    const hash=service[field];
    try{
        assert.equal(before.policy[field],hash);
        assert.ok(engine.check(record()).topic);
        service[field]=createHash('sha256').update('changed fixture '+field).digest('hex');
        assert.throws(()=>engine.check(record()),{code:'R3_REFERENCE_CHANGED'});
        answer();
        await wait(()=>['blocked','unknown'].includes(record().progress.state),'changed signed scope held');
        const after=record().progress;
        assert.equal(after.grant,before.grant);
        assert.equal(after.policy[field],hash);
        assert.equal(await fs.readFile(root+'/fee.cjs','utf8'),code);
        assert.ok(!after.last);
    }finally{service[field]=hash;}
});
