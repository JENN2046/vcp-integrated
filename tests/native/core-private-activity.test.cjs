'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {BOX,wait}=require('./fixtures/coreSingleHarness.cjs');
const {setup}=require('./fixtures/commitmentSession.cjs');
const {readHealth}=require(BOX+'/modules/commitments/health');
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
test.after(async()=>{
    await require(BOX+'/Plugin').toolApprovalManager.shutdown();
    require(BOX+'/modules/toolCallRecordStore').shutdown();
});
async function scenario(t,answers){
    const env=await setup(t,true,undefined,false,true);
    const {f,provider,a,control,ctx,mount}=env;
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',systemPrompt:'Synthetic isolated owner.'}},()=>{});
    const pm=f.core.runner.chat.config.pluginManager;
    pm.plugins.set('R3Source',JSON.parse(fs.readFileSync(BOX+'/Plugin/R3Source/plugin-manifest.json.block')));
    pm.serviceModules.set('R3Source',{module:require(BOX+'/Plugin/R3Source/index.cjs')});
    t.after(()=>{pm.plugins.delete('R3Source');pm.serviceModules.delete('R3Source');});
    provider.setReply((_body,res)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:answers.shift()||'Unexpected'}}]})));
    ctx.VCP_CORE_R3_NATIVE_OWNER='nobao';
    ctx.VCP_CORE_R3_NATIVE_SPACE=ctx.VCP_CORE_R3_HOME;
    ctx.VCP_CORE_R3_REVIEW_MODEL='review';
    const item=()=>f.core.commitments.progress.activity.get('nobao');
    const works=()=>f.core.store.db.prepare("SELECT * FROM works WHERE principal GLOB 'r3:activity:*'").all();
    const health=()=>readHealth(f.core,ctx.VCP_CORE_R3_FINGERPRINT);
    const restart=async()=>{await f.restart();mount();};
    const command=(kind,args={})=>({kind,operationId:randomUUID(),expected:item()?.version||0,
        ...(kind!=='activityGrant'&&{id:item().id}),...args});
    const grant=(delay=850)=>command('activityGrant',{until:Date.now()+90000,at:delay?Date.now()+delay:null});
    const act=request=>control(a,request);
    return {...env,item,works,health,restart,command,grant,act};
}
const read=id=>'<<<[TOOL_REQUEST]>>>\ntool_name:「始」R3Source「末」,\ncommand:「始」Read「末」,\npath:「始」'+id+'「末」\n<<<[END_TOOL_REQUEST]>>>';
const quiet='{"choice":"quiet"}';
test('private scoped native tool and terminal receipt never persist a title, return or draft',async t=>{
    const marker='EPHEMERAL_'+randomUUID().replaceAll('-','');
    const {f,provider,a,c,act,state,grant,item,works,events,health,restart}=await scenario(t,[read('R1'),JSON.stringify({choice:'done',note:marker})]);
    const req=grant();
    await act(req);
    fs.writeFileSync(item().policy.directory+'/'+marker+'.txt','material-'+marker);
    assert.equal(health().backgroundUntil,req.until);
    assert.equal((await state(c)).activity,undefined);
    await restart();
    await wait(()=>item().last||item().outcome,'settled');
    const [w]=works();
    console.log('private turn',item().outcome,w?.status,w?.error_code,provider.calls.length);
    assert.equal(item().outcome,'done');
    assert.equal(w.user_message_id,null);
    assert.equal(w.reply_message_id,null);
    assert.equal(provider.calls.length,2);
    assert.ok(JSON.stringify(provider.calls[1]).includes('material-'+marker));
    const rows=f.core.store.db.prepare('SELECT * FROM work_invocations WHERE work_id=?').all(w.id);
    assert.equal(rows.length,1);
    assert.equal(rows[0].result_json,null);
    assert.equal(rows[0].status,'returned');
    assert.equal(health().backgroundUntil,undefined);
    await restart();
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM messages').get().n,0);
    assert.ok(!JSON.stringify([events,await state(a),await state(c)]).includes(marker));
    for(const db of [f.core.store.db,f.core.commitments.store.db]){
        for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all())
            assert.ok(!JSON.stringify(db.prepare('SELECT * FROM "'+name+'"').all()).includes(marker),name);
    }
});
test('one signed opening, quiet survives reboots, renewal and pause, later independent window permits rest',async t=>{
    const {a,b,control,provider,act,grant,item,works,health,restart,command}=await scenario(t,[quiet,'{"choice":"rest","minutes":1}']);
    const req=grant();
    const result=await act(req);
    assert.deepEqual(await act(req),result);
    await assert.rejects(control(b,req));
    assert.equal(works().length,0);
    await wait(()=>item().outcome,'quiet');
    assert.equal(item().outcome,'quiet');
    assert.equal(health().backgroundUntil,undefined);
    await restart();await restart();
    await act(command('activityRenew',{until:req.until+90000}));
    await act(command('activityPause'));
    await act(command('activityResume'));
    await sleep(850);
    assert.equal(provider.calls.length,1);
    await act(command('activityWindow',{at:Date.now()+600}));
    await wait(()=>item().outcome==='rest','rest');
    assert.equal(health().backgroundUntil,req.until+90000);
    await restart();
    await act(command('activityRevoke'));
    assert.equal(health().backgroundUntil,undefined);
    assert.equal(works().length,2);
    assert.equal(provider.calls.length,2);
});
test('no opening or revoked grant cannot wake, modified scope cannot be signed and pairing alone is insufficient',async t=>{
    const {f,a,act,grant,provider,control,call,command,mobile,health,works,restart}=await scenario(t,[]);
    const req=grant(null);
    await assert.rejects(call(a,'responsibilities',{request:req}));
    await mobile.call(a.route+'/responsibilities',{request:req},403);
    await assert.rejects(control(a,req,async body=>{
        const r=await call(a,'responsibilities',body);
        r.decision.policy.contact=true;
        return r;
    }));
    await act(req);
    assert.equal(health().backgroundUntil,undefined);
    await restart();
    await act(command('activityWindow',{at:Date.now()+700}));
    await act(command('activityRevoke'));
    await restart();
    await sleep(800);
    assert.equal(works().length+provider.calls.length,0);
    assert.equal(health().backgroundUntil,undefined);
});
test('recover settled choice after R3 interruption, even across pause',async t=>{
    const {f,act,grant,item,works,provider,restart,command}=await scenario(t,[quiet]);
    const engine=f.core.commitments.progress;
    const tick=engine.activity.tick.bind(engine.activity);
    t.mock.method(engine.activity,'tick',()=>{
        tick();
        if(item()?.pending)engine.activity.tick=()=>{};
    });
    await act(grant(450));
    await wait(()=>works()[0]?.status==='completed','Core settlement');
    assert.ok(item().pending && !item().last);
    await act(command('activityPause'));
    await restart();
    await wait(()=>item().last,'recover by key');
    assert.equal(item().outcome,'quiet');
    assert.equal(item().state,'paused');
    await restart();
    assert.equal(provider.calls.length,1);
});
test('scope and malformed result failures do not assert quiet or retry on restart',async t=>{
    const marker='NOT_RETAINED_'+randomUUID();
    const {f,act,grant,item,works,provider,restart,command}=await scenario(t,['我休息了 '+marker,read('R2')]);
    await act(grant(400));
    await wait(()=>item().last,'invalid');
    assert.equal(item().outcome,'failed');
    const id=item().last.work;
    assert.ok(!f.core.store.privateOutput(f.core.store.work(id)).content.includes(marker));
    await act(command('activityWindow',{at:Date.now()+500}));
    fs.writeFileSync(item().policy.directory+'/'+marker+'.md',marker);
    await wait(()=>!item().event,'tool failure');
    assert.notEqual(item().outcome,'quiet');
    assert.ok(!JSON.stringify(works()).includes(marker));
    const n=provider.calls.length;
    await restart();await sleep(800);
    assert.equal(provider.calls.length,n);
    assert.equal(works().length,2);
});
test('revocation after staging protects body-free draft and never publishes or repeats',async t=>{
    const marker='FENCE_'+randomUUID();
    const {f,act,grant,works,provider,restart,command,health}=await scenario(t,[JSON.stringify({choice:'quiet',note:marker})]);
    const store=f.core.store;
    const finish=store.finish.bind(store);
    t.mock.method(store,'finish',id=>{if(store.work(id)?.principal.startsWith('r3:activity:'))throw Error('cut');return finish(id);});
    await act(grant(450));
    await wait(()=>works()[0]?.pending_final_json,'draft');
    const [w]=works();
    assert.ok(!w.pending_final_json.includes(marker));
    await act(command('activityRevoke'));
    await restart();
    const receipt=f.core.store.commandReceipt(w.principal,'fenced_draft_'+w.id);
    assert.ok(receipt && !receipt.result_json.includes(marker));
    assert.equal(health().backgroundUntil,undefined);
    assert.equal(works()[0].reply_message_id,null);
    assert.equal(provider.calls.length,1);
});
test('unconsumed grant survives model mismatch and lost admission, no new choice on model change after consumption',async t=>{
    const {f,act,grant,item,restart,works,provider,health}=await scenario(t,[quiet]);
    const switchModel=model=>{
        const row=f.core.local.ownerRecord('agent','nobao');
        return f.core.local.defineAgent('nobao',{config:{name:'Nobao',systemPrompt:'Synthetic isolated owner.',model},version:row.version},()=>{});
    };
    await act(grant(500));
    const original=item().event.key;
    await switchModel('other');
    await wait(()=>item().outcome==='blocked','ineligible model');
    assert.equal(item().event.key,original);
    assert.equal(health().backgroundUntil,undefined);
    assert.equal(works().length,0);
    await switchModel('synthetic');
    await restart();
    const admit=f.core.store.admit.bind(f.core.store);
    let lost=false;
    t.mock.method(f.core.store,'admit',(...args)=>{admit(...args);lost=true;throw Error('lost admission');});
    await wait(()=>item().last,'recover original');
    assert.ok(lost);
    assert.equal(item().last.key,original);
    await switchModel('other');
    await restart();
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,1);
});
test('a rest beyond this grant defers until renewal, never turns into a fresh choice',async t=>{
    const {a,state,act,grant,item,command,health,provider}=await scenario(t,['{"choice":"rest","minutes":5}']);
    await act(grant(400));
    await wait(()=>item().outcome,'rest');
    const event=item().event;
    assert.equal((await state(a)).activity.needsRenewal,true);
    assert.equal(health().backgroundUntil,undefined);
    await act(command('activityRenew',{until:event.at+60000}));
    assert.deepEqual(item().event,event);
    assert.equal(health().backgroundUntil,event.at+60000);
    assert.equal(provider.calls.length,1);
});
test('a temporary read losing filesystem access cannot expose its title in native diagnostics',async t=>{
    const marker='PRIVATE_'+randomUUID().replaceAll('-','');
    const {provider,act,grant,item,works,restart,events}=await scenario(t,[]);
    await act(grant(650));
    const src=item().policy.directory+'/'+marker+'.md';
    fs.writeFileSync(src,'ephemeral-'+marker,{mode:0o600});
    const log=[];
    for(const level of ['error','log','warn'])t.mock.method(console,level,(...args)=>log.push(require('node:util').format(...args)));
    provider.setReply((body,res)=>{
        fs.chmodSync(src,0);
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:read('R1')}}]}));
    });
    try{await wait(()=>item().outcome,'lookup failure');}
    finally{fs.chmodSync(src,0o600);}
    assert.ok(log.some(line=>line.includes('ACTIVITY_SOURCE_UNAVAILABLE')));
    assert.ok(!log.some(line=>line.includes(marker)));
    assert.ok(!JSON.stringify([events,works(),item()]).includes(marker));
    assert.notEqual(item().outcome,'quiet');
    const contexts=require(BOX+'/modules/finalContextStore');
    for(const {id} of contexts.listFinalContexts())assert.ok(!JSON.stringify(contexts.getFinalContextById(id)).includes(marker));
    const n=provider.calls.length;
    await restart();await sleep(800);
    assert.equal(provider.calls.length,n);
});
