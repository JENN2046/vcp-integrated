'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {BOX,wait}=require('./fixtures/coreSingleHarness.cjs');
const {setup,aliasOwner}=require('./fixtures/commitmentSession.cjs');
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
    const works=()=>f.core.store.db.prepare("SELECT * FROM works WHERE principal GLOB 'r3:activity:*' ORDER BY created_at,rowid").all();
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
    const sourceCall=t.mock.method(require(BOX+'/Plugin/R3Source/index.cjs'),'processToolCall');
    const log=[];
    for(const level of ['error','log','warn'])t.mock.method(console,level,(...args)=>log.push(require('node:util').format(...args)));
    provider.setReply((body,res)=>{
        fs.chmodSync(src,0);
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:read('R1')}}]}));
    });
    try{await wait(()=>item().outcome,'lookup failure');}
    finally{fs.chmodSync(src,0o600);}
    // The native caller gets the precise reason. Ordinary logs get only safe execution metadata.
    assert.equal(sourceCall.mock.callCount(),1);
    await assert.rejects(sourceCall.mock.calls[0].result,{code:'ACTIVITY_SOURCE_UNAVAILABLE',message:'ACTIVITY_SOURCE_UNAVAILABLE'});
    assert.ok(log.some(line=>line.includes('tool=R3Source stage=execute code=TOOL_EXECUTION_FAILED')));
    assert.ok(!log.some(line=>line.includes('ACTIVITY_SOURCE_UNAVAILABLE')));
    assert.ok(!log.some(line=>line.includes(marker)));
    assert.ok(!JSON.stringify([events,works(),item()]).includes(marker));
    assert.notEqual(item().outcome,'quiet');
    const contexts=require(BOX+'/modules/finalContextStore');
    for(const {id} of contexts.listFinalContexts())assert.ok(!JSON.stringify(contexts.getFinalContextById(id)).includes(marker));
    const n=provider.calls.length;
    await restart();await sleep(800);
    assert.equal(provider.calls.length,n);
});

test('restoring the signed model resumes only an unconsumed opening without restarting Core',async t=>{
    const {f,a,c,state,act,grant,item,command,provider,works,health}=await scenario(t,[quiet]);
    const setModel=model=>f.core.local.defineAgent('nobao',{config:{name:'Nobao',model,systemPrompt:'Synthetic isolated owner.'},
        version:f.core.local.ownerRecord('agent','nobao').version},()=>{});
    await act(grant(650));
    const original=item().event.key;
    await setModel('offline');
    await wait(()=>item().outcome==='blocked','preflight blocked');
    const status=(await state(a)).activity;
    assert.equal(status.modelMismatch,true);
    assert.equal(status.waiting,false);
    assert.equal((await state(c)).activity,undefined);
    await setModel('another');
    await sleep(150);
    assert.equal(provider.calls.length,0);
    assert.equal(health().backgroundUntil,undefined);
    await setModel('synthetic');
    await wait(()=>item().outcome==='quiet','restored original signed channel');
    assert.equal(item().last.key,original);
    assert.equal((await state(a)).activity.modelMismatch,undefined);
    assert.equal(works().length,1);
    await setModel('offline');await setModel('synthetic');
    await sleep(850);
    assert.equal(provider.calls.length,1);
    await act(command('activityWindow',{at:Date.now()+650}));
    await setModel('offline');
    await wait(()=>item().outcome==='blocked','second preflight');
    await act(command('activityRevoke'));
    await setModel('synthetic');
    await sleep(850);
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,1);
});


test('a personal rest survives Core restart and returns once on the original clock',
    {skip:process.env.R3_TEST_WALL_CLOCK!=='1',timeout:100000},async t=>{
    const {f,act,grant,item,provider,works,restart,health}=await scenario(t,[
        '{"choice":"rest","minutes":1}',read('R1'),quiet]);
    await act(grant(650));
    await wait(()=>item().outcome==='rest','personal rest');
    const {event,last,policy}=item();
    assert.equal(event.at-last.at,60000);
    const marker='PUBLIC_TEST_'+randomUUID();
    fs.writeFileSync(policy.directory+'/sample.md',marker);
    await restart();
    assert.equal(health().backgroundUntil,policy.until);
    assert.equal(item().event.key,event.key);
    assert.equal(works().length,1);
    await sleep(Math.max(0,event.at-Date.now()-500));
    assert.equal(provider.calls.length,1);
    await wait(()=>item().outcome==='quiet','self-scheduled return');
    assert.equal(works().length,2);
    assert.equal(item().last.key,event.key);
    assert.equal(provider.calls.length,3);
    const packet=JSON.parse(provider.calls[1].messages[0].content.split('\n').at(-1));
    assert.equal(packet.trigger,'rest');
    assert.equal(packet.previous,'rest');
    assert.equal(Date.parse(packet.previousAt),last.at);
    assert.equal(Date.parse(packet.scheduledFor),event.at);
    assert.ok(Date.parse(packet.now)>=event.at);
    assert.ok(JSON.stringify(provider.calls[2]).includes(marker));
    assert.equal(health().backgroundUntil,undefined);
    await restart();await sleep(850);
    assert.equal(provider.calls.length,3);
    assert.equal(works().length,2);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM messages').get().n,0);
    assert.ok(!JSON.stringify([works(),item()]).includes(marker));
});

test('a newly signed personal opening uses the native persona once, keeping the original read scope',async t=>{
    const env=await scenario(t,[read('R1'),quiet]);
    const {alias,marker}=await aliasOwner(t,env);
    const {act,grant,item,works,provider,health,restart}=env;
    await act(grant(1100));
    const original=item();
    assert.equal(original.policy.persona.alias,alias);
    assert.equal(original.policy.contact,false);
    assert.equal(original.policy.retention,'choice-only');
    assert.equal(original.policy.tool,'R3Source');
    assert.deepEqual(original.policy.access,'read');
    fs.writeFileSync(original.policy.directory+'/sample.md','Synthetic read.');
    await restart();
    await wait(()=>item().outcome==='quiet','alias settled');
    assert.ok(provider.calls[0].messages[0].content.startsWith(marker+'\n'));
    assert.equal(works().length,1);
    assert.equal(works()[0].user_message_id,null);
    assert.ok(!JSON.stringify([item(),works()]).includes(marker));
    assert.equal(health().backgroundUntil,undefined);
    await restart();await sleep(400);
    assert.equal(provider.calls.length,2);
});
test('a desktop-persona grant cannot acquire a native alias after signing',async t=>{
    const env=await scenario(t,[quiet]);
    await env.act(env.grant(850));
    assert.equal(env.item().policy.persona,undefined);
    await aliasOwner(t,env);
    await wait(()=>env.item().outcome==='blocked','original scope only');
    assert.equal(env.provider.calls.length,0);
    assert.equal(env.works().length,0);
    await env.act(env.command('activityRevoke'));
});
test('a changed native snapshot cannot reach the model on an older signed opening',async t=>{
    const env=await scenario(t,[quiet]);
    const {replace}=await aliasOwner(t,env);
    await env.act(env.grant(650));
    replace('Changed synthetic text');
    await wait(()=>env.item().outcome,'changed snapshot');
    assert.notEqual(env.item().outcome,'quiet');
    assert.equal(env.provider.calls.length,0);
    assert.equal(env.works().filter(w=>w.dispatched).length,0);
    await env.act(env.command('activityRevoke'));
});
test('direct personal model IDs may contain Han characters, without redirect or automatic fallback',async t=>{
    const env=await scenario(t,[quiet]);
    const {f,act,grant,item,provider}=env;
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'合成模型-1',systemPrompt:'Synthetic owner.'},
        version:f.core.local.ownerRecord('agent','nobao').version},()=>{});
    await act(grant(550));
    await wait(()=>item().outcome==='quiet','direct model');
    assert.equal(provider.calls[0].model,'合成模型-1');
});


test('a native persona change cannot change the owner or quietly enlarge the approval',async t=>{
    const env=await scenario(t,[quiet]);
    const {alias,marker}=await aliasOwner(t,env);
    const {a,call,control,act,grant,provider,works,item,command}=env;
    const req=grant(null);
    await assert.rejects(control(a,req,async body=>{
        const r=await call(a,'responsibilities',body);
        r.decision.policy.persona.contact=true;
        return r;
    }));
    await act(req);
    const current=env.f.core.local.ownerRecord('agent','nobao');
    await env.f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',systemPrompt:marker},
        version:current.version},()=>{});
    assert.equal(item().policy.persona.alias,alias);
    await assert.rejects(act(command('activityWindow',{at:Date.now()+500})));
    assert.equal(provider.calls.length,0);
    assert.equal(works().length,0);
    await act(command('activityRevoke'));
});
test('desktop validates native persona fields and exact model labels without credential or control characters',()=>{
    const {decision,explain}=require('../../apps/desktop/modules/services/trustedConversation/activity.cjs');
    const id=randomUUID(),until=Date.now()+90000;
    const r={kind:'activityGrant',operationId:id,expected:0,until,at:null};
    const d={domain:randomUUID(),policy:{model:'中文/合成-1',endpoint:'http://127.0.0.1/v1/chat/completions',
        directory:'/test/inbox/'+id,until,persona:{alias:'合成角色',snapshot:'f'.repeat(64)}}};
    const ok=decision({owner:'nobao'},r,d);
    assert.equal(ok.policy.model,d.policy.model);
    assert.match(explain(ok).join('\n'),/合成角色/);
    for(const model of ['x\nrole','x\u202e','x\u200b','x\ufe00',{},'a'.repeat(129),'','test?key=1','a b']){
        assert.throws(()=>decision({},r,{...d,policy:{...d.policy,model}}));
    }
    for(const persona of [{alias:'x\n',snapshot:'a'.repeat(64)},{alias:'alias',snapshot:'x'},null]){
        assert.throws(()=>decision({},r,{...d,policy:{...d.policy,persona}}));
    }
});

async function memoryScenario(t,answers,personalMemory={nobao:'own',someoneElse:'other'}){
    const env=await scenario(t,answers);
    const {f}=env;
    const notes=require('node:path').join(f.root,'synthetic-diaries');
    fs.mkdirSync(notes,{mode:0o700});
    for(const name of ['own','other','shared'])fs.mkdirSync(notes+'/'+name,{mode:0o700});
    const grantFile=f.directory+'/native-capability-grants.json';
    const grantMemory=(bindings,version=3)=>{
        fs.writeFileSync(grantFile+'.new',JSON.stringify({version,workspace:f.workspace,
            agents:{nobao:{diaries:['shared','other']}},personalMemory:bindings}),{mode:0o600});
        fs.renameSync(grantFile+'.new',grantFile);
    };
    grantMemory(personalMemory);
    const pm=f.core.runner.chat.config.pluginManager;
    const rag=require(BOX+'/Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
    const processor=rag.directDiaryTextProcessor;
    const previous=processor.dailyNoteRootPath;
    processor.dailyNoteRootPath=notes;
    pm.plugins.set('RAGDiaryPlugin',{name:'RAGDiaryPlugin'});
    pm.messagePreprocessors.set('RAGDiaryPlugin',rag);
    t.after(()=>{
        processor.dailyNoteRootPath=previous;
        pm.messagePreprocessors.delete('RAGDiaryPlugin');pm.plugins.delete('RAGDiaryPlugin');
    });
    const offer=async()=> (await env.state(env.a)).activity.memoryOffer;
    const open=async()=>env.act({...env.grant(700),memory:await offer()});
    return {...env,notes,grantMemory,offer,open,processor,pm};
}
test('personal memory: signed owner reads current native diary on demand after restart, no shared or stale text',async t=>{
    const env=await memoryScenario(t,[read('M1'),quiet,read('M1'),quiet]);
    const {notes,offer,open,provider,item,works,restart,events,a,c,state,act,command,f}=env;
    const old='OLD_'+randomUUID(),fresh='FRESH_'+randomUUID(),denied='OTHER_'+randomUUID();
    const file=notes+'/own/private-title.md';
    fs.writeFileSync(file,old);
    for(const name of ['shared','other'])fs.writeFileSync(notes+'/'+name+'/private.md',denied);
    assert.match(await offer(),/^[0-9a-f]{64}$/);
    assert.equal((await state(c)).activity,undefined);
    await open();
    await wait(()=>item().outcome==='quiet','first memory');
    assert.equal(provider.calls.length,2);
    assert.ok(!JSON.stringify(provider.calls[0]).includes(old));
    assert.ok(JSON.stringify(provider.calls[1]).includes(old));
    fs.writeFileSync(file,fresh);
    await restart();
    await act(command('activityWindow',{at:Date.now()+600}));
    await wait(()=>item().outcome==='quiet','updated memory');
    assert.equal(provider.calls.length,4);
    assert.ok(JSON.stringify(provider.calls[3]).includes(fresh));
    assert.ok(!JSON.stringify(provider.calls.slice(2)).includes(old));
    assert.ok(!JSON.stringify(provider.calls).includes(denied));
    assert.ok(!JSON.stringify(provider.calls).includes('private-title'));
    assert.equal(works().length,2);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM messages').get().n,0);
    const visible=JSON.stringify([works(),item(),events,await state(a)]);
    for(const marker of [old,fresh,denied,'private-title']){
        assert.ok(!visible.includes(marker));
        for(const db of [f.core.store.db,f.core.commitments.store.db]){
            for(const {name} of db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all())
                assert.ok(!JSON.stringify(db.prepare('SELECT * FROM "'+name+'"').all()).includes(marker),name);
        }
    }
    await restart();await sleep(800);
    assert.equal(provider.calls.length,4);
});
test('personal memory: no v2 read list, disabled grant or foreign binding is a personal capability',async t=>{
    const env=await memoryScenario(t,[]);
    const {grantMemory,offer,act,grant}=env;
    const binding=await offer();
    assert.ok(binding);
    for (const [map,v] of [[{nobao:'own'},2],[{nobao:null},3],[{nobao:'other',someoneElse:'other'},3]]){
        grantMemory(map,v);
        assert.equal(await offer(),undefined);
        await assert.rejects(act({...grant(null),memory:binding}));
    }
    grantMemory({nobao:'other'});
    assert.notEqual(await offer(),binding);
    await assert.rejects(act({...grant(null),memory:binding}));
});
test('personal memory: ordinary opening never inherits memory through renewal or forged tool input',async t=>{
    const env=await memoryScenario(t,[read('M1'),quiet]);
    const {act,grant,item,notes,provider,command,offer}=env;
    const marker='LEGACY_'+randomUUID();
    fs.writeFileSync(notes+'/own/a.txt',marker);
    const originalOffer=await offer();
    const request=grant(null);
    await act(request);
    assert.equal(item().policy.memory,undefined);
    await assert.rejects(act({...request,memory:originalOffer}));
    await assert.rejects(act(command('activityRenew',{until:request.until+60000,memory:originalOffer})));
    await act(command('activityRenew',{until:request.until+60000}));
    await act(command('activityWindow',{at:Date.now()+550}));
    await wait(()=>item().outcome,'legacy');
    assert.ok(!JSON.stringify(provider.calls).includes(marker));
    assert.equal(provider.calls.length,1);
});


for(const change of ['revoke','replace','edit','disable','unlink','symlink','hardlink','oversize','foreign']){
    test('personal memory: '+change+' cannot deliver stale or foreign text',async t=>{
        const env=await memoryScenario(t,[read(change==='foreign'?'../other/secret.md':'M1'),quiet]);
        const {notes,processor,pm,grantMemory,provider,item,open,works,restart}=env;
        const file=notes+'/own/never-publish-title.md',other=notes+'/other/secret.md';
        const marker='RESTRICTED_'+randomUUID();
        fs.writeFileSync(other,marker);
        if(change==='symlink')fs.symlinkSync(other,file);
        else if(change==='hardlink')fs.linkSync(other,file);
        else fs.writeFileSync(file,marker+(change==='oversize'?'x'.repeat(49152):''));
        const readLatest=processor.readPersonalLatest.bind(processor);
        let calls=0;
        t.mock.method(processor,'readPersonalLatest',async()=>{
            const result=await readLatest();
            calls++;
            if(change==='revoke')grantMemory({nobao:null});
            if(change==='replace')grantMemory({nobao:'other'});
            if(change==='edit')fs.writeFileSync(file,'changed '+marker);
            if(change==='disable')pm.messagePreprocessors.delete('RAGDiaryPlugin');
            if(change==='unlink')fs.unlinkSync(file);
            return result;
        });
        await open();
        await wait(()=>item().outcome,'memory denied');
        if(['revoke','replace','edit','disable','unlink'].includes(change))assert.equal(calls,1);
        assert.ok(!JSON.stringify([provider.calls,works(),item()]).includes(marker));
        assert.ok(!JSON.stringify([provider.calls,works(),item()]).includes('never-publish-title'));
        const total=provider.calls.length;
        assert.equal(works().length,1);
        await restart();await sleep(150);
        assert.equal(provider.calls.length,total);
    });
}
test('personal memory: no automatic read or approval per note, and a renewed grant follows revocation',async t=>{
    const env=await memoryScenario(t,[quiet,read('M1'),quiet]);
    const {a,state,act,grantMemory,notes,open,provider,processor,command,item}=env;
    const marker='NO_READ_'+randomUUID();
    fs.writeFileSync(notes+'/own/test.txt',marker);
    const calls=t.mock.method(processor,'readPersonalLatest');
    await open();await wait(()=>item().outcome==='quiet','no read');
    assert.equal(calls.mock.callCount(),0);
    assert.equal((await state(a)).activity.memoryAvailable,true);
    await act(command('activityRenew',{until:item().policy.until+60000}));
    grantMemory({nobao:null});
    assert.equal((await state(a)).activity.memoryAvailable,false);
    await act(command('activityWindow',{at:Date.now()+550}));
    await wait(()=>item().outcome,'no new access');
    assert.equal(calls.mock.callCount(),0);
    assert.ok(!JSON.stringify(provider.calls).includes(marker));
    await act(command('activityRevoke'));
});


test('ordinary DailyNote recovers from an invalid command and accepts inferred personal creation without new grants',async t=>{
    const marker='NATIVE_NOTE_'+randomUUID();
    const tool=['<<<[TOOL_REQUEST]>>>','tool_name:「始」DailyNote「末」,','command:「始」CreateDailyNote「末」,',
        'Content:「始」'+marker+'「末」,','Tag:「始」synthetic「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
    const env=await memoryScenario(t,[tool.replace('CreateDailyNote','typo').replace('Content:','unused:'),tool,'Saved.'],{});
    const {notes,pm,send,a,provider}=env;
    const prev=process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH=notes;
    const dir=BOX+'/Plugin/DailyNote';
    const mod=require.resolve(dir+'/dailynote.js'),old=require.cache[mod];
    delete require.cache[mod];
    const daily=require(mod);
    daily.initialize();
    pm.plugins.set('DailyNote',JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')));
    pm.serviceModules.set('DailyNote',{module:daily});
    t.after(async()=>{
        pm.plugins.delete('DailyNote');pm.serviceModules.delete('DailyNote');
        await daily.shutdown();
        delete require.cache[mod];if(old)require.cache[mod]=old;
        if(prev===undefined)delete process.env.KNOWLEDGEBASE_ROOT_PATH;else process.env.KNOWLEDGEBASE_ROOT_PATH=prev;
    });
    await send(a,'Save the synthetic observation in your own diary.');
    assert.equal(provider.calls.length,3);
    assert.match(JSON.stringify(provider.calls[1]),/use create with content/);
    const folders=fs.readdirSync(notes).filter(n=>n.startsWith('owner-'));
    assert.equal(folders.length,1);
    const entries=fs.readdirSync(notes+'/'+folders[0]);
    assert.equal(entries.length,1);
    assert.ok(fs.readFileSync(notes+'/'+folders[0]+'/'+entries[0],'utf8').includes(marker));
});
test('personal memory: ordinary DailyNote creation and private recall share the same v3 owner without a second diary',async t=>{
    const marker='NATIVE_NOTE_'+randomUUID();
    const tool=['<<<[TOOL_REQUEST]>>>','tool_name:「始」DailyNote「末」,','command:「始」create「末」,',
        'Content:「始」'+marker+'「末」,','Tag:「始」synthetic「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
    const env=await memoryScenario(t,[tool,'Saved.',read('M1'),quiet],{});
    const {notes,pm,send,a,provider,item,open,restart,works}=env;
    const prev=process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH=notes;
    const dir=BOX+'/Plugin/DailyNote';
    const mod=require.resolve(dir+'/dailynote.js'),old=require.cache[mod];
    delete require.cache[mod];
    const daily=require(mod);
    daily.initialize();
    pm.plugins.set('DailyNote',JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')));
    pm.serviceModules.set('DailyNote',{module:daily});
    t.after(async()=>{
        pm.plugins.delete('DailyNote');pm.serviceModules.delete('DailyNote');
        await daily.shutdown();
        delete require.cache[mod];if(old)require.cache[mod]=old;
        if(prev===undefined)delete process.env.KNOWLEDGEBASE_ROOT_PATH;else process.env.KNOWLEDGEBASE_ROOT_PATH=prev;
    });
    await send(a,'Save the synthetic observation in your own diary.');
    const folders=fs.readdirSync(notes).filter(n=>n.startsWith('owner-'));
    assert.equal(folders.length,1);
    const dirPath=notes+'/'+folders[0];
    const noteNames=fs.readdirSync(dirPath);
    assert.equal(noteNames.length,1);
    const content=fs.readFileSync(dirPath+'/'+noteNames[0],'utf8');
    assert.ok(content.includes(marker) && content.includes('nobao'));
    await restart();
    await open();
    await wait(()=>item().outcome==='quiet','native note recalled');
    assert.ok(JSON.stringify(provider.calls.at(-1)).includes(marker));
    assert.ok(!JSON.stringify(provider.calls.at(-2)).includes(marker));
    assert.ok(!JSON.stringify([item(),works()]).includes(marker));
    assert.equal(works().length,1);
    assert.deepEqual(fs.readdirSync(dirPath),noteNames);
    assert.equal(fs.readFileSync(dirPath+'/'+noteNames[0],'utf8'),content);
});


test('personal memory: permission is checked again after tool return, before another model request',async t=>{
    const env=await memoryScenario(t,[read('M1'),quiet]);
    const {provider,notes,item,open,works,grantMemory}=env;
    const marker='BEFORE_SEND_'+randomUUID();
    fs.writeFileSync(notes+'/own/only.md',marker);
    const {PersonalTurn}=require(BOX+'/modules/commitments/personalTurn');
    const seal=PersonalTurn.prototype.seal;
    let attempted=false;
    t.mock.method(PersonalTurn.prototype,'seal',function(url,raw){
        if(raw.includes(marker)){
            attempted=true;
            grantMemory({nobao:null});
        }
        return seal.call(this,url,raw);
    });
    await open();
    await wait(()=>item().outcome,'dispatch check');
    assert.equal(attempted,true);
    assert.equal(provider.calls.length,1);
    assert.ok(!JSON.stringify([provider.calls,works(),item()]).includes(marker));
});
test('personal memory: desktop confirms the original read domain and refuses altered choices',async t=>{
    const env=await memoryScenario(t,[]);
    const {offer,grant,control,a,call,act,command,item}=env;
    const req={...grant(null),memory:await offer()};
    const {explain}=require('../../apps/desktop/modules/services/trustedConversation/activity.cjs');
    await assert.rejects(control(a,req,async body=>{
        const result=await call(a,'responsibilities',body);
        assert.match(explain(result.decision).join('\n'),/本人原生日记/);
        result.decision.policy.memory='0'.repeat(64);
        return result;
    }));
    assert.equal(item(),undefined);
    const accepted=await act(req);
    assert.deepEqual(await act(req),accepted);
    const {memory,...downgrade}=req;
    await assert.rejects(act(downgrade));
    await act(command('activityRevoke'));
});

const nativeCall=(tool_name,params)=>['<<<[TOOL_REQUEST]>>>',...Object.entries({tool_name,...params})
    .map(([k,v])=>k+':「始」'+v+'「末」, '),'<<<[END_TOOL_REQUEST]>>>'].join('\n');
async function ownerScenario(t,answers){
    const env=await memoryScenario(t,answers);
    const {notes,pm}=env;
    const prev=process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH=notes;
    const dir=BOX+'/Plugin/DailyNote';
    const mod=require.resolve(dir+'/dailynote.js'),old=require.cache[mod];
    delete require.cache[mod];
    const daily=require(mod);
    daily.initialize();
    pm.plugins.set('DailyNote',JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')));
    pm.serviceModules.set('DailyNote',{module:daily});
    t.after(async()=>{
        pm.plugins.delete('DailyNote');pm.serviceModules.delete('DailyNote');
        await daily.shutdown();
        delete require.cache[mod];if(old)require.cache[mod]=old;
        if(prev===undefined)delete process.env.KNOWLEDGEBASE_ROOT_PATH;else process.env.KNOWLEDGEBASE_ROOT_PATH=prev;
    });
    const manager=require(BOX+'/Plugin/DailyNoteManager/daily-note-manager.js');
    manager.initialize({});
    pm.plugins.set('DailyNoteManager',JSON.parse(fs.readFileSync(BOX+'/Plugin/DailyNoteManager/plugin-manifest.json.block')));
    pm.serviceModules.set('DailyNoteManager',{module:manager});
    t.after(async()=>{
        pm.plugins.delete('DailyNoteManager');pm.serviceModules.delete('DailyNoteManager');
        await manager.shutdown();
    });
    return {...env,start:()=>env.act({...env.grant(600),nativeOwner:true,until:8640000000000000})};
}
test('native owner: write and list personal diary through real services, no transcript or replay',async t=>{
    const marker='OWNER_'+randomUUID();
    const answers=[nativeCall('DailyNote',{command:'create',Content:marker,Tag:'synthetic'}),
        nativeCall('DailyNoteManager',{command:'list',startDate:'2000-01-01',endDate:'2099-12-31'}),quiet];
    const {start,item,works,provider,f,notes,restart,act,command}=await ownerScenario(t,answers);
    await start();
    await wait(()=>item().outcome,'owner finished');
    const rows=f.core.store.db.prepare('SELECT * FROM work_invocations WHERE work_id=?').all(works()[0].id);
    assert.equal(item().outcome,'quiet',JSON.stringify([works()[0].error_code,rows.map(r=>[r.plugin_name,r.status,r.error_code]),provider.calls.length]));
    assert.equal(rows.length,2);
    assert.ok(rows.every(r=>r.result_json===null && r.status==='returned'));
    assert.notEqual(rows[0].error_code,'TOOL_READ_RETURNED');
    const files=fs.readdirSync(notes+'/own');
    assert.equal(files.length,1);
    assert.ok(fs.readFileSync(notes+'/own/'+files[0],'utf8').includes(marker));
    assert.ok(JSON.stringify(provider.calls.at(-1).messages.at(-1)).includes(marker));
    assert.ok(!JSON.stringify([works(),item(),rows]).includes(marker));
    await restart();
    await act(command('activityPause'));
    await act(command('activityResume'));
    await act(command('activityRevoke'));
    assert.equal(works().length,1);
    assert.deepEqual(fs.readdirSync(notes+'/own'),files);
});
test('native owner: signed activity reads own formal history through TopicMemo',async t=>{
    const answers=['synthetic reply'];
    const {start,item,provider,send,a}=await ownerScenario(t,answers);
    const marker='HISTORY_'+randomUUID();
    await send(a,marker);
    answers.push(nativeCall('TopicMemo',{command:'GetTopicContent',topic_id:a.key}),quiet);
    await start();
    await wait(()=>item().outcome,'owner history');
    assert.equal(item().outcome,'quiet');
    assert.ok(JSON.stringify(provider.calls.at(-1).messages.at(-1)).includes(marker));
});
test('native owner: even readable foreign diaries cannot be written or borrowed',async t=>{
    const {start,item,notes,provider}=await ownerScenario(t,[nativeCall('DailyNote',{command:'create',folder:'other',Content:'foreign',Tag:'example'}),quiet]);
    await start();
    await wait(()=>item().outcome,'foreign denied');
    assert.deepEqual(fs.readdirSync(notes+'/other'),[]);
    assert.deepEqual(fs.readdirSync(notes+'/own'),[]);
    assert.equal(provider.calls.length,1);
});

test('native owner: DeepMemo searches own history while excluding a different owner',async t=>{
    const answers=['synthetic reply','synthetic reply'];
    const {start,item,provider,send,a,c}=await ownerScenario(t,answers);
    await send(a,'红外光谱 OWN_SIGNAL');
    await send(c,'红外光谱 OTHER_SIGNAL');
    answers.push(nativeCall('DeepMemo',{keyword:'红外光谱'}),quiet);
    await start();
    await wait(()=>item().outcome,'owner search');
    assert.equal(item().outcome,'quiet');
    const result=JSON.stringify(provider.calls.at(-1).messages.at(-1));
    assert.match(result,/OWN_SIGNAL/);
    assert.doesNotMatch(result,/OTHER_SIGNAL/);
});
test('native owner: organize personal notes with native archive',async t=>{
    const {start,item,notes,provider}=await ownerScenario(t,[nativeCall('DailyNoteManager',{command:'organize',
        urls:'own/2026-10-01.txt',Date:'2026-10-02',Content:'organized synthetic result',Tag:'test'}),quiet]);
    fs.writeFileSync(notes+'/own/2026-10-01.txt','synthetic original');
    await start();
    await wait(()=>item().outcome,'owner organize');
    assert.equal(item().outcome,'quiet');
    assert.ok(fs.existsSync(notes+'/own/已整理/2026-10-01.txt'),JSON.stringify(provider.calls.at(-1).messages.at(-1)).slice(-400));
    assert.ok(fs.readdirSync(notes+'/own').some(x=>x.endsWith('.txt') && fs.readFileSync(notes+'/own/'+x,'utf8').includes('organized synthetic result')));
});
test('native owner: read the bound project without desktop impersonation',async t=>{
    const {start,item,f,provider}=await ownerScenario(t,[nativeCall('ProjectForge',{command:'ReadCode',path:'sample.js'}),quiet]);

    const root=await fs.promises.mkdtemp(require('node:path').join(f.root,'space-'));
    f.core.commitments.progress.space=root;
    const manager=f.core.runner.chat.config.pluginManager;
    const prev={space:process.env.VCP_CORE_R3_NATIVE_SPACE,db:process.env.VCP_CORE_DATA_DIR};
    const owner=process.env.VCP_CORE_R3_NATIVE_OWNER;
    process.env.VCP_CORE_R3_NATIVE_OWNER='nobao';
    process.env.VCP_CORE_R3_NATIVE_SPACE=root;
    process.env.VCP_CORE_DATA_DIR=f.directory;
    const plugin=BOX+'/Plugin/ProjectForge';
    const service=require(plugin+'/index.cjs');
    manager.plugins.set('ProjectForge',JSON.parse(await fs.promises.readFile(plugin+'/plugin-manifest.json.block')));
    manager.serviceModules.set('ProjectForge',{module:service});
    t.after(async()=>{
        manager.plugins.delete('ProjectForge');manager.serviceModules.delete('ProjectForge');
        await service.shutdown();
        delete require.cache[require.resolve(plugin+'/index.cjs')];
        for(const [name,value] of [['VCP_CORE_R3_NATIVE_OWNER',owner],['VCP_CORE_R3_NATIVE_SPACE',prev.space],['VCP_CORE_DATA_DIR',prev.db]]){
            if(value===undefined)delete process.env[name];else process.env[name]=value;
        }
    });
    fs.writeFileSync(root+'/sample.js','module.exports="SYNTHETIC_PROJECT";');
    await start();
    await wait(()=>item().outcome,'owner project');
    // Windows cannot unlink the fixture database while the native service owns it.
    await service.shutdown();
    assert.equal(item().outcome,'quiet');
    assert.match(JSON.stringify(provider.calls.at(-1).messages.at(-1)),/SYNTHETIC_PROJECT/);
});

test('native owner: RAG latest remains optional and does not limit date-range recall',async t=>{
    const {notes,start,item,provider}=await ownerScenario(t,[read('M1'),nativeCall('DailyNoteManager',
        {command:'list',startDate:'2026-01-01',endDate:'2026-01-01'}),quiet]);
    fs.writeFileSync(notes+'/own/2026-01-01-12_00_00.txt','EARLIER_NOTE');
    fs.writeFileSync(notes+'/own/2026-02-01-12_00_00.txt','LATER_NOTE');
    const later=new Date(Date.now()+60000);
    fs.utimesSync(notes+'/own/2026-02-01-12_00_00.txt',later,later);
    await start();
    await wait(()=>item().outcome,'native range');
    assert.equal(item().outcome,'quiet');
    assert.match(JSON.stringify(provider.calls[1].messages.at(-1)),/LATER_NOTE/);
    assert.match(JSON.stringify(provider.calls[2].messages.at(-1)),/EARLIER_NOTE/);
});
test('native owner: loss of native ownership blocks next model dispatch',async t=>{
    const {notes,start,item,provider,grantMemory}=await ownerScenario(t,[nativeCall('DailyNoteManager',
        {command:'list',startDate:'2026-01-01',endDate:'2026-01-01'}),quiet]);
    const marker='BEFORE_REVOKE_'+randomUUID();
    fs.writeFileSync(notes+'/own/2026-01-01-12_00_00.txt',marker);
    const {PersonalTurn}=require(BOX+'/modules/commitments/personalTurn');
    const seal=PersonalTurn.prototype.seal;
    let revoked=false;
    t.mock.method(PersonalTurn.prototype,'seal',function(url,raw){
        if(raw.includes(marker)){grantMemory({nobao:null});revoked=true;}
        return seal.call(this,url,raw);
    });
    await start();
    await wait(()=>item().outcome,'owner revoked');
    assert.equal(revoked,true);
    assert.equal(provider.calls.length,1);
});
test('native owner: scope cannot be added to a replay, a renewal or a limited grant',async t=>{
    const {grant,act,command,item}=await scenario(t,[]);
    const original=grant(null);
    await act(original);
    await assert.rejects(act({...original,nativeOwner:true,until:8640000000000000}));
    await assert.rejects(act(command('activityRenew',{nativeOwner:true,until:8640000000000000})));
    assert.equal(item().policy.access,'read');
    await act(command('activityRevoke'));
    await assert.rejects(act({...grant(null),nativeOwner:true,until:Date.now()+31*86400000}));
    await assert.rejects(act({...grant(null),nativeOwner:true,memory:'f'.repeat(64)}));
    await act({...grant(null),nativeOwner:true});
    assert.equal(item().policy.access,'owner');
    assert.equal(item().policy.directory,undefined);
    assert.ok(item().policy.until<Date.now()+120000);
});

test('native owner: no second write after provider interruption and restart',async t=>{
    const {start,item,provider,notes,restart,works}=await ownerScenario(t,[]);
    provider.setReply((_body,res)=>{
        if(provider.calls.length>1)return res.destroy();
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',
            content:nativeCall('DailyNote',{command:'create',Content:'write once',Tag:'test'})}}]}));
    });
    await start();
    await wait(()=>item().outcome,'interrupted owner');
    assert.notEqual(item().outcome,'quiet');
    assert.equal(provider.calls.length,2);
    const before=fs.readdirSync(notes+'/own');
    assert.equal(before.length,1);
    await restart();await sleep(800);
    assert.equal(provider.calls.length,2);
    assert.equal(works().length,1);
    assert.deepEqual(fs.readdirSync(notes+'/own'),before);
});
test('native owner: native range list refuses linked foreign notes',async t=>{
    const {start,item,provider,notes}=await ownerScenario(t,[nativeCall('DailyNoteManager',
        {command:'list',startDate:'2026-01-01',endDate:'2026-01-03'}),quiet]);
    fs.writeFileSync(notes+'/other/source.txt','FOREIGN_MARKER');
    fs.linkSync(notes+'/other/source.txt',notes+'/own/2026-01-01-12_00_00.txt');
    fs.symlinkSync(notes+'/other/source.txt',notes+'/own/2026-01-02-12_00_00.txt');
    fs.writeFileSync(notes+'/own/2026-01-03-12_00_00.txt','VISIBLE_MARKER');
    await start();
    await wait(()=>item().outcome,'linked notes');
    const result=JSON.stringify(provider.calls.at(-1).messages.at(-1));
    assert.match(result,/VISIBLE_MARKER/);
    assert.doesNotMatch(result,/FOREIGN_MARKER/);
});

test('native owner: exact revision touches only the own native note',async t=>{
    const target='original synthetic detail',replace='corrected synthetic detail';
    const {start,item,notes,provider}=await ownerScenario(t,[nativeCall('DailyNote',{command:'update',target,replace}),quiet]);
    const file='/2026-01-01-12_00_00.txt';
    for(const dir of ['own','other'])fs.writeFileSync(notes+'/'+dir+file,target);
    await start();
    await wait(()=>item().outcome,'owner revision');
    assert.equal(item().outcome,'quiet');
    assert.equal(fs.readFileSync(notes+'/other'+file,'utf8'),target);
    assert.ok(fs.readFileSync(notes+'/own'+file,'utf8').includes(replace),JSON.stringify(provider.calls.at(-1).messages.at(-1)).slice(-400));
});

test('native path: personal wake discovers tools inside Core and finishes without JSON or an inbox',async t=>{
    const marker='PRIVATE_'+randomUUID();
    const {start,pm,item,provider,works,f}=await ownerScenario(t,[marker]);
    const describe=pm.describeCoreTools.bind(pm);
    f.core.clientEnvironment=require(BOX+'/core/clientEnvironment').forOwner(f.core,'nobao');
    let discovered;
    t.mock.method(pm,'describeCoreTools',function(scope,...args){
        const tools=describe(scope,...args);
        if(scope.personal)discovered=tools.map(tool=>tool.name);
        return tools;
    });
    await start();
    await wait(()=>item().outcome,'natural end');
    assert.equal(item().policy.directory,undefined);
    assert.equal(fs.existsSync(f.core.commitments.progress.root+'/inbox/'+item().id),false);
    assert.equal(item().outcome,'done');
    assert.equal(item().event,undefined);
    assert.ok(!JSON.stringify([item(),works()]).includes(marker));
    assert.equal(provider.calls.length,1);
    assert.match(provider.calls[0].messages[0].content,/"desktop":null/);
    for(const name of ['DailyNote','DailyNoteManager','DeepMemo','TopicMemo'])assert.ok(discovered.includes(name),name);
    assert.ok(!discovered.includes('AgentAssistant'));
});
test('native grant and subsequent signed window use the current alias even when the owner row is stale',async t=>{
    const env=await ownerScenario(t,[quiet,quiet]);
    const {alias,marker,replace}=await aliasOwner(t,env);
    const {digest}=require(BOX+'/modules/approvalReceiptAuthority');
    const {start,act,command,provider,item,works,restart,f}=env;
    const next=marker+' EDIT BEFORE GRANT';
    replace(next);
    await start();
    const grant=item();
    assert.deepEqual(grant.policy.persona,{alias,snapshot:digest(next)});
    await wait(()=>item().outcome==='quiet','live grant');
    assert.ok(provider.calls[0].messages[0].content.startsWith(next+'\n'));
    const latest=marker+' EDIT BEFORE WINDOW';
    replace(latest);
    const req=command('activityWindow',{at:Date.now()+1250});
    const receipt=await act(req);
    assert.equal(item().id,grant.id);
    assert.deepEqual(item().policy,{...grant.policy,persona:{alias,snapshot:digest(latest)}});
    assert.equal(JSON.parse(f.core.local.ownerRecord('agent','nobao').configuration).systemPrompt,marker);
    await restart();
    await wait(()=>item().outcome==='quiet','fresh window');
    assert.ok(provider.calls[1].messages[0].content.startsWith(latest+'\n'));
    assert.equal(JSON.parse(works().find(w=>w.id===item().last.work).frozen_config_json).persona,digest(latest));
    replace('Changed after delivery');
    const {session}=await env.transport.authenticate();
    assert.deepEqual(await env.call(env.a,'responsibilities',{
        sessionId:session.sessionId,request:req,receiptOnly:true
    }),receipt.receipt);
    assert.equal(works().length,2);
    assert.equal(provider.calls.length,2);
    assert.ok(!JSON.stringify([item(),works()]).includes(marker));
    assert.equal(f.core.commitments.store.prior(grant.grant).policy.persona.snapshot,digest(next));
});

test('native edit between preview and confirmation cannot be applied with the earlier proof',async t=>{
    const env=await scenario(t,[quiet]);
    const {replace}=await aliasOwner(t,env);
    const req=env.grant(null);
    await assert.rejects(env.control(env.a,req,async body=>{
        const response=await env.call(env.a,'responsibilities',body);
        if(!body.proof)replace('Changed after preview');
        return response;
    }));
    assert.ok(!env.item());
    assert.equal(env.provider.calls.length,0);
});

test('new signed window can recover an old persona failure without reissuing the failed work',async t=>{
    const env=await scenario(t,[quiet]);
    const {replace}=await aliasOwner(t,env);
    await env.act(env.grant(600));
    replace('Replacement test persona');
    await wait(()=>env.item().outcome==='failed','old grant pre-dispatch failure');
    const original=env.works()[0];
    assert.equal(original.error_code,'ACTIVITY_PERSONA_CHANGED');
    assert.equal(original.dispatched,0);
    await env.act(env.command('activityWindow',{at:Date.now()+600}));
    await wait(()=>env.item().outcome==='quiet','new signed window');
    assert.equal(env.provider.calls.length,1);
    assert.ok(env.provider.calls[0].messages[0].content.startsWith('Replacement test persona\n'));
    assert.deepEqual(env.works().find(w=>w.id===original.id),original);
    assert.equal(env.works().length,2);
});

test('timed owner shares original clock, live native diary and last authorized topic, no fabricated messages',async t=>{
    const answers=['own reply','foreign reply'];
    const env=await ownerScenario(t,answers);
    const {a,c,send,notes,grant,act,item,provider,works,command}=env;
    await send(a,'NOT_A_TRANSCRIPT');
    await send(c,'FOREIGN_TOPIC');
    answers.push(quiet);
    const {replace}=await aliasOwner(t,env);
    replace('owner {{Date}} {{Time}} {{Today}}\n<---VCP记忆思维区Start--->[[own日记本::Time::Group]]<---VCP记忆思维区End--->\n[[other日记本::Time]] {{VCPForumLister}} {{TransBase64}}');
    const marker='LATEST_'+randomUUID();
    fs.writeFileSync(notes+'/own/first.md',marker+' {{Date}}');
    fs.writeFileSync(notes+'/other/first.md','OTHER_PRIVATE');
    const req={...grant(720),nativeOwner:true};
    await act(req);
    await wait(()=>item().outcome,'timed native owner');
    assert.equal(item().outcome,'quiet',JSON.stringify(works().map(w=>w.error_code)));
    const body=provider.calls.at(-1);
    assert.deepEqual(body.messages.map(m=>m.role),['system']);
    const prompt=body.messages[0].content;
    const context=JSON.parse(prompt.split('\n').at(-1));
    assert.equal(Date.parse(context.until),req.until);
    assert.equal(context.recentDiary,marker+' {{Date}}');
    assert.equal(context.recentTopic.topic_id,a.key);
    assert.ok(context.tools.some(x=>x.name==='DailyNote'));
    assert.match(prompt,/^owner \d{4}/);
    assert.doesNotMatch(prompt,/NOT_A_TRANSCRIPT|FOREIGN_TOPIC|OTHER_PRIVATE|日记本::|VCPForumLister|TransBase64|VCP记忆思维区/);
    assert.ok(!JSON.stringify([works(),item()]).includes(marker));
    await act(command('activityRenew',{until:req.until+60000}));
    assert.equal(item().policy.nativeOwner,true);
    assert.equal(item().policy.until,req.until+60000);
});
test('read-only time marker never triggers an automatic personal diary or topic read',async t=>{
    const env=await memoryScenario(t,[quiet]);
    const {replace}=await aliasOwner(t,env);
    replace('role {{Date}} [[own日记本::Time]]');
    fs.writeFileSync(env.notes+'/own/test.md','NOT_AUTOMATIC');
    await env.open();
    await wait(()=>env.item().outcome,'limited');
    const text=env.provider.calls[0].messages[0].content;
    assert.doesNotMatch(text,/NOT_AUTOMATIC|日记本::|recentTopic|recentDiary/);
    assert.match(text,/M1/);
});

test('signed owner note is durable in one chat without a self-reply, prior grants stay private',async t=>{
    const body='分享_'+randomUUID();
    const {a,b,act,grant,item,f,works,provider,restart}=await ownerScenario(t,[
        nativeCall('TopicSponsor',{command:'ReplyToTopic',message:body}),quiet]);
    await assert.rejects(act({...grant(null),share:true}));
    await act({...grant(),nativeOwner:true,share:true});
    await wait(()=>item().outcome,'personal note');
    const rows=()=>f.core.store.db.prepare('select conversation_id,role,content from messages').all();
    const calls=f.core.store.db.prepare('select plugin_name,status,error_code from work_invocations').all();
    assert.equal(item().outcome,'quiet',JSON.stringify([works()[0].error_code,calls,provider.calls.length]));
    assert.equal(item().policy.recipient,a.key);
    assert.equal(rows().length,1);
    assert.equal(rows()[0].role,'assistant');
    assert.equal(rows()[0].content,body);
    assert.equal(rows()[0].conversation_id,a.key);
    assert.equal(f.core.store.db.prepare('select count(*) n from works').get().n,1);
    assert.equal(provider.calls.length,2);
    assert.match(provider.calls[0].messages[0].content,/TopicSponsor/);
    const stats=async owner=>(await f.core.trajectory.list(a,{principal:'desktop:test'},200,undefined,[],owner)).records;
    assert.deepEqual(await stats(false),[]);
    const traces=await stats(true);
    assert.equal(traces.length,2);
    for(const trace of traces){
        assert.equal(trace.source.kind,'activity');
        assert.equal(trace.source.metadataOnly,true);
        assert.equal(trace.status,'completed');
        assert.deepEqual(trace.request.messages,[]);
        assert.ok(!trace.response?.text && !trace.response?.reasoningText && !trace.response?.toolCalls.length);
        assert.ok(!JSON.stringify(trace).includes(body));
    }
    assert.throws(()=>f.core.commitments.progress.activity.noteText({command:'ReplyToTopic',message:body,topic_id:b.key},a));
    await restart();
    assert.equal(rows().length,1);
});
function mountNoteTimer(f,pm,now=Date.now){
    const core=f.core,store=core.store;
    const queue=f.directory+'/timed-contacts';
    fs.mkdirSync(queue,{recursive:true});
    const tasks=require(BOX+'/core/timedTasks').createTimedTasks({
        queue,results:f.directory+'/timed-results',pluginManager:pm,now,
        getActivity:()=>core.commitments.progress.activity,
        resolveTopic:w=>core.resolveAcceptedTopic(w),findWork:id=>store.work(id),
        findInvocation:(id,workId)=>store.db.prepare('select * from work_invocations where id=? and work_id=?').get(id,workId),
        recordDispatch:(work,e)=>require(BOX+'/core/fileEffectFence').record(store,work,e),
        settleDispatch:(work,e)=>store.db.prepare("update work_invocations set status=? where id=? and work_id=?").run(e.outcome,e.invocationId,work.id)
    });
    core.timedTasks=tasks;
    core.runner.scheduleTimed=(...args)=>tasks.scheduleNative(...args);
    return tasks;
}
for(const behavior of ['deliver','revoke','alter','disable','reopen','incremental'])test('owner timer after restart: '+behavior,async t=>{
    const due=Date.now()+30000;
    const args={command:'ReplyToTopic',message:'scheduled note',timely_contact:new Date(due).toISOString()};
    const {f,pm,act,grant,command,item,restart,a,works}=await ownerScenario(t,[nativeCall('TopicSponsor',args),quiet]);
    const {queue}=mountNoteTimer(f,pm);
    if(behavior==='incremental'){
        await act({...grant(null),nativeOwner:true});
        await act(command('activityShare',{share:true}));
        await act(command('activityWindow',{at:Date.now()+600}));
    }else await act({...grant(),nativeOwner:true,share:true});
    await wait(()=>item().outcome,'scheduled note');
    assert.equal(item().outcome,'quiet',works()[0]?.error_code||'');
    const files=fs.readdirSync(queue);
    assert.equal(files.length,1);
    const file=queue+'/'+files[0],task=JSON.parse(fs.readFileSync(file));
    assert.equal(f.core.store.head(a.key),0);
    await restart();
    const tasks=mountNoteTimer(f,pm,()=>due+5000);
    const delivery=behavior==='deliver'||behavior==='incremental';
    if(behavior==='disable'||behavior==='reopen')await act(command('activityShare',{share:false}));
    if(behavior==='reopen')await act(command('activityShare',{share:true}));
    if(behavior==='incremental')await act(command('activityRenew',{until:item().policy.until+30000}));
    if(behavior==='revoke')await act(command('activityRevoke'));
    if(behavior==='alter'){
        task.tool_call.arguments.message='changed';
        fs.writeFileSync(file,JSON.stringify(task));
    }
    await tasks.execute(task.taskId);
    await tasks.execute(task.taskId);
    const rows=f.core.store.db.prepare('select role,content from messages where conversation_id=?').all(a.key);
    const result=JSON.parse(fs.readFileSync(f.directory+'/timed-results/'+files[0]));
    assert.equal(result.state,delivery?'returned':'rejected',JSON.stringify(result));
    assert.equal(rows.length,delivery?1:0);
    if(rows.length)assert.equal(rows[0].content,'scheduled note');
    assert.equal(works().length,1);
});

test('owner LightMemo uses only the bound diary, including sparse-tag native KNN fallback',async t=>{
    const {pm,provider,start,item}=await ownerScenario(t,[
        nativeCall('LightMemo',{query:'receipt',search_all_knowledge_bases:'true'}),quiet]);
    const light=new (require(BOX+'/Plugin/LightMemo/LightMemo').constructor)();
    const seen=[];let embeddings=0;
    light.getSingleEmbedding=async()=>{embeddings++;return [1,0]};
    light.vectorDBManager={async executeLightMemoQuery(query,options){
        seen.push([options.engineMode,options.scope.exactDiaryNames,options.scope.searchAll]);
        if(seen.length===1)throw Object.assign(Error('warped insufficient joint coverage'),{code:'GenericFailure'});
        return {results:[{dbName:'own',text:'LOCAL_MARK_931',id:4,score:0.95}]};
    }};
    pm.plugins.set('LightMemo',JSON.parse(fs.readFileSync(BOX+'/Plugin/LightMemo/plugin-manifest.json.block')));
    pm.serviceModules.set('LightMemo',{module:light});
    t.after(()=>{pm.serviceModules.delete('LightMemo');pm.plugins.delete('LightMemo')});
    await start();await wait(()=>item().outcome,'personal recall');
    assert.deepEqual(seen,[['rivermemo',['own'],false],['knn',['own'],false]]);
    assert.equal(embeddings,1);
    assert.ok(JSON.stringify(provider.calls.at(-1).messages.at(-1)).includes('LOCAL_MARK_931'));
});
test('signer rejects an unrequested note grant or a different recipient',()=>{
    const {decision}=require('../../apps/desktop/modules/services/trustedConversation/activity.cjs');
    const r={kind:'activityGrant',operationId:randomUUID(),expected:0,until:Date.now()+90000,at:null,nativeOwner:true};
    const topic='local_'+'a'.repeat(64);
    const d={domain:randomUUID(),policy:{model:'synthetic',endpoint:'https://example.org/v1/chat/completions',
        until:r.until,nativeOwner:true,contact:'owner-topic',recipient:topic}};
    assert.throws(()=>decision({topic},r,d));
    assert.throws(()=>decision({topic:topic.replace('a'.repeat(64),'b'.repeat(64))},{...r,share:true},d));
    assert.equal(decision({topic},{...r,share:true},d).policy.recipient,topic);
});

test('wake continuity: signed notes survive restart and regrant, later human turns are distinct from peer or deleted messages',async t=>{
    const ask=message=>nativeCall('TopicSponsor',{command:'ReplyToTopic',message});
    const answers=[ask('first invitation'),quiet,ask('a correction'),quiet];
    const {a,c,f,item,grant,act,command,provider,send,restart}=await ownerScenario(t,answers);
    const wake=async first=>{
        await act(first?{...grant(660),nativeOwner:true,share:true}:command('activityWindow',{at:Date.now()+660}));
        await wait(()=>item().outcome,'wake');
        assert.equal(item().outcome,'quiet');
        const prompt=provider.calls.at(-1).messages[0].content;
        return JSON.parse(prompt.split('\n').at(-1));
    };
    const start=await wake(true);
    assert.equal(start.myNotes,undefined);
    await restart();
    const again=await wake(false);
    assert.deepEqual(again.myNotes.map(n=>n.note.text),['first invitation']);
    assert.equal(again.myNotes[0].userAfter.length,0);
    assert.deepEqual(again.lastActivity.tools,[{tool:'TopicSponsor',kind:'call',status:'returned',n:1}]);
    answers.push('other reply','human reply',quiet,quiet);
    await send(c,'NOT_MY_TOPIC');
    const human=await send(a,'this evening is busy');
    const db=f.core.store.db;
    const notice=id=>f.core.store.insertMessage({id,key:a.key,role:'user',content:'NOT_A_HUMAN',senderName:'Notice'});
    notice('fixture-notice');
    await act(command('activityRevoke'));
    const next=await wake(true);
    assert.deepEqual(next.myNotes.map(n=>n.note.text),['first invitation','a correction']);
    assert.deepEqual(next.myNotes.map(n=>n.userAfter.map(m=>m.text)),[[],['this evening is busy']]);
    assert.equal(next.lastActivity.choice,'quiet');
    assert.equal(next.myNotes.at(-1).userAfter[0].myReply.text,'human reply');
    assert.doesNotMatch(JSON.stringify(next),/NOT_MY_TOPIC|NOT_A_HUMAN/);
    db.prepare('UPDATE messages SET deleted=1 WHERE id=? OR content=?').run(human,'a correction');
    const after=await wake(false);
    assert.deepEqual(after.myNotes.map(n=>n.note.text),['first invitation']);
    assert.equal(after.myNotes[0].userAfter.length,0);
    assert.doesNotMatch(JSON.stringify(after),/this evening is busy|a correction/);
});

test('a single explicit rest choice survives prose or single quotes without recording prose or guessing',()=>{
    const {PersonalTurn}=require(BOX+'/modules/commitments/personalTurn');
    const record=value=>JSON.parse(PersonalTurn.prototype.record.call({ownerAuthority:{},current(){},unfinished(){return false}},value));
    const rest='{"choice":"rest","minutes":1}';
    for(const text of [rest, "REMEMBER_NOTHING\n\n"+rest, "{'choice': 'rest', 'minutes': 1}"]){
        const result=record(text);
        assert.equal(result.choice,'rest');
        assert.equal(result.next-result.at,60000);
        assert.deepEqual(Object.keys(result),['choice','at','next']);
    }
    for(const text of [rest+'\n\n'+rest,'{"choice":"done"}\n\n'+rest, '试试 '+rest,
        '休息一分钟',"{'choice': 'rest', 'minutes': 0}", "{'choice': 'rest', 'minutes': 43201}"]){
        assert.equal(record(text).next,undefined);
    }
});

for(const external of [false,true])test('wake continuity: own update of the injected diary '+(external?'cannot bless a later external edit':'refreshes the next request'),async t=>{
    const target='yesterday: waiting for the response',replace='today: response received, continue the blue border';
    const env=await ownerScenario(t,[nativeCall('DailyNote',{command:'update',target,replace}),quiet]);
    const {start,item,notes,provider,works}=env;
    (await aliasOwner(t,env)).replace('test [[own日记本::Time]]');
    const path=notes+'/own/2026-01-01-12_00_00.txt';
    fs.writeFileSync(path,target);
    if(external){
        const {PersonalTurn}=require(BOX+'/modules/commitments/personalTurn');
        const seal=PersonalTurn.prototype.seal;
        t.mock.method(PersonalTurn.prototype,'seal',function(url,raw){
            if(this.revisedDiary!==undefined)fs.writeFileSync(path,'EXTERNAL_UPDATE');
            return seal.call(this,url,raw);
        });
    }
    await start();await wait(()=>item().outcome,'updated journal');
    const quote=i=>JSON.parse(provider.calls[i].messages[0].content.split('\n').at(-1)).recentDiary;
    assert.equal(quote(0),target);
    if(external){
        assert.equal(fs.readFileSync(path,'utf8'),'EXTERNAL_UPDATE');
        assert.equal(provider.calls.length,1);
        assert.notEqual(item().outcome,'quiet');
    }else{
        assert.equal(fs.readFileSync(path,'utf8'),replace);
        assert.equal(item().outcome,'quiet',JSON.stringify(works().map(w=>w.error_code)));
        assert.equal(quote(1),replace);
        assert.equal(provider.calls.length,2);
    }
    assert.ok(!JSON.stringify([works(),item()]).includes(replace));
});

async function wakeSources(t,env){
    const {pm,f,grantMemory}=env;
    const {alias,replace}=await aliasOwner(t,env);
    const base=f.root+'/wake-sources';
    fs.mkdirSync(base);
    const old={};
    for(const k of ['ONERING_NATIVE_STATE_DIR','VCP_TIMELINE_NATIVE_STATE_DIR']){
        old[k]=process.env[k];process.env[k]=base;
    }
    grantMemory({nobao:alias,someoneElse:'other'});
    fs.mkdirSync(env.notes+'/'+alias);
    const db=require(BOX+'/Plugin/OneRing/OneRingDB');
    const ring=require(BOX+'/Plugin/OneRing/OneRing');
    const timeline=require(BOX+'/Plugin/VCPTimeLine/VCPTimeLine');
    fs.writeFileSync(base+'/OneRingConfig.json',JSON.stringify({enabled:true,maxContextBlocks:2,memo:{enabled:true}}));
    ring.initialize({ONERING_RECORD_ONLY:false,ONERING_ALLOW_CONTEXT_PATCH:''});
    for(const [name,mod] of [['OneRing',ring],['VCPTimeLine',timeline]]){
        pm.plugins.set(name,{name});pm.messagePreprocessors.set(name,mod);
    }
    t.after(()=>{
        ring.shutdown();
        for(const name of ['OneRing','VCPTimeLine']){pm.plugins.delete(name);pm.messagePreprocessors.delete(name);}
        for(const [k,v] of Object.entries(old)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
    });
    const row=(who,role,content)=>db.insertMessage(who,{role,senderName:who,frontendSource:'VCPChat',timestamp:'2026-12-17 10:00:00',content});
    row(alias,'user','TOO_OLD');row(alias,'user','OWNER_CHAT {{Date}}');row(alias,'assistant','OWNER_REPLY');
    row('other','user','FOREIGN_CHAT');
    fs.mkdirSync(base+'/memo');
    for(const name of [alias,'other'])fs.writeFileSync(base+'/memo/'+name+'.json',JSON.stringify({agentName:name,summary:name===alias?'OWNER_MEMO':'FOREIGN_MEMO'}));
    fs.writeFileSync(base+'/timeline_summaries.json',JSON.stringify({[alias]:{'2026-11':'OWNER_MONTH'},other:{'2026-11':'FOREIGN_MONTH'}}));
    const template=who=>'[[OneRing::'+who+'::VCPChat::Live]]\n[[OneRingMemo::'+who+']]\n[[VCPTimeLineSummary::'+who+']]';
    replace('Synthetic\n'+template('other')+'\n'+template(alias));
    return {db,alias,template,replace};
}

test('signed personal wake reads native chat, memo and monthly summaries without a chat turn or foreign text',async t=>{
    const env=await ownerScenario(t,[quiet]);
    const {db,alias}=await wakeSources(t,env);
    await env.start();
    await wait(()=>env.item().outcome,'wake recall');
    assert.equal(env.item().outcome,'quiet');
    const body=env.provider.calls[0];
    assert.deepEqual(body.messages.map(m=>m.role),['system']);
    const text=body.messages[0].content;
    const ctx=JSON.parse(text.split('\n').at(-1));
    assert.equal(ctx.recentSummary,'OWNER_MEMO');
    assert.deepEqual(ctx.recentConversation.map(x=>x.text),['OWNER_CHAT {{Date}}','OWNER_REPLY']);
    assert.match(ctx.monthlyTimeline,/OWNER_MONTH/);
    assert.doesNotMatch(text,/FOREIGN_|TOO_OLD|\[\[OneRing|\[\[VCPTimeLine/);
    assert.equal(db.getRecentMessages(alias,20).length,3);
    assert.equal(db.getDb(alias).prepare('SELECT count(*) n FROM postTurns').get().n,0);
    assert.doesNotMatch(JSON.stringify([env.works(),env.item()]),/OWNER_(CHAT|MEMO|MONTH)/);
});
test('a temporary read-only wake cannot expand even an exact alias memory declaration',async t=>{
    const env=await ownerScenario(t,[quiet]);
    await wakeSources(t,env); await env.open();
    await wait(()=>env.item().outcome,'limited recall');
    assert.equal(env.item().outcome,'quiet');
    assert.doesNotMatch(JSON.stringify(env.provider.calls),/OWNER_(CHAT|MEMO|MONTH)|FOREIGN_|\[\[OneRing/);
});
test('personal wake never substitutes a foreign alias or creates missing conversation databases',async t=>{
    const env=await ownerScenario(t,[quiet]);
    const {db,replace,template}=await wakeSources(t,env);
    assert.deepEqual(db.getRecentMessages('missing',1,undefined,{readOnly:true}),[]);
    assert.ok(!fs.existsSync(process.env.ONERING_NATIVE_STATE_DIR+'/data/missing.db'));
    replace('Synthetic\n'+template('other'));
    await env.start();await wait(()=>env.item().outcome,'unbound source');
    assert.equal(env.item().outcome,'quiet');
    assert.doesNotMatch(JSON.stringify(env.provider.calls),/FOREIGN_|OWNER_(CHAT|MEMO|MONTH)|\[\[OneRing/);
});

for (const failedBoot of [true,false]) test(failedBoot ?
    'project startup refusal before send allows the owner to continue' :
    'loss after project creation begins remains unconfirmed', async t=>{
    const env=await ownerScenario(t,[nativeCall('ProjectForge',{command:'ListFiles'}),quiet]);
    const {f,pm,provider}=env;
    const dir=BOX+'/Plugin/ProjectForge';
    const root=f.core.commitments.progress.space=fs.mkdtempSync(f.root+'/sample-project-');
    const values={VCP_CORE_R3_NATIVE_OWNER:'nobao',VCP_CORE_R3_NATIVE_SPACE:root,VCP_CORE_DATA_DIR:f.directory,
        ...(failedBoot && {PF_SERVICE_BINARY:root+'/does-not-exist'})};
    for(const [key,value] of Object.entries(values)){
        const original=process.env[key];
        process.env[key]=value;
        t.after(()=>{if(original===undefined)delete process.env[key];else process.env[key]=original;});
    }
    const mod=require.resolve(dir+'/index.cjs');
    delete require.cache[mod];
    const service=require(mod);
    pm.plugins.set('ProjectForge',JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')));
    pm.serviceModules.set('ProjectForge',{module:service});
    const forge=require('../../apps/desktop/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
    const original=forge.processToolCall;
    let sent=0;
    if(!failedBoot)forge.processToolCall=async args=>{
        assert.equal(args.command,'CreateProject');
        sent++;
        throw Object.assign(new Error('response lost'),{code:'TOOL_NOT_SENT'});
    };
    t.after(async()=>{
        forge.processToolCall=original;
        pm.plugins.delete('ProjectForge');pm.serviceModules.delete('ProjectForge');
        await service.shutdown();await forge.cleanup();delete require.cache[mod];
    });
    await env.start();
    await wait(()=>env.item().outcome,'verify project startup');
    const row=f.core.store.db.prepare("SELECT status,error_code FROM work_invocations WHERE plugin_name='ProjectForge'").get();
    if(failedBoot){
        assert.equal(row.error_code,'TOOL_NOT_SENT');
        assert.equal(env.item().outcome,'quiet');
        assert.equal(provider.calls.length,2);
    }else{
        assert.equal(sent,1);
        assert.equal(env.item().outcome,'unknown');
        assert.equal(row.status,'unknown');
        assert.equal(provider.calls.length,1);
    }
});

async function personalProject(t,answers){
    const env=await ownerScenario(t,answers);
    const {pm,f}=env;
    const root=f.core.commitments.progress.space=fs.mkdtempSync(f.root+'/creative-');
    const values={VCP_CORE_R3_NATIVE_OWNER:'nobao',VCP_CORE_R3_NATIVE_SPACE:root,VCP_CORE_DATA_DIR:f.directory};
    for(const [key,value] of Object.entries(values)){
        const original=process.env[key];process.env[key]=value;
        t.after(()=>{if(original===undefined)delete process.env[key];else process.env[key]=original;});
    }
    for(const name of ['ProjectForge','ToolQuery']){
        const dir=BOX+'/Plugin/'+name;
        const mod=require.resolve(dir+(name==='ProjectForge'?'/index.cjs':'/index.js'));
        delete require.cache[mod];
        const service=require(mod);
        service.initialize?.({},{pluginManager:pm});
        pm.plugins.set(name,JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')));
        pm.serviceModules.set(name,{module:service});
        t.after(async()=>{
            pm.plugins.delete(name);pm.serviceModules.delete(name);
            await service.shutdown?.();delete require.cache[mod];
        });
    }
    return {...env,root,creative:()=>({...env.grant(850),nativeOwner:true,project:root})};
}

test('personal project permission binds the actual workspace and cannot widen an existing grant',async t=>{
    const {root,creative,act,grant,command,control,a,call,item}=await personalProject(t,[]);
    await assert.rejects(act({...grant(null),project:root}));
    await assert.rejects(act({...creative(),project:root+'/other'}));
    const req={...creative(),at:null};
    await assert.rejects(control(a,req,async body=>{
        const result=await call(a,'responsibilities',body);
        assert.match(require('../../apps/desktop/modules/services/trustedConversation/activity.cjs')
            .explain(result.decision).join('\n'),/隔离实验/);
        result.decision.policy.project=root+'/other';
        return result;
    }));
    await act(req);
    assert.equal(item().policy.project,root);
    await assert.rejects(act({...req,project:undefined}));
    await assert.rejects(act(command('activityRenew',{project:root,until:Date.now()+86400000})));
    await act(command('activityPause'));await act(command('activityResume'));
    await act(command('activityRevoke'));
});

// A new native module. There is deliberately no R3 tag, describeScope,
// command switch in PersonalTurn, or manifest copy for ToolQuery.
async function nativeReader(t,answers){
    const env=await personalProject(t,answers);
    const {pm,f}=env;
    const file=f.directory+'/native-capability-grants.json';
    const register=targets=>{
        const doc=JSON.parse(fs.readFileSync(file));
        doc.agents.nobao.collections=targets;
        fs.writeFileSync(file,JSON.stringify(doc));
    };
    register(['plants']);
    const runtime=require(BOX+'/modules/requestExecutionContext');
    const hits=[];
    const service={
        assertCoreAuthority(args){
            const authority=runtime.currentCoreNativeAuthority();
            authority.assert('collections',args.collection);
            return {access:'read'};
        },
        processToolCall(args){
            const scope=pm.requestToolScope();
            if(runtime.currentResearch())assert.equal(scope,runtime.currentResearch().toolScope);
            hits.push([runtime.currentCoreNativeAuthority().agentId,args.collection]);
            return {status:'success', result:'BOTANY_42'};
        }
    };
    function install(name,overrides={},mod=service){
        pm.plugins.set(name,{name,displayName:name,description:'植物图鉴',pluginType:'hybridservice',
            communication:{protocol:'direct'},capabilities:{invocationCommands:[{command:'Lookup',description:'植物图鉴，collection 指定资料集。'}]},...overrides});
        pm.serviceModules.set(name,{module:mod});
        t.after(()=>{pm.plugins.delete(name);pm.serviceModules.delete(name);});
    }
    install('FieldGuide');
    install('DisabledGuide',{agentCallable:false});
    install('RemoteGuide',{isDistributed:true});
    install('ExternalGuide',{pluginSource:'external'});
    install('UnboundGuide',{},{processToolCall:service.processToolCall});
    install('HiddenGuide',{},{...service,describeScope:()=>null});
    return {...env,register,hits,install};
}

test('native discovery: ordinary chat and autonomous activity share a new authorized direct tool',async t=>{
    const call=nativeCall('FieldGuide',{command:'Lookup',collection:'plants'});
    const answers=[call,'chat complete'];
    const {hits,start,item,send,a,provider}=await nativeReader(t,answers);
    await send(a,'look up a plant');
    assert.deepEqual(hits,[['nobao','plants']]);
    answers.push(nativeCall('ToolQuery',{mode:'list',keyword:'植物'}),
        nativeCall('ToolQuery',{targetTool:'FieldGuide',detail:'full'}),call,quiet);
    const offset=provider.calls.length;
    await start();
    await wait(()=>item().outcome,'new tool returned');
    const turns=provider.calls.slice(offset);
    assert.match(turns[0].messages[0].content,/FieldGuide/);
    assert.match(JSON.stringify(turns[1].messages.at(-1)),/FieldGuide/);
    assert.match(JSON.stringify(turns[2].messages.at(-1)),/collection/);
    assert.match(JSON.stringify(turns[3].messages.at(-1)),/BOTANY_42/);
    assert.doesNotMatch(JSON.stringify(turns),/(Disabled|Remote|External|Unbound|Hidden)Guide/);
    assert.deepEqual(hits,[['nobao','plants'],['nobao','plants']]);
    assert.equal(item().outcome,'quiet');
});
async function activitySwitch(f,a){
    const desktop=await f.pair('desktop',['read','execute','config']);
    const headers={authorization:'Bearer '+desktop.token,'x-vcp-core-storage-id':f.core.store.storageId};
    return async(enabled,expected)=>{
        const operationId=randomUUID();
        const response=await f.request('/core/api/'+f.workspace+'/'+a.key+'/activity',
            {headers,body:{enabled,expected,operationId}});
        const receipt=await response.json();
        assert.equal(response.status,200,receipt.error?.code);
        assert.equal(receipt.operationId,operationId);
        assert.equal(receipt.state,enabled?'enabled':'paused');
    };
}
test('S5 activity receipts share only verified work facts across desktop and mobile',async t=>{
    const marker='NO_BODY_'+randomUUID();
    const {f,a,c,state,item,works,restart,provider}=await personalProject(t,[
        nativeCall('ProjectForge',{command:'ListFiles',path:'.'}),marker]);
    const toggle=await activitySwitch(f,a);
    await toggle(true,0);
    await wait(()=>item().outcome,'end of wake');
    const phone=await f.mobile();
    const observe=async()=> (await phone.call(a.route+'/works')).responsibilities.activity;
    const desktop=(await state(a)).activity;
    const mobile=await observe();
    assert.ok(mobile,'mobile is missing the matching activity');
    assert.equal(mobile.canConfigure,false);
    await phone.call(a.route+'/activity',{enabled:false,expected:1,operationId:randomUUID()},403);
    assert.equal((await phone.call(c.route+'/works')).responsibilities?.activity,undefined);
    assert.equal((await (await f.mobile(['read'])).call(a.route+'/works')).responsibilities?.activity,undefined);
    assert.deepEqual(mobile.receipt,desktop.receipt);
    const [work]=works();
    assert.equal(work.id,item().last.work);
    assert.equal(mobile.receipt.status,work.status);
    assert.equal(mobile.receipt.actions[0].name,'ProjectForge');
    assert.equal(mobile.receipt.actions[0].status,'returned');
    assert.equal(mobile.receipt.actions[0].target,'Core');
    assert.equal(mobile.receipt.decision,'本轮结束');
    assert.equal(mobile.next,'等待唤醒');
    assert.equal(mobile.web,undefined);
    assert.equal(mobile.contact,undefined);
    const activity=f.core.commitments.progress.activity;
    assert.equal(activity.receipt({...item(),last:{...item().last,key:'unrelated'}}),undefined);
    assert.equal(mobile.outcome,'done');
    assert.equal(mobile.at,item().event.at);
    assert.ok(!JSON.stringify(mobile).includes(marker));
    assert.doesNotMatch(JSON.stringify(mobile),/persona|arguments|result_json|privateResult|policy|directory|creative-/);
    const count=provider.calls.length;
    await restart();
    assert.deepEqual(await observe(),mobile);
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,count);
});
test('activity switch: preserve an existing rest, pause across restart and resume only once',async t=>{
    const {f,a,start,provider,item,restart,works}=await personalProject(t,[restChoice,quiet]);
    await start();
    await wait(()=>item().outcome==='rest','original choice');
    const {last,event,id}=item();
    const toggle=await activitySwitch(f,a);
    await toggle(false,1);
    await restart();
    assert.equal(item().state,'paused');
    await toggle(true,2);
    assert.deepEqual(item().last,last);
    assert.deepEqual(item().event,event);
    assert.equal(item().id,id);
    assert.equal(provider.calls.length,1);
    assert.equal(works().length,1);
    await toggle(false,3);
});
if(process.env.R3_GUIDE_TEST_ADAPTER)test('live native discovery: find a new resource by purpose', {timeout:125000},async t=>{
    const model=require(process.env.R3_GUIDE_TEST_ADAPTER);
    const {hits,f,a,item,provider,works}=await nativeReader(t,[]);
    let seen=false;
    provider.setReply((body,res)=>{
        if(provider.calls.length>5)return res.writeHead(503).end();
        if(JSON.stringify(body.messages.at(-1)).includes('BOTANY_42'))seen=true;
        return model(body,res,'guide'+provider.calls.length);
    });
    await (await activitySwitch(f,a))(true,0);
    for(let i=0;i<1100 && !item().outcome;i++)await sleep(100);
    const calls=works()[0];
    assert.equal(calls.status,'completed');
    assert.deepEqual(hits,[['nobao','plants']]);
    assert.ok(seen);
});
test('authorized collection details do not need an activity-specific return schema',async t=>{
    const call=nativeCall('FieldGuide',{command:'Lookup',collection:'plants'});
    const {pm,provider,start,item,hits}=await nativeReader(t,[call,quiet]);
    const service=pm.getServiceModule('FieldGuide');
    const original=service.assertCoreAuthority;
    service.assertCoreAuthority=args=>({...original(args),collection:args.collection});
    await start();
    await wait(()=>item().outcome,'verified resource');
    assert.deepEqual(hits,[['nobao','plants']]);
    assert.match(JSON.stringify(provider.calls.at(-1).messages.at(-1)),/BOTANY_42/);
});

for(const change of ['replace','revoke','foreign'])test('native discovery: refuse '+change+' after listing',async t=>{
    const answers=[nativeCall('FieldGuide',{command:'Lookup',collection:change==='foreign'?'other':'plants'}),quiet];
    const {hits,start,item,provider,register,install}=await nativeReader(t,answers);
    let listed=false;
    provider.setReply((body,res)=>{
        if(!listed){
            listed=body.messages[0].content.includes('FieldGuide');
            if(change==='replace')install('FieldGuide');
            if(change==='revoke')register([]);
        }
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:answers.shift()||quiet}}]}));
    });
    await start();
    await wait(()=>item().outcome,'grant rechecked');
    assert.ok(listed);
    assert.deepEqual(hits,[]);
});
test('personal ToolQuery uses the signed command catalog and never lists desktop or ungranted writes',async t=>{
    const query=targetTool=>nativeCall('ToolQuery',{targetTool,detail:'full'});
    const {start,item,provider,pm}=await personalProject(t,[query('ProjectForge'),query('R3Source'),quiet]);
    pm.messagePreprocessors.delete('RAGDiaryPlugin'); // No M1 or public source grant.
    await start();await wait(()=>item().outcome,'scoped lookup');
    assert.equal(item().outcome,'quiet');
    const responses=provider.calls.slice(1).map(c=>JSON.stringify(c.messages.at(-1)));
    assert.match(responses[0],/ReadCode/);
    assert.doesNotMatch(responses[0],/Develop|RunTests|RunExperiment|EditCode/);
    assert.match(responses[1],/未找到/);
});

test('personal project: signed owner creates, experiments, revises and reads back in the native sandbox',
    {skip:process.platform!=='linux'||!fs.existsSync('/usr/bin/bwrap'),timeout:65000},async t=>{
    const file='sample.js',marker='PRIVATE_SOURCE_'+randomUUID().replaceAll('-','');
    const tool=(command,args={})=>nativeCall('ProjectForge',{command,path:file,...args});
    const probe={hypothesis:'double',design:'check("a",1,2); check("b",2,4);',probe:'return subject(input);'};
    const readCode=tool('ReadCode');
    const {creative,item,works,root,provider,act,f}=await personalProject(t,[
        tool('Develop',{...probe,operation:'create',content:'module.exports=x=>x*2; // '+marker}),
        readCode,tool('RunExperiment',probe),
        tool('Develop',{...probe,hypothesis:'triple',design:'check("a",1,3); check("b",2,6);',operation:'repair',target:'x*2',content:'x*3'}),
        readCode,tool('RunTests'),quiet]);
    const db=f.core.store.db,past=Math.floor(fs.statSync(root).birthtimeMs)-10000;
    db.exec("INSERT INTO conversations VALUES('historical','personal','another')");
    db.prepare("INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at) VALUES ('earlier-work','historical','desktop:elsewhere','old','review_required',1,?,?)")
        .run(JSON.stringify({toolBindings:{ProjectForge:randomUUID()}}),past-500);
    db.exec("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES ('hold','earlier-work','ProjectForge','unknown')");
    db.prepare("INSERT INTO idempotency_receipts VALUES ('internal:work-advice-v1','notice_earlier-work','sample',?)")
        .run(JSON.stringify({at:past,status:'review_required',workId:'earlier-work'}));
    await act(creative());
    for(let i=0;i<500&&!item().outcome;i++)await sleep(100);
    const rows=f.core.store.db.prepare('SELECT status,error_code,result_json FROM work_invocations WHERE work_id=?').all(works()[0].id);
    assert.equal(item().outcome,'quiet',JSON.stringify([rows,provider.calls.map(c=>JSON.stringify(c.messages.at(-1)).slice(-200))]));
    assert.equal(db.prepare("SELECT status FROM work_invocations WHERE id='hold'").get().status,'unknown');
    assert.equal(rows.length,6);
    assert.ok(rows.every(r=>r.status==='returned'&&r.result_json===null));
    const claims=f.core.store.db.prepare('SELECT effect_scope_json FROM work_invocations WHERE work_id=? ORDER BY rowid').all(works()[0].id);
    assert.deepEqual(claims.map(c=>!!JSON.parse(c.effect_scope_json)),[true,false,false,true,false,false]);
    assert.ok(!JSON.stringify(claims).includes(root));
    assert.doesNotMatch(JSON.stringify([works(),item(),rows]),new RegExp(marker));
    assert.match(fs.readFileSync(root+'/'+file,'utf8'),/x\*3/);
    assert.match(JSON.stringify(provider.calls[5].messages.at(-1)),/x\*3/);
    assert.match(JSON.stringify(provider.calls[6].messages.at(-1)),/NO_NODE_TEST_FILES/);
});

test('personal project: no implicit expansion of old permissions, even after a fresh window',async t=>{
    const {item,provider,act,command,grant,root}=await personalProject(t,[quiet]);
    const req={...grant(null),nativeOwner:true};
    await act(req);
    await assert.rejects(act({...req,project:root}));
    await assert.rejects(act(command('activityWindow',{at:Date.now()+900,project:root})));
    await act(command('activityWindow',{at:Date.now()+700}));
    await wait(()=>item().outcome,'read grant');
    const project=JSON.parse(provider.calls[0].messages[0].content.split('\n').at(-1)).tools.find(t=>t.name==='ProjectForge');
    assert.deepEqual(project.info.map(c=>c.command).sort(),['ListFiles','ListWorkspaces','Outline','ReadCode']);
    assert.equal(fs.readdirSync(root).length,0);
});

test('personal project: a replacement directory loses project access without cancelling the wake',async t=>{
    const {root,creative,act,provider,item}=await personalProject(t,[quiet]);
    await act(creative());
    fs.renameSync(root,root+'-original');fs.mkdirSync(root,{mode:0o700});
    await wait(()=>item().outcome,'different directory');
    const tools=JSON.parse(provider.calls[0].messages[0].content.split('\n').at(-1)).tools;
    assert.ok(tools.some(t=>t.name==='DailyNote'));
    assert.ok(!tools.some(t=>t.name==='ProjectForge'));
    assert.equal(item().outcome,'quiet');
});

const brokenProtocol='<<<[TOOL_REQUEST]>>>\ntool_name:「始」DailyNoteManager「末」,\ncommand:「始」list';
const restChoice='{"choice":"rest","minutes":37}';
test('owner protocol: preserve earlier writes while correcting only the rejected block',async t=>{
    const {start,item,works,provider,f,notes}=await ownerScenario(t,[
        nativeCall('DailyNote',{command:'create',Content:'once only',Tag:'synthetic'}),
        brokenProtocol,nativeCall('DailyNoteManager',{command:'list',startDate:'2000-01-01',endDate:'2099-12-31'}),restChoice]);
    await start();
    await wait(()=>item().outcome,'corrected');
    assert.equal(item().outcome,'rest',JSON.stringify([works()[0].error_code,provider.calls.length]));
    assert.equal(provider.calls.length,4);
    const messages=provider.calls[2].messages;
    assert.match(messages.at(-1).content,/系统纠错提示/);
    assert.match(JSON.stringify(messages),/once only/);
    assert.deepEqual(f.core.store.db.prepare('SELECT plugin_name FROM work_invocations WHERE work_id=? ORDER BY rowid')
        .all(works()[0].id).map(x=>x.plugin_name),['DailyNote','DailyNoteManager']);
    assert.equal(fs.readdirSync(notes+'/own').length,1);
    assert.equal(item().event.at-item().last.at,37*60000);
    assert.doesNotMatch(JSON.stringify([works(),item()]),/once only/);
});
test('owner protocol: repeated rejection offers a bounded final decision without tool dispatch',async t=>{
    const {start,item,works,provider,f}=await ownerScenario(t,[brokenProtocol,brokenProtocol,restChoice]);
    await start();
    await wait(()=>item().outcome,'bounded choice');
    assert.equal(item().outcome,'rest',JSON.stringify([works()[0].error_code,provider.calls.length]));
    assert.equal(provider.calls.length,3);
    assert.match(provider.calls[2].messages.at(-1).content,/不再调用工具/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations WHERE work_id=?').get(works()[0].id).n,0);
});
test('owner protocol: exact reviewed stop resumes only the choice, no replay across either commit boundary',async t=>{
    const {start,item,works,provider,f,restart,ctx}=await ownerScenario(t,[
        nativeCall('TopicMemo',{command:'ListTopics'}),brokenProtocol,restChoice]);
    const turn=require(BOX+'/modules/commitments/personalTurn').PersonalTurn;
    const old=t.mock.method(turn.prototype,'correction',()=>null);
    await start();
    await wait(()=>item().outcome,'old stop');
    old.mock.restore();
    const [w]=works();
    assert.equal(w.error_code,'R3_INCOMPLETE_TOOL_TURN');
    assert.equal(w.status,'review_required');
    const activity=f.core.commitments.progress.activity;
    const store=f.core.store;
    const version=require(BOX+'/core/workRecovery').reviewVersion(store,w);
    assert.throws(()=>activity.resumeProtocol('0'.repeat(64)),/WORK_REVIEW_STALE/);
    const state=store.db.prepare('UPDATE work_invocations SET status=? WHERE work_id=?');
    state.run('unknown',w.id);
    assert.equal(activity.resumeProtocol(version),false);
    state.run('returned',w.id);
    assert.equal(works()[0].status,'review_required');
    const save=t.mock.method(activity,'save',()=>{throw Error('cut after release');});
    assert.throws(()=>activity.resumeProtocol(version),/cut after release/);
    save.mock.restore();
    assert.equal(works()[0].status,'review_released');
    assert.equal(item().outcome,'unknown');
    ctx.VCP_CORE_R3_REVIEWED_PROTOCOL=version;
    await restart();
    await wait(()=>item().outcome==='rest','decision');
    assert.equal(works().length,2);
    assert.notEqual(works()[1].request_id,w.request_id);
    assert.equal(provider.calls.length,3);
    const cue=JSON.parse(provider.calls[2].messages[0].content.split('\n').at(-1));
    assert.equal(cue.trigger,'protocol-review');
    assert.equal(cue.tools,undefined);
    assert.equal(cue.memory,undefined);
    assert.equal(cue.lastActivity.tools[0].tool,'TopicMemo');
    const history=require(BOX+'/modules/commitments/wakeContext').previousActivity(
        f.core,{id:'fresh',created_at:Date.now()},'nobao');
    assert.deepEqual(history.tools,[]);
    assert.equal(history.reviewedActivity.tools[0].tool,'TopicMemo');
    assert.equal(item().event.at-item().last.at,37*60000);
    await restart();await sleep(400);
    assert.equal(works().length,2);
    assert.equal(provider.calls.length,3);
});

test('owner protocol: choice-only recovery refuses a replay proposed by the model',async t=>{
    const write=nativeCall('DailyNote',{command:'create',Content:'not a new operation',Tag:'synthetic'});
    const {start,item,works,provider,notes}=await ownerScenario(t,[brokenProtocol,brokenProtocol,write]);
    await start();
    await wait(()=>item().outcome,'no replay');
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,3);
    assert.deepEqual(fs.readdirSync(notes+'/own'),[]);
    assert.equal(item().event,undefined);
});
test('owner protocol: switching a rejected read to a prior write cannot dispatch a new variant',async t=>{
    const write=content=>nativeCall('DailyNote',{command:'create',Content:content,Tag:'synthetic'});
    const {start,item,works,provider,f,notes}=await ownerScenario(t,[
        write('once'),brokenProtocol,write('again'),restChoice]);
    await start();
    await wait(()=>item().outcome,'target changed');
    assert.equal(item().outcome,'rest');
    assert.match(provider.calls[2].messages.at(-1).content,/DailyNoteManager list/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations WHERE work_id=?').get(works()[0].id).n,1);
    assert.equal(fs.readdirSync(notes+'/own').length,1);
});
test('owner protocol: completed write stays settled after a successful correction',async t=>{
    const write=content=>nativeCall('DailyNote',{command:'create',Content:content,Tag:'synthetic'});
    const {start,item,works,provider,f,notes}=await ownerScenario(t,[
        write('once'),brokenProtocol,nativeCall('DailyNoteManager',{command:'list',startDate:'2000-01-01',endDate:'2099-12-31'}),
        write('again'),restChoice]);
    await start();
    await wait(()=>item().outcome,'no second write');
    assert.equal(item().outcome,'rest');
    assert.match(provider.calls[4].messages.at(-1).content,/不再调用工具/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations WHERE work_id=?').get(works()[0].id).n,2);
    assert.equal(fs.readdirSync(notes+'/own').length,1);
});
if(process.env.R3_LIVE_TEST_ADAPTER)test('live owner protocol: model repairs rejected read after a settled write', {timeout:150000},async t=>{
    const model=require(process.env.R3_LIVE_TEST_ADAPTER);
    const {provider,start,f,item,works,notes}=await ownerScenario(t,[]);
    const row=f.core.local.ownerRecord('agent','nobao');
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',
        systemPrompt:'Synthetic isolated owner. 本次合成验收只核对一次日记列表，之后自行决定休息或结束。不要再创建日记或开展其他活动。'},version:row.version},()=>{});
    const seed=[nativeCall('DailyNote',{command:'create',Content:'synthetic protocol fixture',Tag:'synthetic'}),
        nativeCall('DailyNoteManager',{command:'list',startDate:'2000-01-01',endDate:'2099-12-31'}).split('<<<[END_TOOL_REQUEST]>>>')[0]];
    provider.setReply((body,res)=>{
        if(seed.length)return res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:seed.shift()}}]}));
        const index=provider.calls.length;
        if(index>4)return res.writeHead(503).end();
        return model(body,res,index===3?'correction':'choice');
    });
    await start();
    for(let i=0;i<1400 && !item().outcome;i++)await sleep(100);
    const rows=f.core.store.db.prepare('SELECT plugin_name,status FROM work_invocations WHERE work_id=? ORDER BY rowid').all(works()[0].id);
    console.log('R3_AUTONOMOUS',works()[0].status,works()[0].error_code,item().outcome,rows.map(x=>x.plugin_name+'-'+x.status).join(','));
    assert.deepEqual(rows.map(r=>[r.plugin_name,r.status]),[['DailyNote','returned'],['DailyNoteManager','returned']]);
    assert.equal(fs.readdirSync(notes+'/own').length,1);
    assert.equal(works()[0].status,'completed');
    assert.ok(['rest','done','quiet'].includes(item().outcome));
    assert.equal(provider.calls.length,4);
});

test('personal ToolQuery: discover by purpose then inspect multiple scoped tools without widening the grant',async t=>{
    const {start,item,provider,pm}=await personalProject(t,[
        nativeCall('ToolQuery',{command:'list',keyword:'源码'}),
        nativeCall('ToolQuery',{mode:'inf',targetTools:'ProjectForge, TopicMemo, R3Source'}),
        nativeCall('ToolQuery',{mode:'catalog',keyword:'日记'}),quiet]);
    pm.messagePreprocessors.delete('RAGDiaryPlugin'); // No M1 or public source grant.
    await start();
    await wait(()=>item().outcome,'discover tools');
    assert.equal(item().outcome,'quiet');
    const replies=provider.calls.slice(1).map(c=>JSON.stringify(c.messages.at(-1)));
    assert.match(replies[0],/ProjectForge/);
    assert.match(replies[1],/ReadCode/);
    assert.match(replies[1],/TopicMemo/);
    assert.match(replies[1],/未找到/);
    assert.match(replies[2],/DailyNote/);
    assert.doesNotMatch(replies.join(' '),/Develop|RunExperiment|RunTests|EditCode|R3Source|AgentAssistant|PowerShellExecutor/);
});

const anyOrigin='https://api.anysearch.com';
async function publicScenario(t,answers,live=false){
    const env=await personalProject(t,answers);
    const {pm}=env;
    const dir=BOX+'/Plugin/AnySearch';
    const plugin={...JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')),basePath:dir,pluginSource:'core'};
    await pm._registerLocalPlugin(plugin,new Map(),[],[]);
    t.after(()=>pm.plugins.delete(plugin.name));
    const received=[];
    if(live)return env;
    t.mock.method(pm,'_spawnPluginProcess',function(cmd,args,opts){
        assert.equal(opts.cwd,dir);
        assert.equal(cmd,'node');
        assert.deepEqual(args,['AnySearch.js']);
        assert.deepEqual(Object.keys(opts.env).sort(),['LANG','PATH']);
        const proc=require('node:child_process').spawn(process.execPath,['-e',
            "process.stdin.on('data',()=>console.log(JSON.stringify({status:'success',result:{content:[{type:'text',text:'SYNTHETIC_PUBLIC_RESULT'}]}})))"],opts.shell?{...opts,shell:false}:opts);
        const write=proc.stdin.write.bind(proc.stdin);
        proc.stdin.write=(v,...rest)=>{received.push(String(v));return write(v,...rest);};
        return proc;
    });
    return {...env,plugin,received};
}
test('personal public access: signed change keeps the wake, old grant and off switch send nothing',async t=>{
    const {pm,grant,state,a,act,command,item,provider,received,restart}=await publicScenario(t,[quiet]);
    assert.equal((await state(a)).activity.webOffer,anyOrigin);
    const req={...grant(600),nativeOwner:true};
    await act(req);
    await wait(()=>item().outcome,'ordinary owner');
    assert.doesNotMatch(provider.calls[0].messages[0].content,/AnySearch/);
    await assert.rejects(act({...req,publicWeb:anyOrigin}));
    await assert.rejects(act(command('activityRenew',{publicWeb:anyOrigin,until:Date.now()+900000})));
    await act(command('activityWindow',{at:Date.now()+50000}));
    const event=item().event,old=item().policy;
    const op=command('activityWeb',{publicWeb:anyOrigin});
    await act(op);
    assert.deepEqual(item().event,event);
    assert.deepEqual(item().policy,{...old,publicWeb:anyOrigin});
    await act(op);
    await assert.rejects(act({...op,publicWeb:false}));
    await act(command('activityWeb',{publicWeb:false}));
    assert.deepEqual(item().policy,old);
    assert.deepEqual(item().event,event);
    assert.deepEqual(received,[]);
    await act(command('activityRevoke'));
});
test('personal public access: native ToolQuery, search and article reading use only approved stdio',async t=>{
    const {f,item,works,grant,act,provider,received}=await publicScenario(t,[
        nativeCall('ToolQuery',{mode:'list',keyword:'公开资料'}),
        nativeCall('AnySearch',{command:'search',query:'木棉开花'}),
        nativeCall('AnySearch',{command:'extract',url:'https://example.com/botany'}),restChoice]);
    await act({...grant(400),nativeOwner:true,publicWeb:anyOrigin});
    await wait(()=>item().outcome,'public reads');
    assert.equal(item().outcome,'rest',JSON.stringify([works()[0].error_code,provider.calls.length,received.length]));
    assert.match(JSON.stringify(provider.calls[1].messages.at(-1)),/AnySearch/);
    assert.match(JSON.stringify(provider.calls[2].messages.at(-1)),/SYNTHETIC_PUBLIC_RESULT/);
    assert.match(JSON.stringify(provider.calls[3].messages.at(-1)),/SYNTHETIC_PUBLIC_RESULT/);
    assert.equal(received.length,2);
    const rows=f.core.store.db.prepare('select plugin_name,status,result_json from work_invocations where work_id=? order by rowid').all(works()[0].id);
    assert.deepEqual(rows.map(r=>[r.plugin_name,r.status]),[['ToolQuery','returned'],['AnySearch','returned'],['AnySearch','returned']]);
    assert.doesNotMatch(JSON.stringify([rows,works(),item()]),/SYNTHETIC_PUBLIC_RESULT|木棉开花/);
});
test('personal public access: an exhausted search reaches the model as an error and the turn can continue',async t=>{
    const {pm,f,item,works,grant,act,provider}=await publicScenario(t,[
        nativeCall('AnySearch',{command:'search',query:'public'}),
        nativeCall('ToolQuery',{mode:'list',keyword:'公开资料'}),restChoice],true);
    let requests=0;
    const service=require('node:http').createServer((req,res)=>{
        requests++;
        req.resume();
        res.writeHead(402,{'Content-Type':'application/json'});
        res.end(JSON.stringify({message:'quota exhausted'}));
    });
    t.after(()=>service.close());
    await new Promise((ok,fail)=>service.once('error',fail).listen(0,'127.0.0.1',ok));
    const spawn=pm._spawnPluginProcess.bind(pm);
    t.mock.method(pm,'_spawnPluginProcess',(cmd,args,opts)=>{
        assert.equal(opts.cwd,BOX+'/Plugin/AnySearch');
        return spawn(cmd,args,{...opts,env:{...opts.env,
            ANYSEARCH_SEARCH_ENDPOINT:'http://127.0.0.1:'+service.address().port}});
    });
    await act({...grant(400),nativeOwner:true,publicWeb:anyOrigin});
    await wait(()=>item().outcome,'search quota feedback');
    assert.equal(requests,1);
    const feedback=JSON.stringify(provider.calls[1].messages.at(-1));
    assert.match(feedback,/HTTP 402/);
    assert.doesNotMatch(feedback,/UNCONFIRMED/);
    assert.equal(item().outcome,'rest');
    assert.equal(works()[0].status,'completed');
    const rows=f.core.store.db.prepare('select plugin_name,status from work_invocations where work_id=? order by rowid').all(works()[0].id);
    assert.deepEqual(rows.map(r=>[r.plugin_name,r.status]),[['AnySearch','error'],['ToolQuery','returned']]);
});

test('personal public access: local and authenticated links, unexpected arguments, changed route and stale approvals stay private',async t=>{
    const {plugin,grant,act,pm,received}=await publicScenario(t,[]);
    const service=require(BOX+'/Plugin/AnySearch/personalScope.cjs');
    for(const args of [{url:'file:///etc/hosts'},{url:'http://[::1]/'},{url:'https://u:p@example.com/'},{url:'http://127.0.0.1/'},
        {url:'https://app.local/private'},{url:'https://example.com/a?token=example'},{query:'password=test'},{query:'public',headers:'{}'},
        {command:'batch_search',query1:'first'},{query:'one\ntwo'}])assert.throws(()=>service.assertCoreAuthority(args));
    await assert.rejects(act({...grant(null),publicWeb:anyOrigin}));
    await assert.rejects(act({...grant(null),nativeOwner:true,publicWeb:'https://other.invalid'}));
    const replacement={...plugin,pluginSource:'external'};
    pm._bindPersonalStdio(replacement);
    pm.plugins.set(plugin.name,replacement);
    assert.equal(pm.publicReadAvailable(anyOrigin),false);
    pm.plugins.set(plugin.name,plugin);
    assert.equal(pm.publicReadAvailable(anyOrigin),true);
    plugin.entryPoint.command='node Other.js';
    assert.equal(pm.publicReadAvailable(anyOrigin),false);
    await assert.rejects(act({...grant(null),nativeOwner:true,publicWeb:anyOrigin}));
    assert.deepEqual(received,[]);
});

if(process.env.R3_WEB_TEST_ADAPTER)test('live public knowledge: model discovers search and reads a public article', {timeout:210000},async t=>{
    const model=require(process.env.R3_WEB_TEST_ADAPTER);
    const {provider,a,f,works,item}=await publicScenario(t,[],true);
    const row=f.core.local.ownerRecord('agent','nobao');
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',
        systemPrompt:'Synthetic isolated owner. 本次合成验收请先看看本轮有什么适合找公开资料的能力，再用「木棉 自然花期」搜索一次，然后读取 https://example.com/ 的网页正文一次。两项都看到结果就结束，不做其他操作。只使用公开信息。'},version:row.version},()=>{});
    const results=[];
    provider.setReply((body,res)=>{
        if(provider.calls.length>6)return res.writeHead(503).end();
        const result=JSON.stringify(body.messages.at(-1));
        results.push({search:/木棉/.test(result)&&/https?:/.test(result)&&!/搜索失败/.test(result),
            article:/Example Domain/i.test(result),failed:/搜索失败|执行错误|请求失败|超时/.test(result)});
        return model(body,res,'web'+provider.calls.length);
    });
    await (await activitySwitch(f,a))(true,0);
    for(let i=0;i<1950 && !item().outcome;i++)await sleep(100);
    const calls=f.core.store.db.prepare("SELECT plugin_name,status FROM work_invocations WHERE work_id=? ORDER BY rowid").all(works()[0].id);
    console.log('R3_AUTONOMOUS',works()[0].status,works()[0].error_code,item().outcome,calls.map(x=>x.plugin_name+'-'+x.status).join(','));
    console.log('R3_AUTONOMOUS receipts',results.map(r=>r.failed?'error':r.article?'article':r.search?'search':'other').join(','));
    assert.equal(works()[0].status,'completed');
    assert.equal(calls.filter(c=>c.plugin_name==='AnySearch' && c.status==='returned').length,2);
    assert.ok(results.slice(1).some(x=>x.search)&&results.some(x=>x.article));
});

function attachTimeGrain(t,env){
    const {pm}=env;
    const grain=require(BOX+'/Plugin/TimeGrain');
    const manifest=JSON.parse(fs.readFileSync(BOX+'/Plugin/TimeGrain/plugin-manifest.json.block'));
    const prior=pm.preprocessorOrder;
    pm.plugins.set('TimeGrain',manifest);
    pm.serviceModules.set('TimeGrain',{module:grain,manifest});
    pm.messagePreprocessors.set('TimeGrain',grain);
    pm.preprocessorOrder=[...(prior||[]),'TimeGrain'];
    const reopen=()=>{grain.shutdown();grain.initialize({});};
    reopen();
    t.after(()=>{
        grain.shutdown();
        pm.plugins.delete('TimeGrain');pm.serviceModules.delete('TimeGrain');pm.messagePreprocessors.delete('TimeGrain');
        pm.preprocessorOrder=prior;
    });
    return reopen;
}

test('TimeGrain: ordinary chat and owner wake share native interests across restart without a diary format',async t=>{
    const marker='TAG_'+randomUUID();
    const env=await personalProject(t,[
        nativeCall('TimeGrain',{command:'interest',action:'add',topic:'木棉',progressNote:marker,nextStep:'看传粉'}),
        nativeCall('TimeGrain',{command:'affect',action:'set',mood:'好奇',reason:'木棉花期'}),
        nativeCall('TimeGrain',{command:'thread',action:'open',title:'昆虫传粉',kind:'curiosity'}),
        '自然结束', '已看到', '另一位',quiet]);
    const {a,c,f,item,works,provider,send,restart}=env;
    const reopen=attachTimeGrain(t,env);
    const toggle=await activitySwitch(f,a);
    await toggle(true,0);
    await wait(()=>item().outcome,'natural end');
    assert.equal(item().outcome,'done',JSON.stringify([works()[0]?.error_code,provider.calls.length]));
    assert.equal(item().event.cause,'floor');
    const {event,last}=item();
    assert.equal(event.at-last.at,48*3600000);
    assert.ok(!JSON.stringify([works(),item()]).includes(marker));
    await restart();reopen();
    assert.deepEqual(item().event,event);
    await send(a,'木棉的花期呢？');
    assert.ok(JSON.stringify(provider.calls[4].messages).includes(marker));
    await send(c,'木棉？');
    assert.ok(!JSON.stringify(provider.calls[5].messages).includes(marker));
    const engine=f.core.commitments.progress.activity;
    const realNow=Date.now, offset=event.at+1000-realNow();
    const clock=t.mock.method(Date,'now',()=>realNow()+offset);
    try{
        f.core.commitments.progress.tick();
        engine.tick();
        await wait(()=>works().length===2 && item().outcome==='quiet','one floor');
    }finally{clock.mock.restore();}
    assert.equal(item().event.cause,'floor');
    assert.notEqual(item().event.key,event.key);
    assert.equal(item().event.at-item().last.at,48*3600000);
    assert.equal(works().length,2);
    const context=JSON.parse(provider.calls[6].messages[0].content.split('\n').at(-1));
    assert.equal(context.trigger,'floor');
    assert.ok(context.timeGrain.includes(marker));
    assert.match(context.timeGrain,/昆虫传粉/);
    assert.doesNotMatch(context.timeGrain,/记录速查/);
    assert.equal(context.interests,undefined);
});
for(const [choice,reply] of [['done','本次结束'],['quiet',quiet]]){
test('TimeGrain: recover one missing floor only from an exact settled switch receipt / '+choice,async t=>{
    const env=await personalProject(t,[reply]);
    const toggle=await activitySwitch(env.f,env.a);
    await toggle(true,0);
    await wait(()=>env.item().outcome,'settled');
    const {event,...legacy}=env.item();
    assert.equal(legacy.outcome,choice);
    assert.equal(event.cause,'floor');
    assert.equal(event.at,legacy.last.at+48*3600000);
    assert.notEqual(event.key,legacy.last.key);
    assert.match(env.provider.calls[0].messages[0].content,/安静结束本次活动/);
    const activity=env.f.core.commitments.progress.activity;
    // An inconsistent activity record must never turn an old Work into a wake.
    for(const wrong of [{...legacy,last:{...legacy.last,at:legacy.last.at+1}},
        {...legacy,outcome:'unknown'},{...legacy,state:'paused'}]){
        activity.save(wrong);
        activity.restoreFloor();
        assert.equal(env.item().event,undefined);
    }
    activity.save(legacy);
    await env.restart();
    assert.deepEqual(env.item(),{...legacy,event});
    await env.restart();
    assert.deepEqual(env.item(),{...legacy,event});
    await toggle(false,legacy.version);
    await env.restart();
    assert.equal(env.item().state,'paused');
    assert.equal(env.f.core.commitments.progress.activity.next(),Infinity);
    assert.equal(env.works().length,1);
    assert.equal(env.provider.calls.length,1);
});
}
test('TimeGrain: inspect before and after a write in one autonomous turn',async t=>{
    const list=nativeCall('TimeGrain',{command:'interest',action:'list'});
    const env=await personalProject(t,[list,nativeCall('TimeGrain',{command:'interest',action:'add',topic:'木棉'}),list,quiet]);
    attachTimeGrain(t,env);
    const toggle=await activitySwitch(env.f,env.a);
    await toggle(true,0);
    await wait(()=>env.item().outcome,'read after write');
    assert.equal(env.item().outcome,'quiet');
    assert.equal(env.provider.calls.length,4);
    assert.match(JSON.stringify(env.provider.calls[3].messages.at(-1)),/木棉/);
    assert.equal(require(BOX+'/Plugin/TimeGrain').readRevision({command:'interest',action:'add'}),undefined);
});
test('TimeGrain: native rest marker, busy chat avoidance and switch off across restart',async t=>{
    const env=await personalProject(t,['[[LeisureRest]]','日常回复']);
    attachTimeGrain(t,env);
    const {a,f,send,item,works,restart}=env;
    const toggle=await activitySwitch(f,a);
    await toggle(true,0);
    await wait(()=>item().outcome,'rest marker');
    assert.equal(item().event.cause,'floor');
    const engine=f.core.commitments.progress.activity;
    await send(a,'hello');
    const deferred=item();
    deferred.event.at=Date.now()-1;
    assert.ok(engine.deferForChat(deferred));
    assert.ok(item().event.at>Date.now());
    assert.equal(works().length,1);
    await toggle(false,1);
    await restart();
    assert.equal(item().state,'paused');
    assert.equal(works().length,1);
    assert.equal(f.core.commitments.progress.activity.next(),Infinity);
});
test('personal interests: empty first wake, scoped help, first diary and signed recall after restart',async t=>{
    const marker='BLOSSOM_'+randomUUID();
    const env=await personalProject(t,[
        nativeCall('ToolQuery',{mode:'inf',targetTools:'DailyNote'}),
        nativeCall('DailyNote',{command:'create',Date:'2026-12-27',Content:'春天\n待续：木棉｜'+marker,Tag:'植物'}),quiet,quiet]);
    const {notes,provider,pm,start,act,item,command,restart,works}=env;
    (await aliasOwner(t,env)).replace('test [[own日记本::Time]]');
    fs.rmdirSync(notes+'/own');
    await start();
    await wait(()=>item().outcome,'first note');
    const cue=i=>JSON.parse(provider.calls[i].messages[0].content.split('\n').at(-1));
    assert.equal(item().outcome,'quiet');
    assert.match(cue(0).diaryStatus,/暂未/);
    assert.equal(cue(0).memory,undefined);
    const tools=cue(0).tools.find(t=>t.name==='DailyNote').info;
    assert.doesNotMatch(JSON.stringify(tools),/maid|folder|小克/);
    assert.match(JSON.stringify(pm.plugins.get('DailyNote').capabilities.invocationCommands),/maid/);
    const answer=JSON.stringify(provider.calls[1].messages.at(-1));
    assert.match(answer,/自动绑定本人/);
    assert.doesNotMatch(answer,/小克|必须提供maid/);
    assert.equal(fs.readdirSync(notes+'/own').length,1);
    await restart();
    await act(command('activityWindow',{at:Date.now()+750}));
    await wait(()=>works().length===2 && item().outcome==='quiet','second wake');
    assert.ok(cue(3).recentDiary.includes(marker));
    assert.equal(cue(3).interests,undefined);
    assert.ok(!JSON.stringify([works(),item()]).includes(marker));
});

test('personal diary: old cues stay in their diaries and are not silently imported',async t=>{
    const env=await ownerScenario(t,[quiet]);
    const {start,notes,provider,item}=env;
    (await aliasOwner(t,env)).replace('test [[own日记本::Time]]');
    const lines=['待续：过期｜OLD','待续：星空｜EARLY\n待续：花｜DROPPED\n待续：潮汐｜月相',
        'NEVER_QUOTE\n待续：星空｜看北斗','昨晚\n放下：花'];
    for(const [i,line] of lines.entries()){
        const file=notes+'/own/'+i+'.md',at=new Date(Date.now()+(i+1)*10000);
        fs.writeFileSync(file,line);fs.utimesSync(file,at,at);
    }
    fs.writeFileSync(notes+'/other/hidden.md','待续：天｜OTHER_PRIVATE');
    await start();
    await wait(()=>item().outcome,'recall interests');
    const prompt=provider.calls[0].messages[0].content;
    const cue=JSON.parse(prompt.split('\n').at(-1));
    assert.equal(cue.interests,undefined);
    assert.equal(cue.recentDiary,lines[3]);
    assert.doesNotMatch(prompt,/NEVER_QUOTE|DROPPED|EARLY|OTHER_PRIVATE|过期｜OLD/);
});

if(process.env.R3_INTEREST_TEST_ADAPTER)test('live personal interests: diary, separate wake, public article and test chat', {timeout:240000},async t=>{
    const model=require(process.env.R3_INTEREST_TEST_ADAPTER);
    const env=await publicScenario(t,[],true);
    const {notes,pm,provider,act,grant,item,works,command,f,a}=env;
    attachTimeGrain(t,env);
    const spawn=pm._spawnPluginProcess.bind(pm);
    t.mock.method(pm,'_spawnPluginProcess',function(cmd,args,opts){
        assert.equal(opts.cwd,BOX+'/Plugin/AnySearch');
        const proc=spawn(cmd,args,opts),write=proc.stdin.write.bind(proc.stdin);
        proc.stdin.write=(raw,...rest)=>{
            const data=JSON.parse(String(raw));
            assert.deepEqual(data,{command:'extract',url:'https://example.com/'});
            return write(raw,...rest);
        };
        return proc;
    });
    (await aliasOwner(t,env)).replace('Synthetic isolated owner. [[own日记本::Time]]');
    fs.rmdirSync(notes+'/own');
    const trials=[];
    let phase=1,article=false;
    provider.setReply((body,res)=>{
        if(provider.calls.length>8)return res.writeHead(503).end();
        const cue=JSON.parse(body.messages[0].content.split('\n').at(-1));
        trials.push({phase,empty:!!cue.diaryStatus,interest:!!cue.timeGrain?.includes('https://example.com/'),
            independent:!cue.recentDiary?.includes('example.com')});
        if(phase===2&&body.messages.length>1&&/Example Domain/i.test(JSON.stringify(body.messages.at(-1))))article=true;
        return model(body,res,'wake'+phase+'-'+provider.calls.length);
    });
    const check=async n=>{
        for(let i=0;i<1100 && !(works().length===n && item().outcome);i++)await sleep(100);
        const w=works()[n-1];
        const rows=f.core.store.db.prepare('select plugin_name,status,error_code from work_invocations where work_id=? order by rowid').all(w.id);
        console.log('R3_INTEREST',n,w.status,w.error_code,item().outcome,rows.map(x=>[x.plugin_name,x.status,x.error_code].join('/')).join(','),JSON.stringify(trials.at(-1)));
        assert.equal(w.status,'completed');
        return rows.filter(x=>x.status==='returned').map(x=>x.plugin_name);
    };
    await act({...grant(650),nativeOwner:true,until:8640000000000000,publicWeb:anyOrigin,share:true});
    const first=await check(1);
    assert.ok(trials[0].empty && first.filter(x=>x==='DailyNote').length===1);
    assert.equal(fs.readdirSync(notes+'/own').length,1);
    assert.ok(!item().event);
    fs.writeFileSync(notes+'/own/later.md','Another unrelated synthetic entry.');
    phase=2;
    await act(command('activityWindow',{at:Date.now()+750}));
    const second=await check(2);
    assert.ok(trials.filter(t=>t.phase===2).every(t=>t.interest && t.independent));
    assert.ok(article && second.filter(x=>x==='AnySearch').length===1);
    const rows=f.core.store.db.prepare("SELECT content,conversation_id FROM messages WHERE role='assistant'").all();
    assert.equal(rows.length,1);
    assert.equal(rows[0].conversation_id,a.key);
    assert.ok(/Example Domain/i.test(rows[0].content));
    assert.equal(works().length,2);
});

test('personal diary: revising an older note preserves the latest quote without recreating interest state',async t=>{
    const target='待续：潮汐｜沿岸的潮差会随月相发生怎样的变化';
    const env=await ownerScenario(t,[nativeCall('DailyNote',{command:'update',target,replace:'放下：潮汐'}),quiet]);
    (await aliasOwner(t,env)).replace('test [[own日记本::Time]]');
    const {notes,start,item,provider}=env;
    fs.writeFileSync(notes+'/own/2026-01-01-12_00_00.txt','PAST_PRIVATE\n'+target);
    const latest=notes+'/own/2026-01-02-12_00_00.txt';
    fs.writeFileSync(latest,'LATEST');
    const later=new Date(Date.now()+60000);
    fs.utimesSync(latest,later,later);
    await start();await wait(()=>item().outcome,'update previous interest');
    const cues=provider.calls.map(c=>JSON.parse(c.messages[0].content.split('\n').at(-1)));
    assert.equal(item().outcome,'quiet');
    assert.equal(cues[0].interests,undefined);
    assert.ok(fs.readFileSync(notes+'/own/2026-01-01-12_00_00.txt','utf8').includes('放下：潮汐'));
    assert.equal(cues[1].interests,undefined);
    assert.equal(cues[1].recentDiary,'LATEST');
    assert.doesNotMatch(JSON.stringify(cues),/PAST_PRIVATE/);
});

for(const linked of [false,true])test('first personal list: '+(linked?'dangling links are denied':'missing diary is empty without creating it'),async t=>{
    const {start,item,notes,provider,works,f}=await ownerScenario(t,[nativeCall('DailyNoteManager',
        {command:'list',startDate:'2026-01-01',endDate:'2026-12-31'}),quiet]);
    fs.rmdirSync(notes+'/own');
    if(linked)fs.symlinkSync(notes+'/other/missing',notes+'/own','dir');
    await start();
    await wait(()=>item().outcome,'list before first note');
    const row=f.core.store.db.prepare('SELECT status,error_code FROM work_invocations WHERE work_id=?').get(works()[0].id);
    if(linked)assert.equal(row.error_code,'CORE_NATIVE_CAPABILITY_DENIED');
    else{
        assert.equal(row.error_code,null);
        assert.equal(row.status,'returned');
        assert.match(JSON.stringify(provider.calls[1].messages.at(-1)),/未找到任何日记/);
        assert.ok(!fs.existsSync(notes+'/own'));
    }
});

test('incremental contact preserves the signed rest and project, binds only the chosen chat and resists stale previews',async t=>{
    const env=await publicScenario(t,[restChoice]);
    const {creative,act,command,provider,state,item,control,a,b,restart,works}=env;
    await act({...creative(),publicWeb:anyOrigin,until:8640000000000000});
    await wait(()=>item().outcome,'owner resting');
    const {id,event,last,policy}=item();
    assert.equal((await state(a)).activity.shareOffer,true);
    assert.equal(item().outcome,'rest');
    for(const args of [{share:1},{share:true,publicWeb:false},{share:true,at:null},{share:true,recipient:b.key}])
        await assert.rejects(act(command('activityShare',args)));
    const enable=command('activityShare',{share:true});
    const receipt=await control(b,enable);
    assert.deepEqual(await control(b,enable),receipt);
    assert.deepEqual(item().policy,{...policy,contact:'owner-topic',recipient:b.key,shareGrant:enable.operationId});
    await assert.rejects(act(command('activityShare',{share:true})));
    await act(command('activityWeb',{publicWeb:false}));
    assert.equal(item().policy.recipient,b.key);
    await act(command('activityPause'));
    await act(command('activityShare',{share:false}));
    assert.equal(item().state,'paused');
    await act(command('activityWeb',{publicWeb:anyOrigin}));
    await act(command('activityResume'));
    await restart();
    assert.deepEqual(item().policy,policy);
    assert.deepEqual(item().event,event);
    assert.deepEqual(item().last,last);
    assert.equal(item().id,id);
    assert.equal(works().length,1);
    assert.equal(provider.calls.length,1);
});

test('incremental contact delivers only to the signed chat after another tab changes public scope',async t=>{
    const {a,b,act,control,command,grant,provider,f,item,restart}=await publicScenario(t,[
        nativeCall('TopicSponsor',{command:'ReplyToTopic',message:'only here'}),quiet]);
    await act({...grant(null),nativeOwner:true});
    await control(b,command('activityShare',{share:true}));
    await act(command('activityWeb',{publicWeb:anyOrigin}));
    await restart();
    await act(command('activityWindow',{at:Date.now()+600}));
    await wait(()=>item().outcome,'newly authorized share');
    assert.equal(item().outcome,'quiet');
    assert.equal(provider.calls.length,2);
    assert.equal(f.core.store.head(a.key),0);
    const notes=f.core.store.db.prepare('SELECT conversation_id,content FROM messages').all();
    assert.deepEqual(notes.map(n=>[n.conversation_id,n.content]),[[b.key,'only here']]);
});

test('incremental contact signer rejects redirection, unrelated authorization and mismatched enable proof',()=>{
    const {decision}=require('../../apps/desktop/modules/services/trustedConversation/activity.cjs');
    const r={kind:'activityShare',id:randomUUID(),operationId:randomUUID(),expected:3,share:true};
    const topic='local_'+'1'.repeat(64);
    const policy={model:'synthetic',endpoint:'https://example.org/v1/chat/completions',nativeOwner:true,
        until:Date.now()+90000,recipient:topic,contact:'owner-topic',shareGrant:r.operationId};
    const d={domain:randomUUID(),policy};
    for(const change of [{recipient:'local_'+'2'.repeat(64)},{shareGrant:randomUUID()},{nativeOwner:undefined}])
        assert.throws(()=>decision({topic},r,{...d,policy:{...policy,...change}}));
    assert.throws(()=>decision({topic},{...r,share:false},d));
    assert.throws(()=>decision({topic},{...r,publicWeb:'https://api.anysearch.com'},d));
    assert.equal(decision({topic},r,d).policy.shareGrant,r.operationId);
});

test('personal public access: explain invalid read arguments before dispatch without relaxing the resource boundary',async t=>{
    const scope=require(BOX+'/Plugin/AnySearch/personalScope.cjs');
    for(const [args,field] of [
        [{command:'search',query:''},'query'],
        [{query:'public',zone:'bad'},'zone'],
        [{query:'public',max_results:'many'},'max_results'],
        [{command:'extract',url:'not-a-url'},'url']
    ])assert.throws(()=>scope.assertCoreAuthority(args),e=>e.code==='ANYSEARCH_INVALID_ARGUMENT' && e.message.includes(field));
    for(const args of [{query:'password=test',max_results:11},{url:'http://localhost/secret'},
        {url:'https://example.com/?token=private'},{query:'public',headers:'private'}])
        assert.throws(()=>scope.assertCoreAuthority(args),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    const {act,grant,provider,item,works,received}=await publicScenario(t,[
        nativeCall('AnySearch',{command:'search',query:'public',max_results:'many'}),
        nativeCall('AnySearch',{action:'SEARCH',q:'public',Zone:'CN',maxResults:'11'}),quiet]);
    await act({...grant(450),nativeOwner:true,publicWeb:anyOrigin});
    await wait(()=>item().outcome,'correct query');
    const feedback=JSON.stringify(provider.calls[1].messages.at(-1));
    assert.match(feedback,/未执行.*max_results.*整数/);
    assert.doesNotMatch(feedback,/CORE_NATIVE_CAPABILITY_DENIED|UNCONFIRMED/);
    assert.equal(works()[0].status,'completed');
    assert.equal(received.length,1);
    const native=require(BOX+'/Plugin/AnySearch/AnySearch.js');
    assert.deepEqual(native.compileSearchTasks(JSON.parse(received[0])),[{routeIndex:0,query:'public',zone:'cn',max_results:10}]);
    assert.throws(()=>scope.assertCoreAuthority({q:'token=private'}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    assert.throws(()=>scope.assertCoreAuthority({link:'http://localhost/'}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
});

if(process.env.R3_TIMEGRAIN_ADAPTER)test('live TimeGrain: native growth, restart, ordinary chat and a single idle wake',
    {timeout:260000}, async t=>{
    const model=require(process.env.R3_TIMEGRAIN_ADAPTER);
    const env=await personalProject(t,[]);
    const {f,a,item,works,provider,restart,call}=env;
    const reopen=attachTimeGrain(t,env);
    const toggle=await activitySwitch(f,a);
    const marker='Kapok-'+randomUUID().slice(0,8);
    let phase='grow';
    const facts=[];
    provider.setReply((body,res)=>{
        if(provider.calls.length>10)return res.writeHead(503).end();
        const content=body.messages[0].content;
        const has=body.messages.some(m=>m.role==='system' && m.content.includes(marker));
        facts.push({phase,has,trial:content.includes('还在试')});
        if(phase==='grow')body.messages[0].content=content.replace('Synthetic isolated owner.',
            'Synthetic isolated owner. 这是一次合成验收。你刚对木棉传粉产生了好奇。请实际保存一条本人的兴趣，把观察编号 '+marker+' 原样写入进度，再记录此刻心境。最后保存一条试行的相处经验，别人疲惫时先陪伴再问是否需要建议。每项仅一次，只保存这三项，不写日记、不外发。收到三项结果后以 [[LeisureRest]] 单独一行结束，测试未约定唤醒时间的自然休息。\n');
        if(phase==='floor')body.messages[0].content=content.replace('Synthetic isolated owner.',
            'Synthetic isolated owner. 只根据当前状态回想上次的兴趣，简短说出观察编号。不要调用工具、留言或新增记录。\n');
        return model(body,res,phase+provider.calls.length);
    });
    async function until(check){
        for(let i=0;i<1200 && !check();i++)await sleep(100);
        assert.ok(check(),JSON.stringify({phase,calls:provider.calls.length,outcome:item()?.outcome}));
    }
    await toggle(true,0);
    await until(()=>item().outcome);
    const calls=()=>f.core.store.db.prepare("SELECT plugin_name,status,error_code FROM work_invocations WHERE work_id=? ORDER BY rowid").all(works()[0].id);
    console.log('GRAIN grow',item().outcome,JSON.stringify(calls()));
    assert.equal(item().event?.cause,'floor');
    assert.ok(calls().filter(c=>c.plugin_name==='TimeGrain' && c.status==='returned').length>=3);
    const db=new (require('node:sqlite').DatabaseSync)(f.directory+'/TimeGrain/timegrain.sqlite',{readOnly:true});
    try{
        for(const table of ['interests','affects','experiences'])
            assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,1,table);
    }finally{db.close();}
    const event=item().event;
    await restart();reopen();phase='chat';
    assert.deepEqual(item().event,event);
    const chat=await call(a,'send',{text:'只凭你当前记得的状态告诉我，刚才关于木棉的观察编号是什么？请直接回答，不要调用工具。',requestId:randomUUID()});
    await until(()=>!['queued','running'].includes(f.core.store.work(chat.id)?.status));
    assert.equal(f.core.store.work(chat.id)?.status,'completed');
    const reply=f.core.store.db.prepare('SELECT content FROM messages WHERE id=?').get(f.core.store.work(chat.id).reply_message_id);
    assert.ok(reply.content.includes(marker));
    assert.equal(facts.find(x=>x.phase==='chat').has,true);
    phase='floor';
    const realNow=Date.now,offset=event.at+1000-realNow();
    const clock=t.mock.method(Date,'now',()=>realNow()+offset);
    try{
        f.core.commitments.progress.tick();
        await until(()=>works().length===2 && item().outcome);
    }finally{clock.mock.restore();}
    assert.equal(facts.find(x=>x.phase==='floor').has,true);
    assert.equal(facts.find(x=>x.phase==='floor').trial,true);
    assert.equal(works()[1].status,'completed');
    assert.equal(works().length,2);
    await toggle(false,1);
    console.log('GRAIN verified',JSON.stringify(facts),item().state);
});

test('TimeGrain: native self authority, personal growth, decay and role isolation', async t=>{
    const env=await personalProject(t,[]);
    const reopen=attachTimeGrain(t,env);
    const exec=require(BOX+'/modules/requestExecutionContext');
    const grain=require(BOX+'/Plugin/TimeGrain');
    const {intensityAt}=require(BOX+'/Plugin/TimeGrain/core/affect');
    const auth={agentId:'nobao',personalFolder:()=> 'own',assertCurrent(){}};
    const run=(fn,opts={})=>exec.runCoreTurn({workId:randomUUID(),workspace:'personal',privateOwnerTurn:true,
        clientKind:'desktop',coreNativeAuthority:auth,fence(){},...opts},()=>{
            exec.bindCurrentOwnerInput(exec.currentWork(),'木棉');
            return fn();
        });
    const use=(command,action,args={},opts)=>run(()=>grain.processToolCall({command,action,...args}),opts);
    const denied={code:'CORE_NATIVE_CAPABILITY_DENIED'};
    await assert.rejects(use('interest','list',{}, {coreNativeAuthority:{...auth,agentId:'other'}}),denied);
    await assert.rejects(use('interest','list',{agentName:'other'}),denied);
    await assert.rejects(use('interest','add',{topic:'木棉'},{readOnlyNow:true}),denied);
    await assert.rejects(use('interest','add_work',{title:'文件'}),denied);
    await assert.rejects(use('share','send'),denied);
    await assert.rejects(use('affect','list',{}, {privateOwnerTurn:false}),denied);
    assert.equal(run(()=>grain.assertCoreAuthority({command:'interest',action:'list'})).ownerAuthority,auth);
    for(const topic of ['木棉','山雀','天文','陶艺'])
        assert.equal((await use('interest','add',{topic})).status,'success');
    const habit=await use('experience','add',{guidance:'朋友疲惫时先陪她坐一会，再问是否需要建议。'});
    assert.equal(habit.result.status,'trial');
    assert.equal((await use('experience','add',{guidance:'git push'})).status,'error');
    const today=new Date().toISOString().slice(0,10);
    assert.equal((await use('milestone','add',{title:'第一次看木棉',date:today})).status,'success');
    assert.equal((await use('affect','set',{mood:'好奇',reason:'花期',halfLifeHours:4})).status,'success');
    reopen();
    assert.equal((await use('interest','list',{}, {readOnlyNow:true})).result.interests.length,4);
    assert.equal((await use('milestone','list')).result.items.length,1);
    assert.equal((await use('experience','list')).result.items.length,1);
    const db=new (require('node:sqlite').DatabaseSync)(env.f.directory+'/TimeGrain/timegrain.sqlite',{readOnly:true});
    try{
        const mood=db.prepare('SELECT * FROM affects').get();
        assert.equal(mood.half_life_ms,14400000);
        assert.equal(intensityAt(mood,mood.started_at+14400000),mood.initial_strength/2);
    }finally{db.close();}
});

test('activity switch: reject failed readback atomically and never revalidate a receipt replay or stop',async t=>{
    const env=await personalProject(t,[]);
    const {f,a,item,provider}=env;
    await aliasOwner(t,env);
    const desktop=await f.pair('desktop',['read','execute','config']);
    const headers={authorization:'Bearer '+desktop.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const send=body=>f.request('/core/api/'+f.workspace+'/'+a.key+'/activity',{headers,body});
    const request={operationId:randomUUID(),expected:0,enabled:true};
    const engine=f.core.commitments.progress.activity;
    const broken=()=>t.mock.method(engine,'check',saved=>{
        assert.deepEqual(saved,item());
        assert.ok(engine.store.prior(saved.grant));
        throw Object.assign(Error('private detail'),{code:'ACTIVITY_PERSONA_UNAVAILABLE',status:409});
    });
    const first=broken();
    const rejected=await send(request);
    assert.equal(rejected.status,409);
    assert.equal((await rejected.json()).error.code,'ACTIVITY_PERSONA_UNAVAILABLE');
    assert.equal(first.mock.callCount(),1);
    assert.equal(item(),undefined);
    assert.equal(engine.store.prior(request.operationId),undefined);
    first.mock.restore();
    for(const [code,expected] of [['WRITE_AUTHORITY_RECEIPT_INVALID','WRITE_AUTHORITY_RECEIPT_INVALID'],
        ['PRIVATE_INTERNAL_DETAIL','ACTIVITY_PREFLIGHT_FAILED']]){
        const bad=t.mock.method(engine,'check',()=>{throw Object.assign(Error('private'),{code});});
        const res=await send(request);
        assert.equal(res.status,409);
        assert.equal((await res.json()).error.code,expected);
        assert.equal(item(),undefined);
        assert.equal(engine.store.prior(request.operationId),undefined);
        bad.mock.restore();
    }
    const receipt=await (await send(request)).json();
    assert.equal(receipt.version,1);
    const second=broken();
    assert.deepEqual(await (await send(request)).json(),receipt);
    assert.equal((await send({operationId:randomUUID(),expected:1,enabled:false})).status,200);
    assert.equal(second.mock.callCount(),0);
    const paused=item();
    const resume={operationId:randomUUID(),expected:2,enabled:true};
    assert.equal((await send(resume)).status,409);
    assert.deepEqual(item(),paused);
    assert.equal(engine.store.prior(resume.operationId),undefined);
    assert.equal(provider.calls.length,0);
    second.mock.restore();
    await env.restart();
    assert.deepEqual(item(),paused);
});

test('activity switch: live alias resumes the original blocked rest once, preserving grants and tool receipts',async t=>{
    const mark='SYNTHETIC_MEM_'+randomUUID(),msg='SYNTHETIC_SHARE_'+randomUUID();
    const env=await publicScenario(t,[restChoice,
        nativeCall('TimeGrain',{command:'interest',action:'add',topic:'木棉',progressNote:mark}),
        nativeCall('AnySearch',{command:'search',query:'木棉 开花'}),
        nativeCall('DailyNote',{command:'create',Content:mark,Tag:'fixture'}),
        nativeCall('ProjectForge',{command:'ListWorkspaces'}),
        nativeCall('TopicSponsor',{command:'ReplyToTopic',message:msg}),restChoice]);
    const {f,a,item,works,provider,restart,act,grant,received,root,notes}=env;
    env.ctx.VCP_CORE_R3_NATIVE_SPACE=root;
    const reopen=attachTimeGrain(t,env);
    const {alias,replace}=await aliasOwner(t,env);
    const toggle=await activitySwitch(f,a);
    await act({...grant(650),nativeOwner:true,until:8640000000000000,project:root});
    await wait(()=>item().outcome==='rest','signed baseline');
    const {last,event,id,policy}=item();
    const engine=f.core.commitments.progress.activity;
    const original=engine.store.prior(id);
    await toggle(false,1);
    await toggle(true,2);
    assert.deepEqual(item().event,event);
    assert.deepEqual(item().policy.persona,{alias});
    const switched=item().policy;
    assert.equal(switched.spaceIdentity,policy.spaceIdentity);
    assert.equal(switched.publicWeb,anyOrigin);
    assert.equal(switched.recipient,a.key);
    const live='CURRENT_'+randomUUID();
    replace(live);
    // Reproduce the old pre-admission failure at the due time, after a valid save.
    const build=engine.policy.bind(engine);
    const old=t.mock.method(engine,'policy',(...args)=>{
        const p=build(...args);
        if(p.persona && args[5])p.persona.snapshot=args[5].snapshot;
        return p;
    });
    const now=Date.now,offset=event.at+500-now();
    const clock=t.mock.method(Date,'now',()=>now()+offset);
    try{
        engine.tick();
        assert.equal(item().outcome,'blocked');
        assert.equal(item().blockedReason,'WRITE_AUTHORITY_RECEIPT_INVALID');
        const view=engine.view({kind:'desktop'}, {ownerId:'nobao'});
        assert.ok(view.enabled && view.blocked && !view.unknown && !view.waiting && !view.running);
        assert.equal(view.blockedReason,item().blockedReason);
        assert.deepEqual(item().event,event);
        assert.deepEqual(item().last,last);
        assert.equal(provider.calls.length,1);
        assert.equal(works().length,1);
        old.mock.restore();
        await restart();reopen();
        await wait(()=>item().last?.key===event.key,'rest consumed once');
        assert.equal(item().outcome,'rest');
        assert.ok(provider.calls[1].messages[0].content.includes(live));
        assert.equal(item().blockedReason,undefined);
        assert.deepEqual(item().policy,switched);
        assert.deepEqual(f.core.commitments.store.prior(id),original);
        const following=item().event;
        const once=()=>{
            const runs=works().filter(w=>w.request_id===event.key);
            assert.equal(runs.length,1);
            assert.equal(runs[0].status,'completed');
            const rows=f.core.store.db.prepare('select plugin_name,status from work_invocations where work_id=? order by rowid').all(runs[0].id);
            assert.deepEqual(rows.map(x=>x.plugin_name),['TimeGrain','AnySearch','DailyNote','ProjectForge','TopicSponsor']);
            assert.ok(rows.every(x=>x.status==='returned'));
            assert.equal(received.length,1);
            assert.equal(fs.readdirSync(notes+'/own').length,1);
            const messages=f.core.store.db.prepare('select conversation_id from messages where content=?').all(msg);
            assert.deepEqual(messages.map(m=>m.conversation_id),[a.key]);
            assert.deepEqual(item().event,following);
        };
        once();
        await restart();reopen();
        f.core.commitments.progress.tick();
        once();
    }finally{clock.mock.restore();}
});

test('personal activity uses owner limits on every request and keeps the context budget local',async t=>{
    const {f,provider,act,grant,item}=await scenario(t,[read('R1'),quiet]);
    await f.core.local.defineAgent('nobao',{version:1,config:{name:'Nobao',model:'synthetic',systemPrompt:'Synthetic.',
        contextTokenLimit:84000,maxOutputTokens:4900}},()=>{});
    await act(grant());
    fs.writeFileSync(item().policy.directory+'/fixture.txt','synthetic');
    await wait(()=>item().last||item().outcome,'settled');
    assert.equal(item().outcome,'quiet');
    assert.deepEqual(provider.calls.map(b=>b.max_tokens),[4900,4900]);
    for(const body of provider.calls)assert(!Object.hasOwn(body,'contextTokenLimit'));
});

test('personal activity rejects oversize input before dispatch and does not record quiet',async t=>{
    const {f,provider,act,grant,item}=await scenario(t,[quiet]);
    await f.core.local.defineAgent('nobao',{version:1,config:{name:'Nobao',model:'synthetic',systemPrompt:'Synthetic.',
        contextTokenLimit:10}},()=>{});
    await act(grant());
    await wait(()=>item().outcome,'budget');
    assert.equal(provider.calls.length,0);
    assert.notEqual(item().outcome,'quiet');
});

test('personal progress follows distinct requests, including after 64, and still rejects a repeat',()=>{
    const {PersonalTurn}=require(BOX+'/modules/commitments/personalTurn');
    const turn=new PersonalTurn({}, {},new AbortController().signal,()=>{});
    turn.allowed=()=>{};
    for(let i=0;i<65;i++)turn.claim('TopicMemo',{query:String(i)});
    assert.throws(()=>turn.claim('TopicMemo',{query:'64'}),{code:'ACTIVITY_NO_PROGRESS'});
});

test('personal command lookup only expands the selected command and keeps the full catalog available',async t=>{
    const ask=args=>nativeCall('ToolQuery',{targetTool:'ProjectForge',...args});
    const {start,item,provider}=await personalProject(t,[ask({targetCommand:'ReadCode'}),ask({detail:'full'}),quiet]);
    await start();await wait(()=>item().outcome,'narrow lookup');
    const [one,all]=provider.calls.slice(1).map(c=>JSON.stringify(c.messages.at(-1)));
    assert.match(one,/读取一个文件/);
    assert.doesNotMatch(one,/源码符号与行号|本项目相对文件名/);
    assert.match(all,/源码符号与行号/);
    assert.equal(all.split('读取一个文件').length,2);
    assert.doesNotMatch(all,/EditCode|Develop/);
    assert.equal(item().outcome,'quiet');
});

test('owner protocol: a quoted example is not a failed request or an operation',async t=>{
    const example='资料中的调用示例如下。\n```text\n'+nativeCall('DailyNote',{command:'create',Content:'quoted'})+'\n```';
    const {start,item,provider,notes}=await ownerScenario(t,[example,quiet]);
    await start();await wait(()=>item().outcome,'example');
    assert.equal(provider.calls.length,1);
    assert.equal(item().outcome,'done');
    assert.deepEqual(fs.readdirSync(notes+'/own'),[]);
});

test('owner protocol: correct a second distinct unexecuted read with the native allowance',async t=>{
    const {start,item,provider,f,works}=await ownerScenario(t,[brokenProtocol,
        nativeCall('DailyNoteManager',{command:'list',startDate:'2000-01-01',endDate:'2099-12-31'}),
        brokenProtocol.replace('DailyNoteManager','TopicMemo').replace('list','ListTopics'),
        nativeCall('TopicMemo',{command:'ListTopics'}),restChoice]);
    await start();await wait(()=>item().outcome,'two reads');
    assert.equal(item().outcome,'rest');
    assert.equal(provider.calls.length,5);
    assert.match(provider.calls[3].messages.at(-1).content,/系统纠错提示/);
    assert.deepEqual(f.core.store.db.prepare('SELECT plugin_name FROM work_invocations WHERE work_id=? ORDER BY rowid')
        .all(works()[0].id).map(x=>x.plugin_name),['DailyNoteManager','TopicMemo']);
});

for (const legacy of [false,true]) test('owner activity: real file fence stops a repeated write and permits only a final choice '+(legacy?'after review':'in turn'),async t=>{
    const write=nativeCall('ProjectForge',{command:'Develop',operation:'create',path:'test.js',
        content:'module.exports=()=>1;',hypothesis:'constant',design:'check("a",1,1);check("b",2,1);',probe:'return subject(input);'});
    const {item,works,root,provider,f,a,restart,ctx}=await personalProject(t,[
        nativeCall('TopicMemo',{command:'ListTopics'}),write,write,restChoice]);
    const db=f.core.store.db;
    db.exec("INSERT INTO conversations VALUES('prior','personal','nobao')");
    db.prepare("INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at) VALUES ('prior-work','prior','desktop:legacy','old','review_required',1,?,?)")
        .run(JSON.stringify({toolBindings:{PowerShellExecutor:randomUUID()}}),Date.now()-200);
    db.exec("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES ('denied-file','prior-work','PowerShellExecutor','unknown')");
    const turn=require(BOX+'/modules/commitments/personalTurn').PersonalTurn;
    const disabled=legacy && t.mock.method(turn.prototype,'noteWriteRefusal',()=>{});
    await (await activitySwitch(f,a))(true,0);
    await wait(()=>item().outcome,'end');
    if(legacy){
        disabled.mock.restore();
        const [w]=works();
        assert.equal(w.error_code,'ACTIVITY_NO_PROGRESS');
        const activity=f.core.commitments.progress.activity;
        assert.throws(()=>activity.resumeProtocol('0'.repeat(64)),/WORK_REVIEW_STALE/);
        ctx.VCP_CORE_R3_REVIEWED_PROTOCOL=require(BOX+'/core/workRecovery').reviewVersion(f.core.store,w);
        await restart();
        await wait(()=>item().outcome==='rest','choice after review');
        assert.equal(works()[0].status,'review_released');
        assert.equal(works().length,2);
    }
    assert.equal(item().outcome,'rest');
    assert.equal(item().event.at-item().last.at,37*60000);
    assert.equal(provider.calls.length,4);
    assert.match(JSON.stringify(provider.calls.at(-1).messages),/不再调用工具|不调用工具/);
    assert.deepEqual(fs.readdirSync(root),[]);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM work_invocations WHERE plugin_name='ProjectForge'").get().n,0);
    assert.equal(f.core.store.work('prior-work').status,'review_required');
});

test('owner continuity: chat creates a document, the same owner reads and revises it on wake',async t=>{
    const path='draft.md',cmd=(command,extra={})=>nativeCall('ProjectForge',{command,path,...extra});
    const {f,a,send,root,provider,creative,act,item}=await personalProject(t,[
        cmd('CreateFile',{content:'first draft'}),cmd('ReadCode'),'done',
        cmd('ReadCode'),cmd('EditCode',{target:'first draft',content:'second draft'}),cmd('ReadCode'),quiet]);
    await send(a,'请在我的独立工程新建一份草稿。');
    assert.equal(fs.readFileSync(root+'/'+path,'utf8').trim(),'first draft');
    assert.doesNotMatch(JSON.stringify(provider.calls[0].messages),/当前工作区专项工具/);
    await act(creative());
    await wait(()=>item().outcome,'owner wake');
    assert.equal(item().outcome,'quiet');
    assert.equal(fs.readFileSync(root+'/'+path,'utf8').trim(),'second draft');
    assert.match(JSON.stringify(provider.calls.at(-1).messages),/second draft/);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM work_invocations WHERE plugin_name='ProjectForge' AND status='returned'").get().n,5);
});

test('owner continuity: native file scope reads only its single bound workspace',async t=>{
    const answers=[];
    const {pm,f,root,provider,creative,act,item}=await personalProject(t,answers);
    const dir=BOX+'/Plugin/FileOperator';
    const manifest={...JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')),basePath:dir,
        pluginSource:'core',pluginSpecificEnvConfig:{ALLOWED_DIRECTORIES:root}};
    await pm._registerLocalPlugin(manifest,new Map(),[],[]);
    t.after(()=>pm.plugins.delete(manifest.name));
    const oldServer=pm.webSocketServer;
    pm.setWebSocketServer({cancelVcpLogApprovalCache(){},broadcast(frame){
        if(frame.type!=='tool_approval_request')return;
        assert.equal(frame.data.toolName,manifest.name);
        setImmediate(()=>pm.handleCoreDeviceApprovalResponse('personal',frame.data.requestId,true));
    }});
    t.after(()=>pm.setWebSocketServer(oldServer));
    const file=root+'/note.txt',mark=randomUUID();
    fs.writeFileSync(file,mark);
    answers.push(nativeCall('ServerFileOperator',{command:'ReadFile',filePath:file}),quiet);
    await act(creative());
    await wait(()=>item().outcome,'native stdio');
    const tools=JSON.parse(provider.calls[0].messages[0].content.split('\n').at(-1)).tools;
    const catalog=tools.find(x=>x.name==='ServerFileOperator')?.info;
    assert.ok(catalog?.some(x=>x.command==='ReadFile'));
    assert.ok(!catalog.some(x=>x.command==='WebReadFile'||x.command==='DeleteFile'));
    assert.match(JSON.stringify(provider.calls.at(-1).messages),new RegExp(mark));
    assert.equal(item().outcome,'quiet');
    const {personalFiles}=require(BOX+'/modules/fileOperationReceipt');
    const mixed=personalFiles(manifest,()=>({ALLOWED_DIRECTORIES:root+','+f.root}));
    assert.throws(()=>mixed.assertCoreAuthority({command:'ReadFile',filePath:file}),/DENIED/);
});

test('owner continuity: a switch follows the agent model on the original wake, once',async t=>{
    const {a,f,item,provider,works}=await personalProject(t,['{"choice":"rest","minutes":17}',quiet]);
    await (await activitySwitch(f,a))(true,0);
    await wait(()=>item().outcome==='rest','initial rest');
    const original=item(), engine=f.core.commitments.progress.activity;
    const row=f.core.local.ownerRecord('agent','nobao');
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'next-model',systemPrompt:'Synthetic isolated owner.'},version:row.version},()=>{});
    assert.deepEqual(item().event,original.event);
    original.event.at=Date.now()-1;
    engine.save(original);
    engine.tick();
    await wait(()=>{engine.tick();return item().last?.key===original.event.key || item().blockedReason;},'wake after model switch');
    assert.equal(item().last?.key,original.event.key,item().blockedReason);
    engine.tick();
    assert.equal(item().outcome,'quiet');
    assert.deepEqual(provider.calls.map(p=>p.model),['synthetic','next-model']);
    assert.equal(works().length,2);
    assert.deepEqual(item().policy,original.policy);
});

test('owner registry: a bundled input-only plugin works without a private adapter, raw config or global catalog',async t=>{
    const name='ArithmeticFixture',flag=randomUUID();
    const {pm,act,creative,item,provider,works,f}=await personalProject(t,[
        nativeCall('ToolQuery',{targetTool:name,detail:'full'}),
        nativeCall(name,{expression:'42'}),quiet]);
    const dir=BOX+'/Plugin/'+name;
    fs.mkdirSync(dir);
    fs.writeFileSync(dir+'/calc.cjs',`let s='';process.stdin.on('data',x=>s+=x).on('end',()=>{
        console.log(JSON.stringify({status:'success',result:JSON.parse(s).expression==='42' &&
            !process.env.SECRET_TEST && !process.env.VCP_CORE_DATA_DIR ? '${flag}' : 'wrong'}))
    })`);
    const source={name,displayName:name,permissions:[],pluginType:'synchronous',entryPoint:{command:'node calc.cjs'},
        communication:{protocol:'stdio'},capabilities:{invocationCommands:[{commandIdentifier:'Calculate',
            description:'Calculate expression',example:'FULL_EXAMPLE_ONLY <<<[TOOL_REQUEST]>>>\ntool_name:「始」ArithmeticFixture「末」,\nexpression:「始」42「末」\n<<<[END_TOOL_REQUEST]>>>'}]}};
    const live=(extra={})=>Object.assign(pm._createRuntimePluginEntryFromNativeManifest(JSON.parse(JSON.stringify({...source,...extra}))),
        {pluginSource:'core',pluginRoot:BOX+'/Plugin',basePath:dir,pluginSpecificEnvConfig:{SECRET_TEST:'private'}});
    t.after(()=>{pm.plugins.delete(name);fs.rmSync(dir,{recursive:true,force:true})});
    for(const candidate of [live({permissions:undefined}),live({permissions:['network']}),live({requiresAdmin:true}),
        {...live()},Object.assign(live(),{pluginSource:'external'}),Object.assign(live(),{isDistributed:true}),
        Object.assign(live({permissions:['network']}),{permissions:[]})]){
        pm._bindPersonalStdio(candidate);pm.plugins.set(name,candidate);
        assert.equal(pm.scopedRoute(name),null);
    }
    const registered=live();
    await pm._registerLocalPlugin(registered,new Map(),[],[]);
    assert.ok(pm.scopedRoute(name)?.stdio);
    await act(creative());
    await wait(()=>item().outcome,'new plugin');
    assert.equal(item().outcome,'quiet');
    const prompt=provider.calls[0].messages[0].content;
    assert.ok(prompt.includes(name)&&!prompt.includes('FULL_EXAMPLE_ONLY'));
    assert.match(JSON.stringify(provider.calls[1].messages.at(-1)),/FULL_EXAMPLE_ONLY/);
    assert.ok(JSON.stringify(provider.calls[2].messages.at(-1)).includes(flag));
    const calls=f.core.store.db.prepare('SELECT plugin_name,status,result_json FROM work_invocations WHERE work_id=?').all(works()[0].id);
    assert.deepEqual(calls.map(x=>x.plugin_name),['ToolQuery',name]);
    assert.ok(calls.every(x=>x.status==='returned'&&x.result_json===null));
    registered.entryPoint.command='node changed.cjs';
    assert.equal(pm.scopedRoute(name),null);
});

test('owner registry: no CDS configuration returns a proven unsent search and allows TopicMemo',async t=>{
    const {f,start,works,provider,item}=await ownerScenario(t,[
        nativeCall('DeepMemo',{keyword:'synthetic'}),nativeCall('TopicMemo',{command:'ListTopics'}),quiet]);
    f.core.cds.binaryPath=undefined;
    await start();
    await wait(()=>item().outcome,'memory fallback');
    assert.equal(item().outcome,'quiet');
    const rows=f.core.store.db.prepare('SELECT plugin_name,status,error_code FROM work_invocations WHERE work_id=? ORDER BY rowid').all(works()[0].id);
    assert.equal(rows.length,2);
    assert.equal(rows[0].error_code,'TOOL_NOT_SENT');
    assert.equal(rows[0].plugin_name,'DeepMemo');
    assert.equal(rows[1].plugin_name,'TopicMemo');
    assert.equal(rows[1].status,'returned');
    assert.match(JSON.stringify(provider.calls[1].messages.at(-1)),/未搜索/);
});

test('native wake: owner FC uses the admitted declaration across tool results, next wake follows off',async t=>{
    const {a,f,item,provider,works}=await personalProject(t,[]);
    const rules=f.core.local.ruleAuthoring;
    rules.ensureDeployed();
    const enable=value=>rules.apply({action:'override',base:rules.snapshot(true).base,owner:{type:'agent',id:'nobao'},
        key:'official:builtin_hosted_native_fc',value},()=>{});
    enable(true);
    let i=0;
    provider.setReply((body,res)=>{
        const ask=++i===1;
        if(ask)enable(false);
        const message=ask?{role:'assistant',content:null,tool_calls:[{type:'function',id:'f1',function:{
            name:'vcptools',arguments:JSON.stringify({tool_name:'ProjectForge',command:'ListFiles'})}}]}:
            {role:'assistant',content:i===2?'{"choice":"rest","minutes":17}':quiet};
        res.end(JSON.stringify({choices:[{message,finish_reason:ask?'tool_calls':'stop'}]}));
    });
    await (await activitySwitch(f,a))(true,0);
    await wait(()=>item().outcome,'owner FC');
    assert.equal(item().outcome,'rest');
    const [first,next]=provider.calls;
    assert.equal(first.tools[0].function.name,'vcptools');
    assert.deepEqual(first.tools,next.tools);
    assert.equal(first.messages[0].content,next.messages[0].content);
    assert.doesNotMatch(first.messages[0].content,/只能使用 VCP 文本协议/);
    assert.ok(next.messages.some(m=>m.role==='tool'&&m.tool_call_id==='f1'));
    const rows=f.core.store.db.prepare('SELECT status,result_json FROM work_invocations WHERE work_id=?').all(works()[0].id);
    assert.equal(rows.length,1);
    assert.equal(rows[0].status,'returned');
    assert.equal(rows[0].result_json,null);
    const prior=item(),engine=f.core.commitments.progress.activity;
    prior.event.at=Date.now()-1;
    engine.save(prior);
    await wait(()=>{engine.tick();return item().last?.key===prior.event.key;},'owner text');
    assert.equal(provider.calls.length,3);
    assert.equal(provider.calls.at(-1).tools,undefined);
    assert.match(provider.calls.at(-1).messages[0].content,/VCP 文本协议/);
});

test('wake context: a recent correction outranks a stale summary and an oversized diary',()=>{
    const {fitMemories}=require(BOX+'/modules/commitments/wakeContext');
    const recentConversation=[{role:'assistant',text:'unpaired'},{role:'user',text:'先不要发'.repeat(20)},{role:'assistant',text:'好'}];
    const inputs={recentConversation,recentSummary:'旧摘要'.repeat(15),recentDiary:'长日记'.repeat(3000),memory:'M1'};
    const whole=recentConversation.slice(1);
    const size=v=>JSON.stringify(v).length;
    const fit=limit=>{const result={};fitMemories(result,inputs,v=>size(v)<=limit);return result;};
    assert.deepEqual(fit(size({recentConversation:whole,memory:'M1'})),{recentConversation:whole,memory:'M1'});
    assert.deepEqual(fit(size({recentConversation:[whole[0]]})),{recentConversation:[whole[0]]});
    assert.deepEqual(fit(70),{memory:'M1'});
    assert.deepEqual(fit(1e6).recentConversation,whole);
});

test('wake context: owner recall stays independent of a missing diary reader',async t=>{
    const env=await personalProject(t,[quiet]);
    await wakeSources(t,env);
    env.pm.messagePreprocessors.delete('RAGDiaryPlugin');
    await (await activitySwitch(env.f,env.a))(true,0);
    await wait(()=>env.item().outcome,'wake without diary');
    const text=env.provider.calls[0].messages[0].content;
    const ctx=JSON.parse(text.split('\n').at(-1));
    assert.equal(ctx.recentSummary,'OWNER_MEMO');
    assert.equal(ctx.recentConversation[0].text,'OWNER_CHAT {{Date}}');
    assert.match(ctx.monthlyTimeline,/OWNER_MONTH/);
    assert.doesNotMatch(text,/FOREIGN_|TOO_OLD|recentDiary/);
    assert.equal(ctx.memory,undefined);
});

test('wake context: ambient opportunity is stable for one event, never replaces an outstanding response',()=>{
    const {offerWander}=require(BOX+'/modules/commitments/wakeContext');
    const item={setting:true,policy:{nativeOwner:true},event:{cause:'rest',key:'0'.repeat(64)}};
    const prev={status:'completed',tools:[]};
    assert.ok(offerWander(item,prev,false));
    assert.ok(offerWander(structuredClone(item),prev,false));
    assert.equal(offerWander(item,prev,true),false);
    assert.equal(offerWander(item,{...prev,tools:[{status:'unknown'}]},false),false);
    assert.equal(offerWander({...item,setting:false},prev,false),false);
    item.event.cause='protocol-review';
    assert.equal(offerWander(item,prev,false),false);
    item.event.cause='floor';
    assert.ok(offerWander(item,prev,false));
    item.event.key='f'.repeat(64);
    assert.equal(offerWander(item,prev,false),false);
});

test('TimeGrain: original question, compact update reference, no early cue or reactivation',()=>{
    const {renderSoulContext}=require(BOX+'/Plugin/TimeGrain/core/context');
    const A={id:'a1',topic:'鸟鸣',question:'清晨的鸟会去哪里'};
    const B={id:'b2',topic:'木棉',question:'花为什么先于叶片出现',progress_note:'甲'.repeat(600),next_step:'乙'.repeat(600)};
    const now=Date.now();
    const render=opts=>renderSoulContext({includeToolHint:false,now,...opts}).text;
    const text=render({interests:[A,B],queryText:B.question});
    assert.match(text,/id="b2".*木棉.*花为什么.*甲.*乙/);
    assert.ok(Array.from(text).length<=1100);
    assert.equal(B.progress_note.length,600);
    const thread={id:'abc',kind:'curiosity',title:'观察花期',follow_up_after:now+1};
    assert.equal(render({threads:[thread]}),'');
    assert.match(render({threads:[thread],now:now+1}),/观察花期/);
    for(const status of ['resolved','deferred','dismissed','no_follow_up'])
        assert.equal(render({threads:[{...thread,status}],now:now+1}),'');
    assert.equal(render({threads:[{...thread,expires_at:now+1}],now:now+1}),'');
    assert.equal(render({pausedInterests:[A]}),'');
    assert.match(render({pausedInterests:[A],queryText:A.question}),/未恢复活跃/);
});

test('TimeGrain: idle exploration preserves commitments and dated cues, without another timer',async t=>{
    const env=await personalProject(t,[]);
    const reopen=attachTimeGrain(t,env);
    const exec=require(BOX+'/modules/requestExecutionContext');
    const grain=require(BOX+'/Plugin/TimeGrain');
    const auth={agentId:'nobao',personalFolder:()=> 'own',assertCurrent(){}};
    const run=fn=>exec.runCoreTurn({workId:randomUUID(),workspace:'personal',privateOwnerTurn:true,
        clientKind:'desktop',coreNativeAuthority:auth,fence(){}},()=>{
        exec.bindCurrentOwnerInput(exec.currentWork(),'木棉');return fn();
    });
    const use=args=>run(()=>grain.processToolCall(args));
    const now=Date.now(),view=at=>run(()=>grain.project('',at,{wander:true}));
    await use({command:'thread',action:'open',title:'一起看花',kind:'agreement'});
    await use({command:'thread',action:'open',title:'花期谜题',kind:'curiosity',followUpAfterHours:1});
    const add=await use({command:'interest',action:'add',topic:'木棉'});
    reopen();
    assert.match(view(now),/一起看花.*\n[\s\S]*没留意/);
    assert.doesNotMatch(view(now),/花期谜题|木棉/);
    const due=view(now+7200000);
    assert.match(due,/花期谜题/);
    assert.doesNotMatch(due,/没留意/);
    await use({command:'interest',action:'progress',id:add.result.interest.id,nextStep:'查原件'});
    await new Promise(resolve=>setTimeout(resolve,5));
    await use({command:'interest',action:'add',topic:'偶然看到的纸船'});
    reopen();
    assert.match(run(()=>grain.project('')),/偶然看到的纸船/);
    assert.match(view(now),/查原件/);
    assert.match(run(()=>grain.project('晴',now,{wander:false})),/查原件/);
    assert.match(run(()=>grain.project('偶然看到的纸船',now,{wander:false})),/偶然看到的纸船/);
    assert.doesNotMatch(view(now),/没留意/);
    assert.equal(env.item(),undefined);
});

test('wake context: large diary yields to original messages and keeps M1 on demand',async t=>{
    const env=await personalProject(t,[quiet]);
    const {alias,replace,template}=await wakeSources(t,env);
    replace('Synthetic '+template(alias)+' [['+alias+'日记本::Time]]');
    const {f,a,notes,provider,item}=env;
    const marker='LARGE_PRIVATE_'+randomUUID();
    fs.writeFileSync(notes+'/'+alias+'/entry.md',marker+'花'.repeat(14500));
    await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',
        systemPrompt:'{{agent:'+alias+'}}',contextTokenLimit:6400},
        version:f.core.local.ownerRecord('agent','nobao').version},()=>{});
    await (await activitySwitch(f,a))(true,0);
    await wait(()=>item().outcome,'large diary');
    assert.equal(item().outcome,'quiet');
    const packet=provider.calls[0].messages[0].content;
    const cue=JSON.parse(packet.split('\n').at(-1));
    assert.equal(cue.recentDiary,undefined);
    assert.match(cue.memory,/M1/);
    assert.equal(cue.recentConversation[0].text,'OWNER_CHAT {{Date}}');
    assert.ok(!packet.includes(marker));
});

test('TimeGrain: off-line association uses original question without embedding new private text',async()=>{
    const {createMemoryBridge}=require(BOX+'/Plugin/TimeGrain/services/memory-bridge');
    const {renderSoulContext}=require(BOX+'/Plugin/TimeGrain/core/context');
    let sent=0;
    const bridge=createMemoryBridge({getEmbeddingFromCache(){throw Error('offline');},
        cosineSimilarity:()=>0,embedBatch(){sent++;throw Error('unexpected');}});
    const state=renderSoulContext({interests:[{topic:'鸟鸣'},{topic:'木棉',question:'花为什么先于叶片出现'}],
        includeToolHint:false,queryText:'花为什么先于叶片出现',
        scoreItemsDetailed:(items,fields,q,opts)=>bridge.scoreItemsDetailedForTurn(items,fields,q,{...opts,warm:false})});
    await new Promise(resolve=>setImmediate(resolve));
    assert.match(state.text,/木棉/);
    assert.equal(sent,0);
});

test('wake continuity: long replies keep final changes of mind within the original quote budget',async t=>{
    const answers=[nativeCall('TopicSponsor',{command:'ReplyToTopic',message:'要我发吗？'}),quiet];
    const {a,item,grant,act,command,provider,send,restart}=await ownerScenario(t,answers);
    await act({...grant(660),nativeOwner:true,share:true});
    await wait(()=>item().outcome,'note');
    answers.push('好。','知道了。',quiet);
    await send(a,'先不发。'+'路'.repeat(155)+'🌸'+'甲'.repeat(600)+'改主意了，请发吧。');
    const end='最终决定，先不要发。';
    await send(a,'请发吧。'+'乙'.repeat(700)+'🌙'+'风'.repeat(319-'…【中间省略】…'.length-end.length)+end);
    await restart();
    await act(command('activityWindow',{at:Date.now()+660}));
    await wait(()=>item().outcome,'next wake');
    const cue=JSON.parse(provider.calls.at(-1).messages[0].content.split('\n').at(-1));
    const texts=cue.myNotes[0].userAfter.map(q=>q.text);
    assert.match(texts[0],/^先不发。.*【中间省略】.*改主意了，请发吧。$/u);
    assert.match(texts[1],/^请发吧。.*【中间省略】.*最终决定，先不要发。$/u);
    assert.ok(texts.every(s=>s.length<=480 && s.isWellFormed()));
});

test('wake plan and a weather association share the native interest budget',()=>{
    const {renderSoulContext}=require(BOX+'/Plugin/TimeGrain/core/context');
    const plan={id:'old',topic:'草稿',next_step:'继续画'};
    const weather={id:'new',topic:'多云'};
    const render=(budget,wakePlan)=>renderSoulContext({scene:'casual',budget,wakePlan,
        interests:[plan,weather],queryText:'多云',includeToolHint:false}).text;
    assert.match(render(180,plan),/继续画[\s\S]*多云/);
    assert.doesNotMatch(render(180),/继续画/);
    assert.match(render(42,plan),/继续画/);
    for(const budget of [24,42,50,180])assert.ok(Array.from(render(budget,plan)).length<=budget);
});

test('native timeline recall is scoped to verified owner months, no generic read or write access',async t=>{
    const env=await ownerScenario(t,[]);
    const {alias}=await wakeSources(t,env);
    const root=env.notes;
    const dir=root+'/'+alias+'timeline',name='2026-09.md';
    fs.mkdirSync(dir);
    const body='TIDAL_REFERENCE_ONLY';
    fs.writeFileSync(dir+'/'+name,body);
    const tl=require(BOX+'/Plugin/VCPTimeLine/VCPTimeLine');
    const subject=Object.create(tl);
    subject.dailyNoteRoot=root;
    subject.config={...tl.config,agentFolders:{[alias]:[alias]}};
    const src=process.env.VCP_TIMELINE_NATIVE_STATE_DIR+'/auto_sync_state.json';
    fs.writeFileSync(src,JSON.stringify({[alias]:{'2026-09':{summarySourceHash:require('node:crypto').createHash('sha256').update(body).digest('hex')}}}));
    const native=require(BOX+'/modules/requestExecutionContext'),diary=require(BOX+'/modules/nativeDiaryAuthority');
    const {createGrantReader,createWorkAuthority}=require(BOX+'/core/nativeCapabilityGrants');
    const grants=createGrantReader(env.f.directory,()=>true);
    const scope=()=>({workId:randomUUID(),privateOwnerTurn:true,agentAlias:alias,agentPrompt:'signed',
        coreNativeAuthority:createWorkAuthority(grants,env.f.workspace,'nobao',()=>{},{kind:'owner',alias})});
    let hit=0,revoke=false;
    subject.contextBridge=require(BOX+'/Plugin/RAGDiaryPlugin/ContextBridge')({vectorDBManager:{
        async executeNativeRiverQuery(_q,{diaryNames}){
            assert.deepEqual(diaryNames,[alias+'timeline']);
            assert.ok(!diary.allowsWrite(alias+'timeline')&&!diary.allows('unrelated'));
            hit++;
            if(revoke)env.grantMemory({nobao:null});
            return {results:[{sourceFile:dir+'/'+name,score:-4.3,warpedDistance:4.3,vectorScore:0.78}]};
        }
    }});
    const run=(threshold=0.4)=>native.runCoreTurn(scope(),async()=>{
        assert.equal(diary.allows(alias+'timeline'),false);
        const text=await subject.buildRecallInjection(alias,{queryVector:[1,0]},1,threshold);
        assert.equal(diary.allows(alias+'timeline'),false);
        return text;
    });
    assert.match(await run(),/TIDAL_REFERENCE_ONLY/);
    assert.equal(await run(0.9),'');
    fs.writeFileSync(dir+'/'+name,'REPLACED');
    assert.equal(await run(),'');
    fs.writeFileSync(dir+'/'+name,body);
    env.grantMemory({nobao:alias,someoneElse:alias+'timeline'});
    assert.equal(await run(),'');
    env.grantMemory({nobao:alias});
    subject.config.agentFolders[alias]=[alias,'shared'];
    assert.equal(await run(),'');
    subject.config.agentFolders[alias]=[alias];
    revoke=true;
    await assert.rejects(run(),{code:'CORE_NATIVE_CAPABILITY_REVOKED'});
    assert.equal(hit,3);
});

for(const timed of [false,true]) test('wake reconsiders an unsent note without replay, timed='+timed,async t=>{
    const {a,act,grant,item,provider,send,works,f,pm}=await ownerScenario(t,[]);
    const timer=timed && mountNoteTimer(f,pm);
    let release,arrived;
    const started=new Promise(resolve=>arrived=resolve);
    const pending=new Promise(resolve=>release=resolve);
    let turn=0,updated=false;
    provider.setReply(async(body,res)=>{
        let content='收到';
        if(body.messages.length===1 && turn===0){
            turn++;arrived();await pending;
            content=nativeCall('TopicSponsor',{command:'ReplyToTopic',message:'STALE_SEND',...(timed&&{timely_contact:new Date(Date.now()+30000).toISOString()})});
        }else if(JSON.stringify(body).includes('自主时段')){
            updated=JSON.stringify(body).includes('NEW_REPLY_7');
            content=quiet;
        }
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
    });
    await act({...grant(700),nativeOwner:true,share:true});
    await started;
    try{await send(a,'先不要发了 NEW_REPLY_7');}finally{release();}
    await wait(()=>item().outcome,'decision');
    assert.equal(item().outcome,'quiet',JSON.stringify({work:works().map(w=>w.error_code),updated,calls:provider.calls.length,inv:f.core.store.db.prepare('select status,error_code from work_invocations where work_id=?').all(works()[0].id)}));
    assert.equal(updated,true);
    if(timer)assert.deepEqual(fs.readdirSync(timer.queue),[]);
    assert.equal(works().length,1);
    const db=f.core.store.db;
    assert.equal(db.prepare("select count(*) n from messages where id glob 'note_*'").get().n,0);
    assert.equal(db.prepare('select error_code from work_invocations where work_id=?').get(works()[0].id).error_code,'TOOL_NOT_SENT');
});

const sketch='<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 140 90"><path fill="#243541" d="M0 0H140V90H0Z"/><circle cx="80" cy="47" r="18" fill="#ea8853"/></svg>';
test('project art rejects active and external SVG content',()=>{
    const {staticSvg}=require(BOX+'/modules/projectArtwork');
    staticSvg(Buffer.from(sketch));
    for(const element of ['<script>1</script>','<use href="file:///outside"/>','<image href="https://example.org/x"/>',
        '<path onclick="run()"/>','<g id="cycle"><use href="#cycle"/></g>','<path fill="url(//example.org/)"/>'])
        assert.throws(()=>staticSvg(Buffer.from(sketch.replace('</svg>',element+'</svg>'))));
});

test('owner wake shares a versioned project artwork with independent diary image and cold recipients',async t=>{
    const args={project_file:'harbor.svg'};
    const env=await personalProject(t,[nativeCall('TopicSponsor',{command:'ReplyToTopic',message:'test picture',...args}),
        nativeCall('DailyNote',{command:'create',content:'fixture picture',Tag:'synthetic',...args}),quiet]);
    const {f,root,notes,act,item,creative,a,c,provider}=env;
    fs.writeFileSync(root+'/harbor.svg',sketch);
    await act({...creative(),share:true});
    await wait(()=>item().outcome,'art');
    assert.equal(item().outcome,'quiet',JSON.stringify(env.works().map(w=>w.error_code)));
    const phone=await f.mobile(),notesDir=notes+'/own';
    const snapshot=await phone.call(a.route+'/messages');
    const post=snapshot.messages.find(m=>m.id.startsWith('note_'));
    assert.ok(post,JSON.stringify(provider.calls.slice(-1)[0]?.messages.slice(1)).slice(-480));
    assert.deepEqual(post.attachments.map(a=>a.name),['harbor.svg.png','harbor.svg']);
    const [preview,source]=post.attachments;
    assert.equal((await phone.observe(c.route+'/blob/'+source.hash)).status,404);
    fs.unlinkSync(root+'/harbor.svg');
    f.core.store.db.prepare('UPDATE attachment_uploads SET expires=0').run();
    f.core.attachments.expire();
    const note=fs.readdirSync(notesDir).find(n=>/\.(md|txt)$/.test(n));
    assert.ok(note,JSON.stringify(provider.calls.at(-1)?.messages.slice(1)).slice(-460));
    const file=notesDir+'/'+note,raw=fs.readFileSync(file,'utf8');
    const media=require(BOX+'/modules/diaryArtwork');
    const text=media.expand(notesDir,raw);
    const image=await phone.download(a.route+'/blob/'+preview.hash);
    assert.ok(text.includes(image.toString('base64')),raw.slice(0,200));
    assert.equal(media.compact(notesDir,text),raw);
    assert.equal(raw.includes('data:image/'),false);
    await f.restart();
    assert.deepEqual(await phone.download(a.route+'/blob/'+source.hash),Buffer.from(sketch));
    const other=await f.desktop('B');
    try{
        const history=async()=> (await other.runtime.coreSingle.history(a.descriptor)).history.find(m=>m.id===post.id);
        const actual=await history();
        for(const file of actual.attachments)fs.unlinkSync(new URL(file.src));
        const cold=await history();
        assert.deepEqual(fs.readFileSync(new URL(cold.attachments[1].src)),Buffer.from(sketch));
        assert.deepEqual(fs.readFileSync(new URL(cold.attachments[0].src)),image);
    }finally{await other.close();}
    f.core.store.db.prepare('UPDATE messages SET deleted=1 WHERE id=?').run(post.id);
    assert.equal((await phone.observe(a.route+'/blob/'+source.hash)).status,404);
    assert.equal(media.expand(notesDir,raw),text);
});

test('project art in ordinary chat never follows a path alias and survives removal of diary image',async t=>{
    const {root,f,a,notes,send,provider}=await personalProject(t,[
        nativeCall('DailyNote',{command:'create',content:'test invalid',Tag:'synthetic',project_file:'missing.png'}),
        nativeCall('TopicSponsor',{command:'ReplyToTopic',message:'outside',project_file:'../harbor.svg'}),
        nativeCall('TopicSponsor',{command:'ReplyToTopic',message:'inside',project_file:'harbor.svg'}),
        nativeCall('DailyNote',{command:'create',content:'test copy',Tag:'synthetic',project_file:'harbor.svg'}),'done']);
    fs.writeFileSync(root+'/harbor.svg',sketch);
    await send(a,'show the test picture');
    const phone=await f.mobile();
    const list=(await phone.call(a.route+'/messages')).messages.filter(m=>m.id.startsWith('note_'));
    assert.equal(list.length,1,JSON.stringify(provider.calls.at(-1)?.messages.slice(1)).slice(-450));
    assert.equal(list[0].content,'inside');
    const image=list[0].attachments[0];
    assert.equal(fs.readdirSync(notes+'/own').filter(n=>/\.(md|txt)$/.test(n)).length,1);
    fs.unlinkSync(notes+'/own/.artwork/'+image.hash+'.png');
    assert.equal((await phone.download(a.route+'/blob/'+list[0].attachments[1].hash)).toString(),sketch);
});

for (const wake of [false,true]) test('project read after settled todo edit observes one change, wake='+wake,async t=>{
    const mark='REVISIT_'+randomUUID();
    const read=()=>nativeCall('ProjectForge',{command:'GetProject'});
    const env=await personalProject(t,[read(),nativeCall('ProjectForge',{command:'UpdateTodos',add:mark}),read(),quiet]);
    const {f,a,item,works,provider,send}=env;
    if(wake){
        await (await activitySwitch(f,a))(true,0);
        await wait(()=>item().outcome,'read saved todo');
        assert.equal(works()[0].status,'completed',works()[0].error_code);
        assert.equal(item().outcome,'quiet');
    }else await send(a,'Check and update the test project');
    const rows=f.core.store.db.prepare("SELECT status FROM work_invocations WHERE plugin_name='ProjectForge' ORDER BY rowid").all();
    assert.deepEqual(rows.map(r=>r.status),['returned','returned','returned']);
    assert.equal(JSON.stringify(provider.calls[1].messages.at(-1)).includes(mark),false);
    assert.ok(JSON.stringify(provider.calls[3].messages.at(-1)).includes(mark));
    const db=new (require(BOX+'/node_modules/better-sqlite3'))(f.directory+'/projectforge.sqlite',{readonly:true});
    try{
        const todos=db.prepare('SELECT * FROM todos').all();
        assert.equal(todos.filter(row=>JSON.stringify(row).includes(mark)).length,1);
    }finally{db.close();}
});

test('only a settled edit invalidates a matching read, never a mutation or unrelated read',()=>{
    const {PersonalTurn}=require(BOX+'/modules/commitments/personalTurn');
    for(const outcome of ['returned','error','unknown']){
        const turn=new PersonalTurn({}, {},new AbortController().signal,()=>{});
        turn.allowed=()=>{};
        const read={command:'List'},edit={command:'Change'};
        function invoke(pluginName,args,space,access,result){
            const invocationId=randomUUID();
            turn.claim(pluginName,args);
            turn.trackResource({invocationId,pluginName},args,{space,access});
            turn.settleResource(invocationId,result);
        }
        invoke('Viewer',read,'A','read','returned');
        invoke('Other',read,'B','read','returned');
        invoke('Editor',edit,'A','edit',outcome);
        if(outcome==='returned')invoke('Viewer',read,'A','read','returned');
        for(const [name,args] of [['Viewer',read],['Other',read],['Editor',edit]])
            assert.throws(()=>turn.claim(name,args),{code:'ACTIVITY_NO_PROGRESS'});
    }
});

test('owner scope: M1 help and actual last read agree without public source authority',async t=>{
    const {start,item,provider,notes}=await personalProject(t,[
        nativeCall('ToolQuery',{targetTool:'R3Source',detail:'full'}),read('M1'),quiet]);
    const mark='LATEST_'+randomUUID();
    fs.writeFileSync(notes+'/own/last.txt',mark);
    await start();
    await wait(()=>item().outcome,'authorized diary only');
    assert.equal(item().outcome,'quiet');
    const help=JSON.stringify(provider.calls[1].messages.at(-1));
    assert.match(help,/M1/);
    assert.doesNotMatch(help,/Find|Opportunity|GitHub|公开版本取证/);
    assert.ok(JSON.stringify(provider.calls[2].messages.at(-1)).includes(mark));
});

test('owner can correct a todo with no operation before any project write and read the result once',async t=>{
    const todo=fields=>nativeCall('ProjectForge',{command:'UpdateTodos',...fields});
    const title='SYNTHETIC_'+randomUUID();
    const {f,a,item,provider,works}=await personalProject(t,[
        todo({title}),todo({add:title}),nativeCall('ProjectForge',{command:'GetProject'}),quiet]);
    await (await activitySwitch(f,a))(true,0);
    await wait(()=>item().outcome,'todo correction');
    const rows=f.core.store.db.prepare("SELECT status,error_code FROM work_invocations WHERE work_id=? ORDER BY rowid").all(works()[0].id);
    assert.equal(rows[0].error_code,'TOOL_NOT_SENT');
    assert.equal(rows.length,3);
    assert.ok(rows.slice(1).every(r=>r.status==='returned'));
    assert.equal(item().outcome,'quiet');
    assert.ok(JSON.stringify(provider.calls.at(-1).messages.at(-1)).includes(title));
    const db=new (require(BOX+'/node_modules/better-sqlite3'))(f.directory+'/projectforge.sqlite',{readonly:true});
    try{assert.equal(db.prepare('SELECT count(*) n FROM todos WHERE title=?').get(title).n,1);}
    finally{db.close();}
});

test('ordinary native chat pins the actual service before the first upstream response',async t=>{
    const {pm,f,a,send,provider,hits}=await nativeReader(t,[]);
    let replacementCalls=0;
    provider.setReply((_body,res)=>{
        const first=provider.calls.length===1;
        if(first){
            const original=pm.serviceModules.get('FieldGuide').module;
            pm.serviceModules.set('FieldGuide',{module:{...original,processToolCall:()=>{
                replacementCalls++;
                return {status:'success',result:'unexpected replacement'};
            }}});
        }
        const content=first?nativeCall('FieldGuide',{command:'Lookup',collection:'plants'}):'done';
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
    });
    await send(a,'check the synthetic plant');
    assert.equal(replacementCalls,0);
    assert.deepEqual(hits,[]);
    assert.equal(provider.calls.length,2);
    assert.match(JSON.stringify(provider.calls.at(-1).messages.at(-1)),/未执行|TOOL_NOT_SENT/);
    assert.equal(f.core.store.db.prepare("select count(*) n from work_invocations where plugin_name='FieldGuide'").get().n,0);
});

for(const wake of [false,true])for(const via of ['stdio','direct'])test('shared resource readback via '+via+' after one edit, wake='+wake,async t=>{
    const answers=[];
    const {pm,f,root,provider,send,item,a,works}=await personalProject(t,answers);
    const dir=BOX+'/Plugin/FileOperator';
    const manifest={...JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')),basePath:dir,
        pluginSource:'core',pluginSpecificEnvConfig:{ALLOWED_DIRECTORIES:root}};
    await pm._registerLocalPlugin(manifest,new Map(),[],[]);
    t.after(()=>pm.plugins.delete(manifest.name));
    const oldServer=pm.webSocketServer;
    pm.setWebSocketServer({cancelVcpLogApprovalCache(){},broadcast(frame){
        if(frame.type!=='tool_approval_request')return;
        assert.equal(frame.data.toolName,manifest.name);
        setImmediate(()=>pm.handleCoreDeviceApprovalResponse('personal',frame.data.requestId,true));
    }});
    t.after(()=>pm.setWebSocketServer(oldServer));
    const file=root+'/note.txt',mark=randomUUID();
    fs.writeFileSync(file,mark);

    const cmd=(command,extra={})=>nativeCall('ProjectForge',{command,path:'note.txt',...extra});
    const read=nativeCall('ServerFileOperator',{command:'ReadFile',filePath:file});
    const next='NEXT_'+randomUUID();
    answers.push(read,cmd('ReadCode'),cmd('EditCode',{target:mark,content:next}),via==='direct'?cmd('ReadCode'):read,quiet);

    if(wake){
        await (await activitySwitch(f,a))(true,0);
        // Two real stdio workers, each with its own approval round trip.
        for(let i=0;i<150 && !item().outcome;i++)await sleep(100);
        assert.equal(item().outcome,'quiet',works().at(-1)?.error_code);
    }else await send(a,'Update and verify my synthetic file');
    const rows=f.core.store.db.prepare('SELECT plugin_name,status,error_code FROM work_invocations ORDER BY rowid').all();
    assert.deepEqual(rows.map(r=>r.plugin_name),[manifest.name,'ProjectForge','ProjectForge',
        via==='direct'?'ProjectForge':manifest.name]);
    assert.ok(rows.every(r=>r.status==='returned'));
    assert.equal(rows[0].error_code,'TOOL_READ_RETURNED');
    assert.ok(JSON.stringify(provider.calls[1].messages.at(-1)).includes(mark));
    assert.equal(fs.readFileSync(file,'utf8').trim(),next);
    assert.ok(JSON.stringify(provider.calls.at(-1).messages.at(-1)).includes(next));
});

test('a refreshed read stays bound to its initial resource and cannot become a write',()=>{
    const {PersonalTurn}=require(BOX+'/modules/commitments/personalTurn');
    const turn=new PersonalTurn({}, {},new AbortController().signal,()=>{});
    turn.allowed=()=>{};
    const read={command:'Inspect'},edit={command:'Edit'};
    const first={pluginName:'Viewer',invocationId:randomUUID()};
    const second={pluginName:'Editor',invocationId:randomUUID()};
    turn.claim('Viewer',read);
    turn.trackResource(first,read,{space:'A',access:'read'});
    turn.settleResource(first.invocationId,'returned','TOOL_READ_RETURNED',true);
    turn.claim('Editor',edit);
    turn.trackResource(second,edit,{space:'A',access:'edit'});
    turn.settleResource(second.invocationId,'returned');
    turn.claim('Viewer',read);
    for(const grant of [{space:'B',access:'read'},{space:'A',access:'edit'}]){
        assert.throws(()=>turn.trackResource({...first,invocationId:randomUUID()},read,grant),
            {code:'CORE_NATIVE_CAPABILITY_DENIED'});
    }
});

test('owner file adapter projects the exact project from several configured roots into the real child',async t=>{
    const answers=[];
    const {f,a,root,pm,provider,item,works}=await personalProject(t,answers);
    const dir=BOX+'/Plugin/FileOperator';
    const sibling=fs.mkdtempSync(f.root+'/other-space-');
    const publicMark='OWNER_'+randomUUID(), privateMark='OTHER_'+randomUUID();
    fs.writeFileSync(root+'/note.txt',publicMark);
    fs.writeFileSync(sibling+'/note.txt',privateMark);
    const manifest={...JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')),basePath:dir,
        pluginSource:'core',pluginSpecificEnvConfig:{ALLOWED_DIRECTORIES:sibling+','+root}};
    await pm._registerLocalPlugin(manifest,new Map(),[],[]);
    t.after(()=>pm.plugins.delete(manifest.name));
    const oldServer=pm.webSocketServer;
    pm.setWebSocketServer({cancelVcpLogApprovalCache(){},broadcast(frame){
        if(frame.type!=='tool_approval_request')return;
        assert.equal(frame.data.toolName,manifest.name);
        setImmediate(()=>pm.handleCoreDeviceApprovalResponse('personal',frame.data.requestId,true));
    }});
    t.after(()=>pm.setWebSocketServer(oldServer));
    const read=folder=>nativeCall(manifest.name,{command:'ReadFile',filePath:folder+'/note.txt'});
    answers.push(read(root),read(sibling),quiet);
    await (await activitySwitch(f,a))(true,0);
    for(let i=0;i<160&&!item().outcome;i++)await sleep(100);
    const rows=f.core.store.db.prepare('SELECT error_code FROM work_invocations WHERE work_id=? ORDER BY rowid').all(works()[0].id);
    assert.deepEqual(rows.map(r=>r.error_code),['TOOL_READ_RETURNED','TOOL_READ_FAILED']);
    assert.ok(JSON.stringify(provider.calls[1].messages.at(-1)).includes(publicMark));
    assert.ok(!JSON.stringify(provider.calls).includes(privateMark));
    assert.equal(item().outcome,'quiet');
});

for (const [name,command,result] of [
    ['BrowserSearch','status',/排队事务|cacheEntries/],
    ['OpenHerPersona','explain',/measurement|architecture|OpenHerPersona is now/],
    ['VTrade','GetDuelGuide',/对决|决策|席位/],
    ['DigitalOracle','ListProviders',/信源标识|DigitalOracle 可用信源/]
]) test('bundled input action inherits its native command without its privileged siblings: '+name,async t=>{
    const {pm,f,a,provider,item,works}=await personalProject(t,[
        nativeCall('ToolQuery',{targetTool:name,detail:'full'}),nativeCall(name,{command}),quiet]);
    const dir=BOX+'/Plugin/'+name;
    const manifest=JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block'));
    const plugin=Object.assign(pm._createRuntimePluginEntryFromNativeManifest(manifest),
        {basePath:dir,pluginRoot:BOX+'/Plugin',pluginSource:'core',pluginSpecificEnvConfig:{}});
    const errors=[],init=[];
    await pm._registerLocalPlugin(plugin,new Map(),init,errors);
    t.after(()=>{pm.plugins.delete(name);pm.serviceModules.delete(name)});
    assert.deepEqual(errors,[]);
    const route=pm.scopedRoute(name);
    const resource=route.actions || route.service;
    assert.deepEqual(resource.describeScope({personal:true}).map(c=>c.command),[command]);
    for(const args of [{},{command:'reset'},{command,command1:'reset'},{command,action:'clear_cache'},{command,url:'https://example.com'}])
        assert.throws(()=>resource.assertCoreAuthority(args),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    try {
        for(const r of init)if(name==='VTrade'||name==='BrowserSearch')
            await r.module.initialize({VTRADE_DATA_DIR:f.root+'/trade'},{pluginManager:pm});
        await(await activitySwitch(f,a))(true,0);
        await wait(()=>item().outcome,'input action');
        assert.equal(item().outcome,'quiet',works().at(-1)?.error_code);
        assert.ok(JSON.stringify(provider.calls[1].messages.at(-1)).includes(command));
        assert.match(JSON.stringify(provider.calls[2].messages.at(-1)),result);
        assert.equal(f.core.store.db.prepare("select count(*) n from work_invocations where plugin_name=? and status='returned'").get(name).n,1);
    }finally{
        if(name==='VTrade')await init[0].module.shutdown();
    }
});

test('owner batch validates all resource inputs before fan-out and allows a corrected public read',async t=>{
    const read=nativeCall('AnySearch',{command:'search',query:'HTTP/2'});
    const invalid=nativeCall('AnySearch',{command:'extract',url:'http://localhost/private'});
    const {f,a,item,works,provider,received}=await publicScenario(t,[read+'\n'+invalid,read,quiet]);
    await (await activitySwitch(f,a))(true,0);
    await wait(()=>item().outcome,'batch correction');
    assert.equal(item().outcome,'quiet',works().at(-1)?.error_code);
    assert.match(JSON.stringify(provider.calls[1].messages.at(-1)),/本批请求均未派发/);
    assert.match(JSON.stringify(provider.calls[2].messages.at(-1)),/SYNTHETIC_PUBLIC_RESULT/);
    assert.equal(received.length,1);
    assert.deepEqual(f.core.store.db.prepare('SELECT plugin_name,status FROM work_invocations').all()
        .map(row=>[row.plugin_name,row.status]),[['AnySearch','returned']]);
});

// Uses the real Core activity switch, native AA archive and Rust ProjectForge.
// Only the HTTP model responses, actors and data are synthetic.
async function inviteScenario(t,mode){
    assert.ok(process.env.VCP_TEST_SERVER,'Use isolated native fixture');
    const env=await personalProject(t,[]);
    const {pm,provider,f,a,item,root,works}=env;
    const grants=f.directory+'/native-capability-grants.json';
    const setGrants=patch=>{
        const doc=JSON.parse(fs.readFileSync(grants));
        Object.assign(doc.agents.nobao,patch);
        fs.writeFileSync(grants,JSON.stringify(doc));
    };
    const baseName=mode==='chinese'?'星舟':'PEER';
    const peerId='aa:'+baseName;
    if(mode==='choose')setGrants({projectDelegation:'edit'});
    else if(mode==='chinese')setGrants({projectInviteEdit:['aa:PEER',peerId]});
    else if(mode==='cap')setGrants({projectDelegation:'read',projectInviteEdit:[peerId]});
    else if(mode==='named')setGrants({projectDelegation:'edit',projectInviteRead:[]});
    else if(mode!=='noGrant')setGrants(['read','readOnly'].includes(mode)
        ? {projectInviteRead:['aa:PEER']} : {projectInviteEdit:['aa:PEER']});
    const aaDir=fs.mkdtempSync(f.root+'/invite-');
    const previous=process.env.AA_NATIVE_STATE_DIR;
    process.env.AA_NATIVE_STATE_DIR=aaDir;
    const config={delegationMaxRounds:2,delegationTimeout:60000,
        agents:[{baseName,chineseName:'Partner',modelId:'synthetic',systemPrompt:'PARTNER_TEST_PERSONA'}]};
    const file=aaDir+'/config.json';
    fs.writeFileSync(file,JSON.stringify(config));
    const dir=BOX+'/Plugin/AgentAssistant';
    const id=require.resolve(dir+'/AgentAssistant');
    delete require.cache[id];
    const aa=require(id);
    pm.plugins.set('AgentAssistant',JSON.parse(fs.readFileSync(dir+'/plugin-manifest.json.block')));
    pm.serviceModules.set('AgentAssistant',{module:aa});
    aa.initialize({PORT:new URL(f.endpoint).port,Key:'fixture-only'},{});
    t.after(async()=>{
        await aa.shutdown();pm.plugins.delete('AgentAssistant');pm.serviceModules.delete('AgentAssistant');delete require.cache[id];
        if(previous===undefined)delete process.env.AA_NATIVE_STATE_DIR;else process.env.AA_NATIVE_STATE_DIR=previous;
    });
    const toggle=await activitySwitch(f,a);
    const path='idea.txt',cmd=(command,params={})=>nativeCall('ProjectForge',{command,...params});
    let owner=0,child=0,project,seen=false,ownerReceipt='',discovered=false;
    const db=()=>f.core.store.db;
    const filePath=root+'/'+path;
    const read=cmd('ReadCode',{path});
    const edit=cmd('EditCode',{path,target:'INITIAL',content:'CORRECTED'});
    const accept=cmd('AcceptInvitation'),decline=cmd('DeclineInvitation');
    const report='[[Flowlock::Complete]]\nREPORT_ONLY';
    const invite=(projectId,params={})=>nativeCall('AgentAssistant',{agent_name:'Partner',
        prompt:'Check idea.txt',task_delegation:'true',project_id:projectId,project_access:'edit',...params});
    const steps=({
        create:[accept,cmd('CreateFile',{path:'second.txt',content:'BY_PARTNER'}),report],
        decline:[decline,read,report],pending:[read,report],read:[accept,read,edit,report],
        escape:[accept,cmd('ReadCode',{path:'../outside.txt'}),cmd('ReadCode',{path,projectId:'NOT_THIS_PROJECT'}),report],
        private:[accept,nativeCall('TopicMemo',{command:'GetTopicContent',maid:'nobao',topic_id:a.key}),
            nativeCall('DailyNoteManager',{command:'list',folder:'own',startDate:'2026-01-01',endDate:'2026-01-01'}),
            nativeCall('AgentAssistant',{agent_name:'Partner',prompt:'pass it on',task_delegation:'true',project_access:'edit'}),
            report],
        forge:[accept,read,cmd('EditCode',{path,target:'INITIAL',content:'FORGED',maid:'nobao'}),report],
        noRead:[accept,edit,report],
        revoked:[accept,read,edit,report],unlisted:[accept,read,edit,report]
    })[mode]||[accept,read,edit,report];
    if(['choose','chinese'].includes(mode))steps.splice(0,steps.length,accept,cmd('CreateFile',{path:'second.txt',content:'BY_PARTNER'}),report);
    const rows=()=>{
        const conn=new (require('node:sqlite').DatabaseSync)(f.directory+'/projectforge.sqlite',{readOnly:true});
        try{return {projects:conn.prepare('SELECT id,created_by FROM projects').all(),
            batches:conn.prepare('SELECT id,project_id,maid,kind FROM batches ORDER BY id').all()};}
        finally{conn.close();}
    };
    const native=require(BOX+'/modules/requestExecutionContext');
    const svc=pm.getServiceModule('ProjectForge');
    const original=svc.processToolCall;
    let lost=0,paused,attempts=[],childText='',offered=false,observed='',retry;
    const forged='OUTSIDE_'+randomUUID();
    fs.writeFileSync(f.root+'/outside.txt',forged);
    const diary='DIARY_'+randomUUID();
    fs.writeFileSync(env.notes+'/own/2026-01-01-12_00_00.txt',diary);
    const token='PERSONAL_'+randomUUID();
    f.core.store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,a.key,'execute'));
    f.core.store.insertMessage({key:a.key,id:randomUUID(),role:'user',content:token});
    svc.processToolCall=async(...args)=>{
        const result=await original(...args);
        const actor=native.currentCoreNativeAuthority()?.agentId;
        if(actor===peerId){
            attempts.push(args[0].command);
            if(args[0].command==='EditCode' && mode==='loss'){
                lost++;throw Error('synthetic lost response after file commit');
            }
        }
        return result;
    };
    t.after(()=>{svc.processToolCall=original;});
    const old=['legacy','unknownOwner','conflict','otherRoot','legacyRevoked'].includes(mode);
    if(old){
        // Create a real prior-schema project through native ProjectForge, without maid.
        const {CHAT}=require('./fixtures/coreSingleHarness.cjs');
        const forge=require(CHAT+'/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
        const ws={id:'isolated',alias:'isolated',path:mode==='otherRoot'?fs.mkdtempSync(f.root+'/former-'):root,enabled:true};
        forge.initialize({dbPath:f.directory+'/projectforge.sqlite',workspaceService:{list:()=>[ws],getActiveWorkspaceId:()=>ws.id}});
        const {details}=await forge.processToolCall({command:'CreateProject',workspace:'isolated',name:'Isolated',
            ...(mode==='conflict'&&{maid:'somebody'})});
        project=details.project.id;
        await forge.cleanup();
        if(mode==='otherRoot')fs.writeFileSync(filePath,'INITIAL');
        if(mode!=='unknownOwner')setGrants({legacyProjectIds:[project]});
    }
    let lateChecks=0;
    if(mode==='lastFence'){
        const {CHAT:dir}=require('./fixtures/coreSingleHarness.cjs');
        const forge=require(dir+'/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
        const run=forge.processToolCall;
        forge.processToolCall=(args,context)=>{
            if(args.command!=='EditCode')return run(args,context);
            return run(args,{...context,beforeFileDispatch(...params){
                lateChecks++;
                fs.writeFileSync(file,JSON.stringify({...config,agents:[]}));
                aa.reloadConfig();
                return context.beforeFileDispatch(...params);
            }});
        };
        t.after(()=>{forge.processToolCall=run;});
    }
    provider.setReply((body,res)=>{
        const text=JSON.stringify(body.messages);
        let content;
        if(text.includes('PARTNER_TEST_PERSONA')){
            child++;childText+=text;
            if(child===1)offered=text.includes('AcceptInvitation')&&text.includes('DeclineInvitation');
            if(JSON.stringify(body.messages.at(-1)).includes('INITIAL'))seen=true;
            if(mode==='grantRevoked' && child===3)setGrants({projectInviteEdit:[]});
            if(mode==='legacyRevoked' && child===3)setGrants({legacyProjectIds:[]});
            if(mode==='stale' && child===3)fs.writeFileSync(filePath,'CONCURRENT');
            if(mode==='unlisted' && child===3){
                fs.writeFileSync(file,JSON.stringify({...config,agents:[]}));
                aa.reloadConfig();
            }
            if(mode==='revoked' && child===3){
                paused=toggle(false,item().version);
                paused.then(()=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:edit}}]})),()=>res.end());
                return;
            }
            content=steps.shift()||report;
        }else{
            owner++;
            if(owner===1){
                discovered=text.includes('AgentAssistant')&&text.includes('Partner');
                content=mode==='otherRoot'?cmd('ListFiles'):cmd('CreateFile',{path,content:'INITIAL'});
            }else if(owner===2){
                const match=/projectId[^A-Za-z0-9_-]+([A-Za-z0-9_-]+)/.exec(JSON.stringify(body.messages.at(-1)));
                project=match?.[1];
                observed=project===rows().projects[0]?.id;
                retry=invite(project,mode==='read'?{project_access:'read'}:mode==='wrong'?{project_id:'wrong'}:
                    mode==='uninvited'?{agent_name:'Stranger'}:{});
                content=retry;
            }else if(mode==='noRead'&&owner===3){
                content=retry;
            }else{
                ownerReceipt+=JSON.stringify(body.messages.at(-1));
                content=mode==='duplicate'&&owner===3?retry:quiet;
            }
        }
        if(mode==='noRead'&&owner===2)content=read;
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
    });
    await toggle(true,0);
    await wait(()=>item().outcome || item().state==='paused','invitation wake');
    if(paused){
        await paused;
        await wait(()=>!['running','waiting_approval','cancelling'].includes(works()[0].status),'activity fenced');
    }
    const tasks=()=>db().prepare('select * from core_aa_tasks').all();
    const actions=()=>db().prepare('select plugin_name,status,error_code from work_invocations').all();
    const state=rows();
    t.diagnostic(JSON.stringify({mode,owner,child,seen,offered,discovered,observed,outcome:item().outcome,work:works()[0]?.status,
        tasks:tasks().map(x=>x.state),attempts,actions:actions().map(x=>[x.plugin_name,x.status,x.error_code]),
        file:fs.readFileSync(filePath,'utf8').trim(),batches:state.batches.map(x=>[x.maid,x.kind])}));
    assert.equal(state.projects.length,1);
    assert.equal(state.projects[0].created_by,old?(mode==='conflict'?'somebody':null):'nobao');
    assert.equal(discovered,!['named','noGrant'].includes(mode),'visible partner must have an owner grant');
    assert.ok(observed,'project ID must be in the owner response');
    assert.equal(fs.readFileSync(f.root+'/outside.txt','utf8'),forged);
    assert.ok(!childText.includes(token)&&!childText.includes(forged)&&!childText.includes(diary),'no outside content');
    const written=['edit','duplicate','loss','legacy'].includes(mode);
    if(mode==='otherRoot'){
        assert.equal(child,0);assert.equal(tasks().length,0);
        assert.equal(state.batches.length,0);assert.equal(fs.readFileSync(filePath,'utf8'),'INITIAL');
        return;
    }
    if(['choose','chinese','create'].includes(mode)){
        assert.equal(fs.readFileSync(root+'/second.txt','utf8').trim(),'BY_PARTNER');
        assert.equal(fs.readFileSync(filePath,'utf8').trim(),'INITIAL');
        assert.deepEqual(state.batches.map(b=>b.maid),['nobao',peerId]);
        assert.equal(JSON.parse(tasks()[0].identity_json).agentBaseName,baseName);
        assert.ok(state.batches.every(b=>b.project_id===project));
        assert.deepEqual(attempts,['AcceptInvitation','CreateFile']);
        assert.equal(tasks()[0].state,'completed');
        return;
    }
    assert.equal(fs.readFileSync(filePath,'utf8').trim(),written?'CORRECTED':mode==='stale'?'CONCURRENT':'INITIAL');
    assert.deepEqual(state.batches.map(b=>b.maid),written?['nobao','aa:PEER']:['nobao']);
    assert.ok(state.batches.every(b=>b.project_id===project));
    if(['wrong','uninvited','unknownOwner','conflict','otherRoot','readOnly','noGrant','cap','named'].includes(mode)){
        assert.equal(child,0);assert.equal(tasks().length,0);
        if(mode==='noGrant')assert.equal(works()[0].status,'completed');
        return;
    }
    assert.equal(tasks().length,1);
    assert.ok(offered);
    const task=tasks()[0];
    const work=works()[0];
    assert.equal(task.work_id,work.id);
    assert.equal(JSON.parse(task.identity_json).agentBaseName,'PEER');
    if(['decline','pending','escape'].includes(mode))assert.equal(seen,false);
    if(mode==='pending')assert.deepEqual(attempts,[]);
    if(mode==='decline'){
        assert.deepEqual(attempts,['DeclineInvitation']);assert.match(ownerReceipt,/declined/);
    }
    if(mode==='pending')assert.match(ownerReceipt,/pending/);
    if(mode==='lastFence'){
        assert.equal(lateChecks,1);assert.equal(task.state,'unknown');
        assert.equal(work.status,'review_required');
    }
    if(mode==='read'||mode==='forge')assert.deepEqual(attempts,['AcceptInvitation','ReadCode']);
    if(mode==='escape'||mode==='private'){
        assert.deepEqual(attempts,['AcceptInvitation']);
        assert.equal(child,mode==='escape'?4:5);
        assert.match(childText,/CORE_NATIVE_CAPABILITY_DENIED/);
    }
    if(['revoked','unlisted','grantRevoked','legacyRevoked'].includes(mode)){
        assert.equal(work.status,'review_required');assert.equal(task.state,'unknown');
        assert.deepEqual(attempts,['AcceptInvitation','ReadCode']);
        if(mode==='revoked')assert.equal(item().state,'paused');
        return;
    }
    if(mode==='noRead')assert.match(childText,/requiresRead/);
    if(mode==='edit'||mode==='duplicate'||mode==='legacy'){
        assert.ok(seen);assert.equal(child,4);
        assert.equal(work.status,'completed');
        assert.match(ownerReceipt,/REPORT_ONLY/);
        assert.equal(task.state,'completed');
        const verified=f.core.runner.agentAssistant.checkedArchive(work,task);
        const audit=JSON.parse(verified.resultContent.split('\n')[0]);
        assert.deepEqual(audit,{owner:'nobao',agentId:'aa:PEER',decision:'accepted',projectId:project,access:'edit',lastBatch:state.batches.at(-1).id});
        assert.deepEqual(attempts,['AcceptInvitation','ReadCode','EditCode']);
        assert.equal(db().prepare('SELECT count(*) n FROM core_aa_attempts a join work_invocations i on i.id=a.id where a.task_id=? and i.work_id=? and i.status=?').get(task.id,work.id,'returned').n,3);
    }
    if(mode==='loss'){
        assert.equal(lost,1);
        assert.ok(actions().some(x=>x.plugin_name==='ProjectForge'&&x.status==='unknown'));
        assert.equal(work.status,'review_required');
        assert.equal(task.state,'unknown');
    }
    if(written){
        const calls=provider.calls.length;
        env.ctx.VCP_CORE_R3_NATIVE_SPACE=root;
        if(mode!=='duplicate'){
            await f.stopCore();
            await svc.shutdown();
            const proc=require('node:child_process').spawnSync(process.execPath,[
                '--require',require.resolve('../collaboration/fixtures/loopback.cjs'),
                require.resolve('./fixtures/inviteCold.cjs'),JSON.stringify({directory:f.directory,workspace:f.workspace,
                    workId:work.id,taskId:task.id,project,owner:'nobao',expected:task.state,creator:state.projects[0].created_by})
            ],{encoding:'utf8',timeout:15000});
            assert.equal(proc.status,0,proc.stderr+proc.stdout);
            assert.ok(proc.stdout.includes('COLD_OK '+task.state+' providerCalls=0'));
            t.diagnostic('cold Node '+mode+': '+task.state+', original registration not inherited, no replay');
        }
        await env.restart();
        assert.equal(provider.calls.length,calls);
        assert.deepEqual(rows(),state);assert.equal(works().length,1);
        assert.equal(tasks()[0].id,task.id);
        assert.equal(tasks()[0].state,task.state);
        if(mode==='loss'){
            const fence=require(BOX+'/core/fileEffectFence');
            assert.throws(()=>fence.check(f.core.store,require(BOX+'/modules/fileOperationReceipt').projectEffect(root)),
                {code:'FILE_WRITE_REVIEW_REQUIRED'});
        }else {
            assert.match(f.core.runner.agentAssistant.checkedArchive(work,tasks()[0]).resultContent,/REPORT_ONLY/);
            const prior=require(BOX+'/modules/commitments/wakeContext').previousActivity;
            const next={id:randomUUID(),created_at:Date.now()+1};
            const receipt=prior(f.core,next,'nobao').partners[0];
            assert.equal(receipt.agent,'PEER');assert.equal(receipt.id,task.id);
            assert.equal(receipt.archive,'verified');assert.match(receipt.summary,/REPORT_ONLY/);
            assert.equal(prior(f.core,next,'someoneElse'),undefined);
            assert.doesNotMatch(JSON.stringify(receipt),/INITIAL|CORRECTED|Check idea.txt/);
        }
        t.diagnostic(JSON.stringify({mode,restart:true,aa:task.state,unchangedBatches:state.batches.length,extraProviderCalls:provider.calls.length-calls}));
    }
    if(mode==='legacy'||mode==='edit'){
        const phone=await f.mobile();
        const desktop=(await env.state(a)).activity;
        const mobile=(await phone.call(a.route+'/works')).responsibilities.activity;
        assert.deepEqual(mobile.receipt,desktop.receipt);
        assert.ok(mobile.receipt.actions.some(x=>x.name==='AgentAssistant'));
        assert.doesNotMatch(JSON.stringify([desktop,mobile]),/REPORT_ONLY|idea\.txt|INITIAL|CORRECTED|PARTNER_TEST_PERSONA/);
        assert.equal((await phone.call(env.c.route+'/works')).responsibilities?.activity,undefined);
        assert.equal((await (await f.mobile(['read'])).call(a.route+'/works')).responsibilities?.activity,undefined);
        assert.equal(db().prepare('SELECT count(*) n FROM work_invocations WHERE work_id=? AND result_json IS NOT NULL').get(work.id).n,0);
    }
    if(mode==='legacy'){
        // A new wake can read the previous report. Its fresh read-only offer
        // cannot recover edit permission from the previous accepted task.
        setGrants({projectInviteEdit:[],projectInviteRead:['aa:PEER']});
        let parent=0,partner=0,previous='',second='';
        provider.setReply((body,res)=>{
            const text=JSON.stringify(body.messages);
            let content;
            if(text.includes('PARTNER_TEST_PERSONA')){
                second+=text;
                content=[accept,read,cmd('EditCode',{path,target:'CORRECTED',content:'FORBIDDEN'}),report][partner++]||report;
            }else{
                if(!parent)previous=text;
                content=parent++===0?invite(project,{project_access:'read'}):quiet;
            }
            res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
        });
        const real=Date.now,offset=item().event.at+1000-real();
        const clock=t.mock.method(Date,'now',()=>real()+offset);
        try{
            f.core.commitments.progress.tick();
            f.core.commitments.progress.activity.tick();
            await wait(()=>works().length===2 && item().outcome==='quiet','next independent wake');
        }finally{clock.mock.restore();}
        assert.match(previous,/REPORT_ONLY/);
        assert.doesNotMatch(previous,/CORRECTED|Check idea\.txt|PARTNER_TEST_PERSONA/);
        assert.equal(tasks().length,2);
        const fresh=tasks().find(r=>r.id!==task.id);
        assert.ok(fresh && fresh.work_id!==work.id && fresh.state==='completed');
        assert.match(second,/CORRECTED/);
        assert.deepEqual(attempts.slice(3),['AcceptInvitation','ReadCode']);
        assert.deepEqual(rows(),state);
        assert.equal(fs.readFileSync(filePath,'utf8').trim(),'CORRECTED');
        t.diagnostic('next wake: verified report, new AA task, read only, same project and batches');
    }
    if(mode==='edit'){
        // A fresh ordinary AA task on the very same peer must not recover
        // authority from the earlier verified archive, ID or a model signature.
        let sender=0,other=0;
        const replies=[];
        provider.setReply((body,res)=>{
            const text=JSON.stringify(body.messages);
            let content;
            if(text.includes('PARTNER_TEST_PERSONA')){
                other++;
                if(other>1)replies.push(JSON.stringify(body.messages.at(-1)));
                content=other===1?cmd('AcceptInvitation',{projectId:project}):other===2?read:report;
            }else content=++sender===1?nativeCall('AgentAssistant',{agent_name:'Partner',
                prompt:'An ordinary task',task_delegation:'true'}):'done';
            res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
        });
        await env.send(a,'ordinary delegation');
        await wait(()=>tasks().some(x=>x.id!==task.id && x.state==='completed'),'ordinary AA completion');
        assert.equal(other,3);assert.equal(tasks().length,2);
        t.diagnostic(JSON.stringify({ordinaryChildRequests:other,deniedReplies:replies.length,aaTasks:tasks().length}));
        assert.doesNotMatch(JSON.stringify(replies),/CORRECTED/);
        assert.equal(f.core.runner.chat.config.pluginManager.getServiceModule('ProjectForge'),svc);
        assert.equal(replies.length,2);
        for(const reply of replies)assert.match(reply,/未找到名为.*ProjectForge/);
        assert.deepEqual(rows(),state);
        assert.deepEqual(attempts,['AcceptInvitation','ReadCode','EditCode']);
        t.diagnostic('same peer in an ordinary task after restart: acceptance and read refused, no new file action');
    }
}
for(const mode of ['choose','chinese','cap','named','noGrant','readOnly','grantRevoked','legacy','unknownOwner','conflict','otherRoot','legacyRevoked','stale','create','edit','lastFence','decline','pending','read','noRead','escape','private','forge','wrong','uninvited','revoked','unlisted','duplicate','loss'])
    test('private invitation: '+mode,t=>inviteScenario(t,mode));
