"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {createAdminHandoff,AUDIENCE,COOKIE}=require("../../apps/server/modules/modelConnections/adminHandoff.cjs");
const raw="https://paired-r3.test",wrong="https://somewhere-else.test";
const pair="a".repeat(43),regular="b".repeat(43),proof="c".repeat(43);
function fixture(){
    let time=100_000,draining=false;
    const row={deviceId:"owned-desktop",origin:raw,workspace:"r3",storageId:"owned-core",owner:true,kind:"desktop",expiresAt:time+1_500_000,roleVersion:1};
    const nonOwner={...row,deviceId:"regular-desktop",owner:false};
    const byBearer=new Map([[pair,row],[regular,nonOwner]]);
    const byId=new Map([[row.deviceId,row],[nonOwner.deviceId,nonOwner]]);
    const flow=createAdminHandoff({origin:raw,workspace:row.workspace,storageId:row.storageId,now:()=>time,isDraining:()=>draining,
        resolvePair:x=>byBearer.get(x),liveOwner:x=>byId.get(x)});
    const common={trustedTls:true,hostOrigin:raw,origin:raw};
    const issue=(overrides={})=>flow.issue({...common,method:"POST",audience:AUDIENCE,workspace:row.workspace,storageId:row.storageId,
        deviceBearer:pair,clientProof:proof,...overrides});
    const exchange=(ticket,overrides={})=>flow.exchange({...common,method:"POST",audience:AUDIENCE,ticket,clientProof:proof,...overrides});
    const requireSession=(cookie,overrides={})=>flow.requireSession({...common,method:"GET",cookie,...overrides});
    return {issue,exchange,requireSession,flow,byBearer,byId,row,advance:delta=>{time+=delta;},drain:()=>{draining=true},common};
}
const bare=r=>r.setCookie.split(";")[0];
test("a paired Core Owner can open one Admin session with no password or credential URL",()=>{
    const f=fixture(),offer=f.issue();
    assert.equal(offer.exchangePath,"/core/api/r3-admin/session/exchange");assert(!offer.exchangePath.includes(offer.ticket));
    const r=f.exchange(offer.ticket);
    assert.equal(r.landingPath,"/AdminPanel/base-config");assert(!r.landingPath.includes(offer.ticket));
    assert.match(r.setCookie, new RegExp("^"+COOKIE+"=[A-Za-z0-9_-]{43}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600$"));
    assert(!r.setCookie.includes("Domain="));
    const active=f.requireSession(bare(r),{origin:undefined});
    assert.deepEqual(active,{coreAdminOwner:true,deviceId:f.row.deviceId,workspace:"r3",storageId:"owned-core",origin:raw,audience:AUDIENCE,expiresAt:r.expiresAt});
    assert.throws(()=>f.exchange(offer.ticket),{code:"R3_ADMIN_TICKET_USED_OR_INVALID"});
});
test("regular, unpaired and revoked devices do not get a launch, even if the browser appears remote/legitimate",()=>{
    const f=fixture();
    assert.throws(()=>f.issue({deviceBearer:regular}),{code:"R3_ADMIN_PAIRED_OWNER_REQUIRED"});
    assert.throws(()=>f.issue({deviceBearer:"z".repeat(43)}),{code:"R3_ADMIN_PAIRED_OWNER_REQUIRED"});
    f.byId.delete(f.row.deviceId);
    assert.throws(()=>f.issue(),{code:"R3_ADMIN_PAIRED_OWNER_REQUIRED"});
    assert.throws(()=>f.requireSession(undefined,{origin:undefined}),{code:"R3_ADMIN_SESSION_REQUIRED"});
});
test("wrong HTTPS origin, audience, original client proof or URL transport never establishes a session",()=>{
    for(const patch of [{origin:wrong},{hostOrigin:wrong},{trustedTls:false},{audience:"chat"},{hasUrlCredentials:true},{clientProof:"x".repeat(43)}]){
        const f=fixture(),t=f.issue().ticket;
        assert.throws(()=>f.exchange(t,patch));
        assert.throws(()=>f.exchange(t),{code:"R3_ADMIN_TICKET_USED_OR_INVALID"});
    }
    const f=fixture();
    assert.throws(()=>f.issue({storageId:"other-core"}),{code:"R3_ADMIN_ISSUE_INVALID"});
    assert.throws(()=>f.issue({audience:"ordinary-chat"}),{code:"R3_ADMIN_ISSUE_INVALID"});
    assert.throws(()=>f.issue({hostOrigin:wrong}),{code:"R3_ADMIN_ORIGIN_DENIED"});
});
test("expires quickly, cannot be used after owner revocation, and a role change invalidates any existing session",()=>{
    const f=fixture();
    const expired=f.issue().ticket;f.advance(30001);
    assert.throws(()=>f.exchange(expired),{code:"R3_ADMIN_TICKET_EXPIRED"});
    const waiting=f.issue().ticket;
    const existing=bare(f.exchange(f.issue().ticket));
    f.byId.set(f.row.deviceId,{...f.row,roleVersion:2});
    assert.throws(()=>f.exchange(waiting),{code:"R3_ADMIN_ROLE_CHANGED"});
    assert.throws(()=>f.requireSession(existing),{code:"R3_ADMIN_ROLE_CHANGED"});
    const g=fixture();
    const r=g.exchange(g.issue().ticket);
    g.advance(600001);
    assert.throws(()=>g.requireSession(bare(r)),{code:"R3_ADMIN_SESSION_EXPIRED"});
});
test("cookie only, malformed or duplicate cookies, cross-origin, and missing CSRF cannot mutate Admin settings",()=>{
    const f=fixture(),r=f.exchange(f.issue().ticket),c=bare(r);
    assert.throws(()=>f.requireSession("admin_auth=not-an-R3-session"),{code:"R3_ADMIN_SESSION_REQUIRED"});
    assert.throws(()=>f.requireSession(c+"; "+c),{code:"R3_ADMIN_SESSION_REQUIRED"});
    assert.throws(()=>f.requireSession(c,{method:"POST"}),{code:"R3_ADMIN_CSRF_DENIED"});
    assert.throws(()=>f.requireSession(c,{method:"POST",origin:undefined,csrf:r.csrf}),{code:"R3_ADMIN_ORIGIN_DENIED"});
    assert.throws(()=>f.requireSession(c,{method:"POST",origin:wrong,csrf:r.csrf}),{code:"R3_ADMIN_ORIGIN_DENIED"});
    assert.throws(()=>f.requireSession(c,{method:"POST",csrf:"y".repeat(43)}),{code:"R3_ADMIN_CSRF_DENIED"});
    assert.equal(f.requireSession(c,{method:"PATCH",csrf:r.csrf}).coreAdminOwner,true);
    assert.match(f.flow.revoke({...f.common,method:"DELETE",csrf:r.csrf,cookie:c}),/Max-Age=0$/);
    assert.throws(()=>f.requireSession(c),{code:"R3_ADMIN_SESSION_EXPIRED"});
});
test("no new Owner handoffs or usage while the same Core is draining",()=>{
    const f=fixture(),r=f.exchange(f.issue().ticket);
    f.drain();
    assert.throws(()=>f.issue(),{code:"R3_ADMIN_HOST_DRAINING"});
    assert.throws(()=>f.requireSession(bare(r)),{code:"R3_ADMIN_HOST_DRAINING"});
});
