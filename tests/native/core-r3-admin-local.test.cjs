'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {setup}=require('./fixtures/commitmentSession.cjs');
const {host,localProvider,coreFixture}=require('./fixtures/coreSingleHarness.cjs');
const {attachCoreOwnerAdmin}=require('../../apps/server/modules/modelConnections/pairedAdmin.cjs');
const {beginPairedAdmin,verifyLeaf,COOKIE}=require('../../apps/desktop/modules/services/pairedAdminHandoff.cjs');

function localAdmin(f,desktop){
    const {core,endpoint:origin,workspace}=f;
    const {storageId}=core.store;
    const {deviceId}=desktop;
    core.remote.pairedAdmin=attachCoreOwnerAdmin(core.remote,{listener:req=>
        req.socket.encrypted && req.get('host')===new URL(origin).host ? {trustedTls:true,hostOrigin:origin}:null});
    assert.ok(core.remote.pairedAdmin);
    core.remoteDesktopRouter=core.remote.router('desktop');
    function open(device=desktop){
        return beginPairedAdmin({identity:{deviceId:device.deviceId,storageId,origin,workspace},
            assertCurrent(){},certificate:url=>verifyLeaf(url,f.certificate),
            request:async(route,body,pair)=>{const response=await f.request(route,{body,headers:{'x-vcp-core-storage-id':storageId,
                ...(pair&&{authorization:'Bearer '+device.token})}});
                if(!response.ok)throw Object.assign(Error((await response.json()).code),{status:response.status});
                return response;
            }});
    }
    const status=async access=>(await f.request('/core/api/r3-admin/session',{
        headers:{cookie:COOKIE+'='+access.cookie}})).status;
    function grant(decision,id=deviceId,db=storageId){
        require('node:child_process').execFileSync(process.execPath,
            [require.resolve('../../apps/server/core/pairDevice.js'),'owner',id,decision,workspace,db],
            {stdio:'pipe',env:{SystemRoot:process.env.SystemRoot,VCP_CORE_REMOTE_ORIGIN:origin,
                VCP_CORE_DATA_DIR:f.directory}});
    }
    return {open,grant,status};
}

test('local Core grants and revokes a specific desktop without a responsibility signer',async t=>{
    const f=await coreFixture(t,host(await localProvider(t)).chat);
    const desktop=await f.pair('desktop',['read','execute','config']);
    const other=await f.pair('desktop',['read','execute','config']);
    const reader=await f.pair('desktop',['read']);
    const {open,status,grant}=localAdmin(f,desktop);
    await assert.rejects(open(),{code:'R3_ADMIN_OWNER_REQUIRED'});
    assert.throws(()=>grant('on',reader.deviceId));
    assert.throws(()=>grant('on',desktop.deviceId,'wrong'));
    grant('on');
    const access=await open();
    await assert.rejects(open(other),{code:'R3_ADMIN_OWNER_REQUIRED'});
    assert.equal(await status(access),200);
    grant('off');
    assert.equal(await status(access),403);
    grant('on');
    assert.equal(await status(access),403);
    assert.equal(await status(await open()),200);
});

test('signing alone grants no admin access and signing revocation leaves Owner intact',async t=>{
    const {f,desktop,transport}=await setup(t,false,undefined,false,'local-owner');
    const {open,status,grant}=localAdmin(f,desktop);
    await assert.rejects(open(),{code:'R3_ADMIN_OWNER_REQUIRED'});
    grant('on');
    const access=await open();
    const receipt=await transport.authenticate();
    await transport.revoke(receipt.session.sessionId);
    await assert.rejects(transport.authenticate());
    assert.equal(await status(access),200);
    assert.equal(await status(await open()),200);
});
