'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {once} = require('node:events');
const {randomUUID} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const cloud = require('../modules/bootstrap/mac-cloud.cjs');
const {exportCloudBinding} = require('../modules/services/trustedConversation/isolatedEnrollment.cjs');
const {openLocalCore} = require('../modules/services/localCoreRuntime');

function temp(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'r3-cloud-test-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    return root;
}

test('one public enrollment record, no replacement on changed device, storage, origin or key',async t=>{
    const root=temp(t), config={...cloud,storageId:randomUUID()};
    const target={...config,deviceId:randomUUID(),unused:'not-exportable'};
    const fingerprint='3'.repeat(64);
    for(let i=0;i<2;i++)await exportCloudBinding(root,config,target,fingerprint);
    const exported=JSON.parse(fs.readFileSync(path.join(root,'enrollment.public.json')));
    assert.deepEqual(exported,{deviceId:target.deviceId,origin:cloud.origin,storageId:target.storageId,
        workspace:'cloudnext',ownerId:'nobao',fingerprint});
    for(const patch of [{deviceId:randomUUID()},{storageId:randomUUID()},{origin:'https://other.invalid'},{workspace:'other'}])
        await assert.rejects(exportCloudBinding(root,config,{...target,...patch},fingerprint));
    await assert.rejects(exportCloudBinding(root,config,target,'4'.repeat(64)));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,'enrollment.public.json'))),exported);
});

test('isolated HTTPS and WSS carry only the native credentials for each route',async t=>{
    const root=temp(t), storageId=randomUUID(), deviceId=randomUUID(), workspace=cloud.workspace;
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=Fixture',
        '-addext','subjectAltName=IP:127.0.0.1','-addext','basicConstraints=critical,CA:TRUE',
        '-keyout','test.key','-out','test.crt'],{cwd:root,stdio:'ignore'});
    const cert=fs.readFileSync(path.join(root,'test.crt'),'utf8');
    const paths={}, env={VCPCHAT_APP_DATA_DIR:'other',VCPCHAT_CORE_DEVICE_TOKEN:'unexpected'};
    const app={name:cloud.productName,isPackaged:true,getPath:()=>root,
        commandLine:{hasSwitch:()=>false},setPath:(name,value)=>{paths[name]=value;}};
    const config=cloud.configure(app,{storageId,ca:cert},env);
    assert.equal(env.VCPCHAT_CORE_DEVICE_TOKEN,undefined);
    assert.equal(paths.userData,path.join(root,cloud.appId,'profile'));
    assert.equal(paths.sessionData,paths.userData);
    const events=[];
    const server=require('node:https').createServer({key:fs.readFileSync(path.join(root,'test.key')),cert},(req,res)=>{
        events.push([req.url,req.headers.authorization,req.headers['x-vcp-core-storage-id']]);
        const replies={
            '/pair':{token:'a'.repeat(43),workspace},
            '/session':{workspace,deviceId,permissions:['read','execute','notifications'],wsTicketVersion:1},
            '/identity':{workspace,storageId},
            '/desktop-directory':{agents:[],topics:[]},
            '/challenge':{error:{code:'TRUSTED_CLIENT_NOT_ENROLLED'}},
            '/ws-ticket':{wsPath:'/core/ws/vcplog',expiresInSec:20,ticket:'b'.repeat(43)}
        };
        if(req.url.endsWith('/challenge'))res.statusCode=404;
        res.end(JSON.stringify(replies[req.url.slice(req.url.lastIndexOf('/'))]));
    });
    const ws=new (require('ws').WebSocketServer)({server});
    const handshake=once(ws,'connection');
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const origin='https://127.0.0.1:'+server.address().port;
    cloud.active={...config,origin};
    t.after(async()=>{
        delete cloud.active;
        for(const client of ws.clients)client.terminate();
        ws.close();await config.dispatcher.close();server.close();
    });
    await assert.rejects(fetch(origin));
    const Module=require('node:module'), load=Module._load;
    t.mock.method(Module,'_load',(name,...args)=>name==='electron'?{safeStorage:{
        isEncryptionAvailable:()=>true,encryptString:()=>Buffer.from('fixture'),
        decryptString:()=> 'a'.repeat(43)
    }}:load.call(Module,name,...args));
    const options={queue:{configureSync(){}},workspace,appDataRoot:paths.userData,remoteOrigin:origin,
        readSettings:async()=>({}),expectedStorageId:storageId,remotePairCode:'fixture'};
    await assert.rejects(openLocalCore({...options,remoteOrigin:'https://elsewhere.invalid'}));
    await assert.rejects(openLocalCore({...options,expectedStorageId:randomUUID()}));
    const runtime=await openLocalCore(options);
    const {target,post}=runtime.cloudSigner();
    assert.deepEqual(target,{workspace,deviceId,storageId,origin});
    assert.throws(()=>post('https://elsewhere.invalid/core/api/human-client/',{method:'POST'}));
    await assert.rejects(post(origin+'/core/api/human-client/sessions/challenge',{method:'POST',body:'{}'}),
        {code:'TRUSTED_CLIENT_NOT_ENROLLED'});
    assert.deepEqual(events.at(-1),['/core/api/human-client/sessions/challenge','Bearer '+'a'.repeat(43),storageId]);
    const socket=await runtime.getNativeWsAccess().openSocket('vcplog');
    await once(socket,'open');
    const [,req]=await handshake;
    assert.equal(req.headers.authorization,undefined);
    assert.equal(req.headers['x-vcp-ws-ticket'],'b'.repeat(43));
    socket.terminate();
    await runtime.close();
    await assert.rejects(openLocalCore(options),{code:'CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED'});
    const reopened=await openLocalCore({...options,remotePairCode:undefined});
    assert.deepEqual(reopened.cloudSigner().target,target);
    assert.equal(events.filter(([url])=>url.endsWith('/pair')).length,1);
    await reopened.close();
    assert.throws(()=>cloud.configure(app,{storageId:randomUUID(),ca:cert},env));
});
