'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {setup}=require('./fixtures/commitmentSession.cjs');
const {attachPairedAdmin}=require('../../apps/server/modules/modelConnections/pairedAdmin.cjs');
const {beginPairedAdmin,verifyLeaf}=require('../../apps/desktop/modules/services/pairedAdminHandoff.cjs');

test('locally enrolled signing device can exchange its own live pairing over HTTPS',async t=>{
    const {f,desktop}=await setup(t,false,undefined,false,'local-owner');
    const {core,endpoint:origin,workspace}=f;
    const {storageId}=core.store;
    const {deviceId}=desktop;
    const identity={deviceId,storageId,origin,workspace};
    core.remote.pairedAdmin=attachPairedAdmin(core.remote,{deviceId,listener:req=>
        req.socket.encrypted && req.get('host')===new URL(origin).host ? {trustedTls:true,hostOrigin:origin}:null});
    assert.ok(core.remote.pairedAdmin);
    core.remoteDesktopRouter=core.remote.router('desktop');
    const access=await beginPairedAdmin({identity,assertCurrent(){},certificate:url=>verifyLeaf(url,f.certificate),
        request:(route,body,pair)=>f.request(route,{body,headers:{'x-vcp-core-storage-id':storageId,
            ...(pair&&{authorization:'Bearer '+desktop.token})}})});
    assert.equal(access.identity.deviceId,deviceId);
    assert.equal(access.origin,origin);
});
