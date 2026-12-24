"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {readFileSync,mkdtempSync,rmSync}=require("node:fs");
const {tmpdir}=require("node:os");
const path=require("node:path");
const {execFileSync}=require("node:child_process");
const {createServer,request}=require("node:https");
const {randomBytes,createHash}=require("node:crypto");
const express=require("express");
const {CoreStore}=require("../../apps/server/core/store");
const {RemoteAccess}=require("../../apps/server/core/remoteAccess");
const {attachCoreOwnerAdmin}=require("../../apps/server/modules/modelConnections/pairedAdmin.cjs");
const {AUDIENCE}=require("../../apps/server/modules/modelConnections/adminHandoff.cjs");

test("isolated desktop Core route requires its actual paired Owner, verified TLS and live pairing",async t=>{
    const root=mkdtempSync(path.join(tmpdir(),"r3-paired-admin-fixture-"));
    const key=path.join(root,"fixture.key"),cert=path.join(root,"fixture.crt");
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-keyout",key,"-out",cert,
        "-sha256","-days","1","-nodes","-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1"],{stdio:"ignore"});
    const certificate=readFileSync(cert),app=express();
    const listener=createServer({key:readFileSync(key),cert:certificate},app);
    await new Promise((resolve,reject)=>{listener.once("error",reject);listener.listen(0,"127.0.0.1",resolve);});
    t.after(()=>new Promise(resolve=>listener.close(resolve)));
    const endpoint="https://127.0.0.1:"+listener.address().port;
    const workspace="test-r3";
    const store=new CoreStore(path.join(root,"core.sqlite"),workspace);
    t.after(()=>store.db.close());
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const core={workspace,store,runner:{draining:false},checkStorage(){},router(){return express.Router();}};
    const remote=new RemoteAccess(core,{origin:endpoint,hours:1});
    const prefix="shared:"+workspace+":";
    const redeem=permissions=>{
        const {pairingCode}=remote.sessions.createCode(["desktop",...permissions.map(p=>prefix+p)]);
        return remote.sessions.redeem({code:pairingCode},null,"desktop");
    };
    const owner=redeem(["read","execute","config"]), regular=redeem(["read","execute","config"]);
    const scopes=JSON.parse(store.db.prepare("SELECT scopes FROM mobile_sessions WHERE id=?").get(owner.id).scopes);
    const setScopes=items=>store.db.prepare("UPDATE mobile_sessions SET scopes=? WHERE id=?").run(JSON.stringify(items),owner.id);
    const approved=[...scopes,"core-owner:"+workspace+":1"];
    setScopes(approved);
    let ingress=true;
    const readIngress=req=>ingress&&req.socket.encrypted===true&&req.headers.host===new URL(endpoint).host ?
        {trustedTls:true,hostOrigin:endpoint}:null;
    assert.equal(attachCoreOwnerAdmin(remote,{deviceId:owner.id}),null);
    remote.pairedAdmin=attachCoreOwnerAdmin(remote,{listener:readIngress});
    app.use("/core/api",remote.router("desktop"));

    const invoke=(route,{body,bearer,cookie,csrf,origin=endpoint}={})=>new Promise((resolve,reject)=>{
        const r=request(endpoint+"/core/api/r3-admin/"+route,{method:body?"POST":"GET",ca:certificate,agent:false,
            headers:{origin,"x-vcp-core-storage-id":store.storageId,
                ...(body&&{"content-type":"application/json"}),
                ...(bearer&&{authorization:"Bearer "+bearer}),...(cookie&&{cookie}),
                ...(csrf&&{"x-r3-admin-csrf":csrf})}},response=>{
            let out="";
            response.on("data",data=>{out+=data;});
            response.on("end",()=>{try{resolve({status:response.statusCode,body:JSON.parse(out),headers:response.headers});}catch(e){reject(e);}});
        });
        r.on("error",reject);r.end(body?JSON.stringify(body):undefined);
    });
    const base=()=>({audience:AUDIENCE,clientProof:randomBytes(32).toString("base64url")});
    const create=v=>invoke("handoff",{body:v,bearer:owner.token});
    const exchange=(v,ticket)=>invoke("session/exchange",{body:{...v,ticket}});
    assert.equal((await invoke("handoff",{body:base(),bearer:regular.token})).status,403);
    assert.equal((await invoke("session")).status,401);
    ingress=false;
    assert.equal((await create(base())).body.code,"R3_ADMIN_TRANSPORT_UNBOUND");
    ingress=true;
    const v=base(), minted=await create(v);
    assert.equal(minted.status,200);
    assert.equal(minted.body.exchangePath,"/core/api/r3-admin/session/exchange");
    const accepted=await exchange(v,minted.body.ticket);
    assert.equal(accepted.status,200);
    const [setCookie]=accepted.headers["set-cookie"];
    assert.match(setCookie,/^__Host-r3-admin=.*; Path=\/; Secure; HttpOnly; SameSite=Strict;/);
    assert.doesNotMatch(accepted.body.landingPath,new RegExp(minted.body.ticket));
    const cookie=setCookie.split(";")[0];
    assert.equal((await invoke("session",{cookie})).body.pairedOwner,true);
    assert.equal((await exchange(v,minted.body.ticket)).status,410);
    assert.equal((await invoke("logout",{body:{},cookie})).body.code,"R3_ADMIN_CSRF_DENIED");
    setScopes(scopes);
    assert.equal((await invoke("session",{cookie})).status,403);
    setScopes(approved);
    const renewed=randomBytes(32).toString("base64url");
    store.db.prepare("UPDATE mobile_sessions SET hash=? WHERE id=?").run(
        createHash("sha256").update(renewed).digest("hex"),owner.id);
    assert.equal((await invoke("session",{cookie})).status,403);
    assert.equal((await create(base())).status,403);
    assert.equal((await invoke("handoff",{body:base(),bearer:renewed})).status,200);
    store.db.prepare("DELETE FROM mobile_sessions WHERE id=?").run(owner.id);
    assert.equal((await invoke("session",{cookie})).status,403);
    assert.equal((await create(base())).status,403);
});
