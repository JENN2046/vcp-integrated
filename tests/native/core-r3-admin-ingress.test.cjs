"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {writeFileSync,readFileSync,mkdtempSync,rmSync,mkdirSync}=require("node:fs");
const {tmpdir}=require("node:os");
const path=require("node:path");
const {execFileSync}=require("node:child_process");
const http=require("node:http"),https=require("node:https");
const {randomBytes}=require("node:crypto");
const express=require("express");
const {CoreStore}=require("../../apps/server/core/store");
const {RemoteAccess}=require("../../apps/server/core/remoteAccess");
const {attachCoreOwnerAdmin}=require("../../apps/server/modules/modelConnections/pairedAdmin.cjs");
const {AUDIENCE}=require("../../apps/server/modules/modelConnections/adminHandoff.cjs");
const {createSigner,createVerifier,routeProxy,HEADER,fromParent}=require("../../apps/server/modules/modelConnections/adminIngress.cjs");
const {createAdminAssets}=require("../../apps/server/modules/modelConnections/adminAssets.cjs");

const listen=async (t,server)=>{
    await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    return server.address().port;
};
test("R3 packaged proxy mechanism serves the actual Core-routed Admin assets only to a live native Owner",async t=>{
    const root=mkdtempSync(path.join(tmpdir(),"r3-admin-proxy-"));
    const key=path.join(root,"fixture.key"),cert=path.join(root,"fixture.crt");
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-keyout",key,"-out",cert,
        "-sha256","-days","1","-nodes","-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1"],{stdio:"ignore"});
    const certificate=readFileSync(cert),app=express();
    app.set("trust proxy","loopback");
    writeFileSync(path.join(root,"index.html"),"<h1>R3 Admin fixture</h1>");
    mkdirSync(path.join(root,"assets","js"),{recursive:true});
    mkdirSync(path.join(root,"assets","css"));
    writeFileSync(path.join(root,"assets","js","index-abc.js"),"/* active Admin route fixture */");
    writeFileSync(path.join(root,"assets","css","index-abc.css"),"/* active Admin CSS fixture */");
    const port=await listen(t,http.createServer(app));
    let legacyCount=0;
    const legacy=await listen(t,http.createServer((req,res)=>{
        ++legacyCount;
        assert.equal(req.headers[HEADER],undefined);
        assert.equal(req.headers.cookie,undefined);
        res.writeHead(302,{Location:"/AdminPanel/login.html"}).end();
    }));
    const incoming=https.createServer({key:readFileSync(key),cert:certificate});
    const endpoint="https://127.0.0.1:"+await listen(t,incoming);
    const seed=randomBytes(32),paired={sign:createSigner({origin:endpoint,secret:seed})};
    t.after(()=>seed.fill(0));
    const processPipe=new (require("node:events").EventEmitter)();
    processPipe.connected=true;
    const verify=fromParent(processPipe,endpoint);
    processPipe.emit("message",{kind:"r3-admin:bootstrap",origin:endpoint,seed:seed.toString("base64url")});
    const workspace="test-r3";
    const store=new CoreStore(path.join(root,"core.sqlite"),workspace);
    t.after(()=>store.db.close());
    t.after(()=>rmSync(root,{recursive:true,force:true}));
    const core={workspace,store,runner:{draining:false},checkStorage(){},router(){return express.Router();}};
    const remote=new RemoteAccess(core,{origin:endpoint,hours:1});
    const prefix="shared:"+workspace+":";
    const redeem=()=>{
        const {pairingCode}=remote.sessions.createCode(["desktop",prefix+"read",prefix+"config"]);
        return remote.sessions.redeem({code:pairingCode},null,"desktop");
    };
    const owner=redeem(),ordinary=redeem();
    const scopes=JSON.parse(store.db.prepare("SELECT scopes FROM mobile_sessions WHERE id=?").get(owner.id).scopes);
    const setScopes=items=>store.db.prepare("UPDATE mobile_sessions SET scopes=? WHERE id=?").run(JSON.stringify(items),owner.id);
    const approved=[...scopes,"core-owner:"+workspace+":1"];
    setScopes(approved);
    remote.pairedAdmin=attachCoreOwnerAdmin(remote,{listener:verify});
    app.use("/core/api",remote.router("desktop"));
    app.use(createAdminAssets({authority:remote.pairedAdmin.authority,assetRoot:root}));
    writeFileSync(path.join(root,"sample.txt"),"sample role");
    app.use("/admin_api",(req,res,next)=>paired.ownerRead||paired.ownerPanel?remote.pairedAdmin.nativeAuthority(req,res,next):res.sendStatus(401),
        require("../../apps/server/routes/admin/agents.js")({agentDirPath:root}));
    let toggles=0;
    app.post("/admin_api/plugins/Test/toggle",(_req,res)=>res.json({toggles:++toggles}));
    app.delete("/admin_api/tool-list-editor/config/demo",(_req,res)=>res.sendStatus(204));
    app.use((_req,res)=>res.sendStatus(401));
    let lastProof;
    incoming.on("request",(req,res)=>{
        const url=new URL(req.url,endpoint);
        const headers={...req.headers,"x-forwarded-proto":"https"};
        const destination=routeProxy(req,url,headers,paired);
        if(destination==="deny")return res.writeHead(403).end();
        lastProof=headers[HEADER];
        const back=http.request({hostname:"127.0.0.1",port:destination==="legacy"?legacy:port,path:req.url,
            method:req.method,headers},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});
        back.on("error",()=>res.destroy());req.pipe(back);
    });

    function call(route,{body,bearer,cookie,origin=endpoint,direct=false,headers={},method}={}){
        return new Promise((resolve,reject)=>{
            const transport=direct?http:https;
            const target=direct?"http://127.0.0.1:"+port:endpoint;
            const req=transport.request(target+route,{method:method??(body?"POST":"GET"),ca:certificate,agent:false,
                headers:{host:new URL(endpoint).host,origin,"x-vcp-core-storage-id":store.storageId,
                    ...(body&&{"content-type":"application/json"}),
                    ...(bearer&&{authorization:"Bearer "+bearer}),...(cookie&&{cookie}),...headers}},res=>{
                let raw="";res.on("data",d=>raw+=d);res.on("end",()=>{
                    const json=res.headers["content-type"]?.includes("application/json")?JSON.parse(raw):null;
                    resolve({status:res.statusCode,headers:res.headers,body:json,raw});
                });
            });
            req.on("error",reject);req.end(body?JSON.stringify(body):undefined);
        });
    }
    assert.equal((await call("/AdminPanel/",{headers:{[HEADER]:"not-a-public-header"}})).status,302);
    assert.equal(legacyCount,1);
    assert.equal((await call("/admin_api/check-auth")).status,401);
    const issue="/core/api/r3-admin/handoff",exchange="/core/api/r3-admin/session/exchange";
    const body={audience:AUDIENCE,clientProof:randomBytes(32).toString("base64url")};
    assert.equal((await call(issue,{body,bearer:ordinary.token})).status,403);
    const known=await call(issue,{body,bearer:owner.token});
    assert.equal(known.status,200);
    assert.equal((await call(issue,{body,bearer:owner.token,direct:true,
        headers:{"x-forwarded-proto":"https",[HEADER]:lastProof}})).body.code,"R3_ADMIN_TRANSPORT_UNBOUND");
    const opened=await call(exchange,{body:{...body,ticket:known.body.ticket}});
    assert.equal(opened.status,200);
    assert.equal(opened.body.landingPath,"/AdminPanel/base-config");
    const cookie=opened.headers["set-cookie"][0].split(";")[0];
    assert.match((await call("/AdminPanel/",{cookie})).raw,/R3 Admin fixture/);
    assert.match((await call("/AdminPanel/assets/js/index-abc.js",{cookie})).raw,/active Admin route/);
    assert.match((await call("/AdminPanel/assets/css/index-abc.css",{cookie})).raw,/active Admin CSS/);
    assert.equal((await call("/AdminPanel/assets/other/index-abc.js",{cookie})).status,403);
    assert.equal((await call("/admin_api/check-auth",{cookie})).body.authenticated,true);
    assert.equal((await call("/admin_api/config/main",{cookie})).status,403);
    paired.ownerRead=true;
    const toggle="/admin_api/plugins/Test/toggle";
    const write={cookie,body:{enable:false},headers:{"x-r3-admin-csrf":opened.body.csrf}};
    assert.equal((await call(toggle,write)).status,403);
    paired.ownerPanel=true;
    delete paired.ownerRead;
    for(const patch of [{headers:{}},{headers:{"x-r3-admin-csrf":"A".repeat(43)}},
        {origin:"https://other.invalid"},{direct:true}])
        assert.equal((await call(toggle,{...write,...patch})).status,403);
    for(const path of [toggle+"?ticket=x","/admin_api/config/main","/admin_api/server/restart","/admin_api/agents/sample.txt"])
        assert.equal((await call(path,write)).status,403);
    assert.equal((await call(toggle,write)).body.toggles,1);
    assert.equal((await call("/admin_api/tool-list-editor/config/demo",{cookie,method:"DELETE",headers:write.headers})).status,204);
    const role="/admin_api/agents/sample.txt?page=1";
    assert.equal((await call(role,{cookie})).body.content,"sample role");
    assert.equal((await call(role,{cookie,direct:true})).status,403);
    assert.equal((await call(role,{cookie,body:{content:"changed"}})).status,403);
    assert.equal((await call(role+"&ticket=invalid",{cookie})).status,403);
    assert.equal((await call(role,{cookie})).body.content,"sample role");
    assert.equal((await call("/AdminPanel/",{cookie,origin:"https://other.invalid"})).status,403);
    assert.equal((await call("/AdminPanel/?unexpected=1",{cookie})).status,403);
    assert.equal((await call("/AdminPanel/",{cookie:cookie+"; "+cookie})).status,401);
    store.db.prepare("DELETE FROM mobile_sessions WHERE id=?").run(owner.id);
    assert.equal((await call("/AdminPanel/",{cookie})).status,403);
    assert.equal((await call(role,{cookie})).status,403);
    assert.equal((await call(toggle,write)).status,403);
    assert.equal(toggles,1);
    assert.equal((await call("/admin_api/check-auth",{cookie})).status,403);
    assert.equal(legacyCount,1);
});

test("ingress key cannot be reassigned by a second launcher message or accepted on another path",()=>{
    const endpoint="https://127.0.0.1:32171",seed=randomBytes(32),backup=randomBytes(32);
    const source=new (require("node:events").EventEmitter)();
    source.connected=true;
    const verifier=fromParent(source,endpoint);
    source.emit("message",{kind:"r3-admin:bootstrap",origin:endpoint,seed:seed.toString("base64url")});
    source.emit("message",{kind:"r3-admin:bootstrap",origin:endpoint,seed:backup.toString("base64url")});
    const raw={url:"/core/api/r3-admin/session",method:"GET",headers:{host:new URL(endpoint).host},
        socket:{encrypted:true,remoteAddress:"127.0.0.1"}};
    const good=createSigner({origin:endpoint,secret:seed})(raw);
    const newKey=createSigner({origin:endpoint,secret:backup})(raw);
    const v=(tag,overrides={})=>verifier({...raw,...overrides,headers:{...raw.headers,[HEADER]:tag}});
    assert.equal(v(newKey),null);
    assert.equal(v(good,{url:"/core/api/r3-admin/logout"}),null);
    assert.deepEqual(v(good),{trustedTls:true,hostOrigin:endpoint});
    assert.equal(v(good),null);
    assert.equal(createVerifier({origin:endpoint,secret:seed})({...raw,socket:{remoteAddress:"192.0.2.25"},
        headers:{...raw.headers,[HEADER]:good}}),null);
});

test("Owner plugin management covers the native panel without granting general admin writes",()=>{
    const {nativeManagement}=require("../../apps/server/modules/modelConnections/adminIngress.cjs");
    const headers={cookie:"__Host-r3-admin=fixture"};
    const check=(path,method="POST",h=headers)=>nativeManagement("/admin_api/"+path,method,h);
    for(const path of [
        "plugins/Demo/toggle","plugins/Demo/config","plugins/Demo/description",
        "plugins/Demo/commands/%E8%AF%BB%E5%8F%96/metadata","plugins/Demo/commands/Test/description",
        "plugin-store/sources","plugin-store/install","plugin-store/uninstall","plugin-store/upload",
        "preprocessors/order","dynamic-tools/config","dynamic-tools/rebuild","dynamic-tools/override",
        "tool-list-editor/config/sample","tool-list-editor/export/sample","toolbox/map",
        "toolbox/new-file","toolbox/file/example%2Ftest.txt","tool-approval-config",
        "jev-tool-review-config","tool-call-records/config","jev/registry/policy",
        "jev/registry/rebuild","jev/registry/plan-preview"
    ])assert.equal(check(path),true,path);
    for(const path of ["plugin-store/sources/demo","tool-list-editor/config/sample","toolbox/file/test.txt"])
        assert.equal(check(path,"DELETE"),true,path);
    for(const path of ["server/restart","config/main","verify-login","agents/demo","tool-call-records/clear-all",
        "plugins/Demo/toggle?key=x","plugins/../toggle","plugins/Demo/commands/Test/other"])
        assert.equal(check(path),false,path);
    assert.equal(check("plugins/Demo/toggle","DELETE"),false);
    assert.equal(check("plugins/Demo/toggle","POST",{}),false);
    assert.equal(check("plugins/Demo/toggle","POST",{...headers,authorization:"Basic fixture"}),false);
});
