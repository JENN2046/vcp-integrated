'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const express = require('express');
const {startCoreHost} = require('../core/host');
const {administer} = require('../core/pairDevice');
const {createPairedAdminSocket} = require('../modules/modelConnections/pairedAdminSocket.cjs');
const {AUDIENCE} = require('../modules/modelConnections/adminHandoff.cjs');

test('daily Owner uses only the paired public ingress, persists across restart and respects revocation',
    {skip:process.platform!=='linux'}, async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'owner-daily-'));
    const file=path.join(root,'nginx.sock');
    const origin='https://desktop.invalid', primary='https://private.invalid';
    const env={VCP_CORE_MODE:'remote',VCP_CORE_DATA_DIR:root,VCP_CORE_WORKSPACE:'personal',
        VCP_CORE_REMOTE_ORIGIN:primary,VCP_CORE_PUBLIC_ORIGIN:origin};
    let core,server,ingress,writes=0;
    async function open() {
        const app=express();
        app.set('trust proxy','loopback');
        ingress=createPairedAdminSocket(file,origin);
        core=startCoreHost({app,env,listenHost:'127.0.0.1',serverKey:'synthetic',chat:{},dailyAdminSocket:ingress});
        app.use('/core/api',core.remoteDesktopRouter);
        app.use(core.pairedAdminAssets);
        app.use('/admin_api',core.pairedAdminNative);
        app.post('/admin_api/fixture',(_req,res)=>res.json({writes:++writes}));
        server=http.createServer(app);
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
        await ingress.start(server);
    }
    async function close(){
        ingress.close();
        await new Promise(resolve=>server.close(resolve));
        await core.close();
    }
    t.after(async()=>{if (server?.listening) await close();fs.rmSync(root,{recursive:true,force:true});});
    await open();
    const session=core.remote.sessions;
    const pair=()=>session.redeem({code:session.createCode(['desktop','shared:personal:read','shared:personal:config']).pairingCode},null,'desktop');
    const owner=pair(),other=pair(),id=core.store.storageId;
    const grant=decision=>administer(env,['owner',owner.id,decision,'personal',id]);
    const call=(url,{body,device,cookie,csrf,viaSocket=true,host='desktop.invalid'}={})=>new Promise((resolve,reject)=>{
        const req=http.request({agent:false,path:url,method:body?'POST':'GET',
            ...(viaSocket?{socketPath:file}:{hostname:'127.0.0.1',port:server.address().port}),
            headers:{host,origin:'https://'+host,'x-forwarded-host':host,'x-forwarded-proto':'https',
                'x-vcp-core-storage-id':id,...(body&&{'content-type':'application/json'}),
                ...(device&&{authorization:'Bearer '+device.token}),...(cookie&&{cookie}),
                ...(csrf&&{'x-r3-admin-csrf':csrf})}},res=>{
                let raw='';res.on('data',chunk=>{raw+=chunk;});
                res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,
                    data:res.headers['content-type']?.includes('json')? JSON.parse(raw):null}));
            });
        req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
    });
    const base='/core/api/r3-admin/';
    const discovery=async(device,host)=> (await call('/core/api/session',{device,viaSocket:false,host})).data.pairedAdmin;
    const body={audience:AUDIENCE,clientProof:randomBytes(32).toString('base64url')};
    const issue=options=>call(base+'handoff',{device:owner,body,...options});
    async function login(){
        const offer=await issue();assert.equal(offer.status,200);
        const accepted=await call(base+'session/exchange',{body:{...body,ticket:offer.data.ticket}});
        assert.equal(accepted.status,200);
        return {cookie:accepted.headers['set-cookie'][0].split(';')[0],csrf:accepted.data.csrf};
    }
    grant('on');
    assert.deepEqual(await discovery(owner),{enabled:true,owner:true});
    assert.deepEqual(await discovery(other),{enabled:true,owner:false});
    assert.equal(await discovery(owner,'private.invalid'),undefined);
    assert.equal((await issue({device:other})).status,403);
    assert.equal((await issue({host:'private.invalid'})).status,403);
    assert.equal((await issue({viaSocket:false})).status,403);
    assert.equal((await call('/AdminPanel/dashboard')).status,403);
    const first=await login();
    assert.equal((await call('/admin_api/check-auth',first)).data.authenticated,true);
    assert.equal((await call('/admin_api/fixture',{body:{},cookie:first.cookie})).status,403);
    assert.equal((await call('/admin_api/fixture',{body:{},...first})).data.writes,1);
    await close();await open();
    assert.equal((await call(base+'session',first)).status,401);
    assert.equal((await discovery(owner)).owner,true);
    const fresh=await login();
    grant('off');
    assert.equal((await call(base+'session',fresh)).status,403);
    assert.equal((await issue()).status,403);
    assert.equal(writes,1);
});
