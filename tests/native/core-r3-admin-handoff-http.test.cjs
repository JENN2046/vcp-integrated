"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createAdminHandoff,AUDIENCE,COOKIE}=require("../../apps/server/modules/modelConnections/adminHandoff.cjs");
const {createAdminProtocol}=require("../../apps/server/modules/modelConnections/adminHttp.cjs");

const origin="https://synthetic-admin.test",bodyToken="t".repeat(43),nonce="a".repeat(43);
function fixture(){
    const owner={deviceId:"owner",kind:"desktop",owner:true,roleVersion:2,workspace:"ws",storageId:"core-one",
        origin,expiresAt:Date.now()+500000};
    const core=createAdminHandoff({origin,workspace:"ws",storageId:"core-one",
        resolvePair:v=>v===bodyToken?owner:null,liveOwner:v=>v===owner.deviceId?owner:null});
    const tls=new WeakMap();
    const h=createAdminProtocol({handoff:core,workspace:owner.workspace,storageId:owner.storageId,listener:req=>tls.get(req)});
    function hit(route,{method="POST",body,headers={},path="/test",secure=true,hostOrigin=origin}={}){
        const request={method,originalUrl:path,body,headers:{origin,...headers}};
        tls.set(request,{trustedTls:secure,hostOrigin});
        const response={headers:{},set(k,v){this.headers[k]=v;return this;},status(code){this.code=code;return this;},json(o){this.body=o;return this;}};
        h[route](request,response);return response;
    }
    function issue(overrides){
        return hit("issue",{body:{audience:AUDIENCE,clientProof:nonce},
            headers:{authorization:"Bearer "+bodyToken,"x-vcp-core-storage-id":"core-one"},...overrides});
    }
    return {hit,issue};
}
test("paired desktop can exchange through JSON body, never setting legacy Basic or credential URL",()=>{
    const f=fixture(),offer=f.issue();
    assert.equal(offer.code,200);
    assert.equal(offer.headers["Cache-Control"],"no-store");
    const path=offer.body.exchangePath;
    const swap=f.hit("exchange",{path,body:{audience:AUDIENCE,clientProof:nonce,ticket:offer.body.ticket}});
    assert.equal(swap.code,200);
    assert.equal(swap.body.landingPath,"/AdminPanel/base-config");
    assert(!JSON.stringify(swap.body).includes(offer.body.ticket));
    assert(!Object.hasOwn(swap.body,"setCookie"));
    assert.match(swap.headers["Set-Cookie"],new RegExp("^"+COOKIE+"="));
    const bare=swap.headers["Set-Cookie"].split(";")[0];
    assert.equal(f.hit("status",{method:"GET",headers:{cookie:bare}}).body.pairedOwner,true);
    assert.equal(f.hit("logout",{method:"POST",headers:{cookie:bare,"x-r3-admin-csrf":swap.body.csrf}}).body.ok,true);
    assert.equal(f.hit("status",{method:"GET",headers:{cookie:bare}}).code,401);
});
test("URL credentials, faux forwarding headers, a bearer on exchange, and mismatched Core are rejected before ordinary APIs",()=>{
    const f=fixture();
    assert.equal(f.issue({path:"/test?ticket=opaque"}).body.code,"R3_ADMIN_URL_CREDENTIALS_DENIED");
    assert.equal(f.issue({secure:false,headers:{origin,"x-forwarded-proto":"https","x-forwarded-host":"synthetic-admin.test",
        authorization:"Bearer "+bodyToken,"x-vcp-core-storage-id":"core-one"}}).body.code,"R3_ADMIN_TRANSPORT_UNBOUND");
    assert.equal(f.issue({headers:{authorization:"Bearer "+bodyToken,"x-vcp-core-storage-id":"second-core"}}).body.code,"R3_ADMIN_BINDING_INVALID");
    const offer=f.issue();
    assert.equal(f.hit("exchange",{headers:{authorization:"Bearer "+bodyToken},
        body:{audience:AUDIENCE,clientProof:nonce,ticket:offer.body.ticket}}).body.code,"R3_ADMIN_EXCHANGE_AUTH_HEADER_DENIED");
    assert.equal(f.hit("status",{method:"GET",headers:{"authorization":"Basic c3ludGhldGlj"}}).code,401);
});
