'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {writeFile}=require('node:fs/promises');
const {join}=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {studioContinuity}=require('./fixtures/studioContinuity.cjs');

test('JSO actual entry restores a confirmed decision without exposing intake, new approvals or unrelated users',
    {skip:!process.env.JSO_TEST_ROOT,timeout:35000},async t=>{
    assert.ok(process.env.VCP_TEST_SERVER);
    const c=await studioContinuity(t,{loseHTTP:true,recovery:false});
    await assert.rejects(c.confirm(),/fetch failed/);
    const {dir,schedule,filename,coreOrigin,key,callbackKey}=await c.handoff();
    const authorityKeyFile=join(dir,'authority.test'),coreKeyFile=join(dir,'core.test'),config=join(dir,'recovery.json');
    const write=(file,data)=>writeFile(file,data,{mode:0o600,flag:'wx'});
    await write(authorityKeyFile,callbackKey);
    await write(coreKeyFile,key);
    await write(config,JSON.stringify({origin:c.origin,coreOrigin,storageId:c.f.core.store.storageId,filename,
        authorityKeyFile,coreKeyFile,grants:[{subject:'c-colleague',orderId:c.taskId}]}));
    const owner='synthetic-owner-'.repeat(3),other='synthetic-peer-'.repeat(3);
    const env={PATH:process.env.PATH,HOME:dir,HOST:'127.0.0.1',PORT:new URL(c.origin).port,
        DATABASE_PATH:schedule,UPLOAD_ROOT:join(dir,'uploads'),JSO_PUBLIC_BOARD:'enabled',
        JSO_BUSINESS_RUNTIME:'enabled',JSO_STUDIO_RECOVERY_FILE:config,
        JSO_BUSINESS_IDENTITIES_JSON:JSON.stringify([[owner,'Jenn'],[other,'Other']].map(([token,subjectId])=>({
            token,subjectId,role:'administrator',resourceIds:['Jenn']}))),
        KIOSK_SERVICE_CONTEXT:'WO03_ISOLATED_ACCEPTANCE',ORPHAN_CLEANUP_MODE:'disabled'};
    const child=spawn(process.execPath,['src/server.mjs'],{cwd:process.env.JSO_TEST_ROOT,env,stdio:['ignore','pipe','pipe']});
    let output='';
    child.stderr.on('data',chunk=>output+=chunk);
    t.after(async()=>{if(child.exitCode===null&&child.signalCode===null){const exited=once(child,'exit');child.kill('SIGTERM');await exited;}});
    const line=await Promise.race([once(child.stdout,'data').then(([data])=>String(data)),
        once(child,'exit').then(()=>{throw Error('startup failed '+output.slice(0,800));})]);
    assert.match(line,/listening on 127\.0\.0\.1/);
    const profile=await (await fetch(c.origin+'/api/client-profile')).json();
    assert.equal(profile.studioCoordinationDecision,true);
    assert.equal(profile.studioCoordinationSubmit,undefined);
    assert.equal((await fetch(c.origin+'/api/v3/studio-coordination/matters')).status,404);
    const post=(path,body,auth=owner)=>fetch(c.origin+path,{method:'POST',body:JSON.stringify(body),
        headers:{authorization:'Bearer '+auth,'content-type':'application/json',origin:c.origin}});
    const route=action=>'/api/v3/business/studio-coordination/'+action+'/'+c.requestC.requestId;
    const payload={version:c.version};
    assert.equal((await post(route('confirm'),{...payload,confirmed:true})).status,404);
    assert.equal((await post(route('preview'),{})).status,404);
    assert.equal((await post(route('reconcile'),payload,other)).status,404);
    assert.equal((await post(route('reconcile'),payload,'invalid')).status,401);
    const result=await post(route('reconcile'),payload);
    const data=await result.json();
    assert.equal(result.status,200,JSON.stringify(data));
    assert.equal(data.recovery.status,'verified');
    assert.equal(data.recovery.source,'agent');
    assert.equal(c.provider.calls.length,3);
    assert.equal((await post(route('reconcile'),payload)).status,200);
    assert.equal(c.provider.calls.length,3);
    const db=new DatabaseSync(schedule,{readOnly:true});
    try{
        assert.equal(db.prepare("SELECT COUNT(*) n FROM schedule_reschedule_operations WHERE operation_id LIKE 'STUDIO-C-%'").get().n,1);
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    }finally{db.close();}
});
