"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const EventEmitter=require("node:events");
const {mkdtemp,rm}=require("node:fs/promises");
const os=require("node:os"),path=require("node:path");
const {beginPairedAdmin,COOKIE}=require("../modules/services/pairedAdminHandoff.cjs");
const {prepareAdminWindow}=require("../modules/services/pairedAdminWindow.cjs");
const {openLocalCore}=require("../modules/services/localCoreRuntime");
const workspace="test-r3";
const storageId="11111111-1111-1111-1111-111111111111";
const deviceId="22222222-2222-2222-2222-222222222222";
const leaf=Array(32).fill("87").join(":");
const identity={origin:"https://127.0.0.1:39391",workspace,storageId,deviceId};
const pair="A".repeat(43), ticket="X".repeat(43), cookie="Y".repeat(43), csrf="Z".repeat(43);
const mint=()=>Response.json({ticket,exchangePath:"/core/api/r3-admin/session/exchange",expiresAt:Date.now()+25000});
const finish=()=>Response.json({csrf,landingPath:"/AdminPanel/base-config",expiresAt:Date.now()+500000},
    {headers:{"set-cookie":COOKIE+"="+cookie+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=500"}});
const openedOptions=()=>({identity,assertCurrent(){},certificate:async()=>leaf,request:async(route)=>route.endsWith("/handoff")?mint():finish()});

test("the selected desktop Core runtime uses its verified pairing for issue only and never redirects",async t=>{
    const root=await mkdtemp(path.join(os.tmpdir(),"r3-admin-menu-"));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const proof=require("../modules/services/pairedAdminHandoff.cjs");
    const verified=[];
    t.mock.method(proof,"verifyLeaf",async origin=>{verified.push(origin);return leaf;});
    const requests=[];
    let allowed=true;
    t.mock.method(globalThis,"fetch",async(url,req)=>{
        const target=new URL(url);
        assert.equal(target.origin,identity.origin);
        assert.equal(target.search,"");
        assert.equal(req.redirect,"error");
        const body=req.body&&JSON.parse(req.body);
        requests.push({route:target.pathname,body,origin:req.headers?.Origin,
            hasPair:req.headers?.Authorization==="Bearer "+pair,hasAuth:Object.hasOwn(req.headers,"Authorization"),
            storage:req.headers?.["X-VCP-Core-Storage-Id"]});
        if(target.pathname==="/core/api/session")return Response.json({workspace,deviceId,wsTicketVersion:1,permissions:["read","config"]});
        if(target.pathname==="/core/api/"+workspace+"/identity")return Response.json({workspace,storageId});
        if(target.pathname.endsWith("/desktop-directory"))return Response.json({agents:[],topics:[]});
        if(target.pathname.endsWith("/handoff"))return allowed?mint():Response.json({code:"R3_ADMIN_PAIRED_OWNER_REQUIRED"},{status:403});
        if(target.pathname.endsWith("/session/exchange"))return finish();
        assert.fail("Unexpected transport path");
    });
    const runtime=await openLocalCore({
        queue:{configureSync(){},async inspect(){return {history:[]};}},appDataRoot:root,
        readSettings:async()=>({}),readAgent:async()=>null,writeOwner:()=>assert.fail("Directory write"),
        remoteOrigin:identity.origin,remoteToken:pair,workspace,pairedAdminEnabled:true
    });
    t.after(()=>runtime.close());
    const result=await runtime.beginPairedAdmin();
    assert.deepEqual(result.identity,identity);
    assert.deepEqual(verified,[identity.origin]);
    assert.equal(result.landingUrl,identity.origin+"/AdminPanel/base-config");
    const [issue,exchange]=requests.slice(-2);
    assert.deepEqual([issue.route,exchange.route],["/core/api/r3-admin/handoff","/core/api/r3-admin/session/exchange"]);
    assert.equal(issue.hasPair,true);
    assert.equal(exchange.hasAuth,false);
    assert.equal(issue.origin,identity.origin);
    assert.equal(exchange.storage,storageId);
    assert.equal(exchange.body.clientProof,issue.body.clientProof);
    assert.equal(exchange.body.ticket,ticket);
    allowed=false;
    await assert.rejects(runtime.beginPairedAdmin(),{code:"R3_ADMIN_OWNER_REQUIRED"});
    assert.equal(requests.at(-1).route,"/core/api/r3-admin/handoff");
    assert.equal(await runtime.beginPairedAdmin(async()=>false),null);
    const opened=await runtime.beginPairedAdmin(async(target,current)=>{current();assert.deepEqual(target,identity);allowed=true;return true;});
    assert.equal(opened.identity.deviceId,identity.deviceId);
});

test("handoff fails closed for unpaired or changed Core, bad proof and backend landing mismatch",async()=>{
    const a=openedOptions();
    await assert.rejects(beginPairedAdmin({...a,identity:{...identity,deviceId:null}}),{code:"R3_ADMIN_PAIR_REQUIRED"});
    await assert.rejects(beginPairedAdmin({...a,identity:{...identity,origin:"https://legacy.invalid"}}),{code:"R3_ADMIN_PAIR_REQUIRED"});
    await assert.rejects(beginPairedAdmin({...a,certificate:async()=>null}),{code:"R3_ADMIN_TLS_UNVERIFIED"});
    let counter=0;
    await assert.rejects(beginPairedAdmin({...a,assertCurrent:()=>{
        if(++counter>2)throw Object.assign(Error("private diagnostic"),{code:"R3_ADMIN_CONNECTION_CHANGED"});
    }}),{code:"R3_ADMIN_CONNECTION_CHANGED",message:"R3_ADMIN_CONNECTION_CHANGED"});
    await assert.rejects(beginPairedAdmin({...a,request:async()=>Response.json({
        exchangePath:"/core/api/r3-admin/session/exchange?ticket="+ticket,ticket,expiresAt:Date.now()+1000
    })}),{code:"R3_ADMIN_INVALID_SESSION",message:"R3_ADMIN_INVALID_SESSION"});
    await assert.rejects(beginPairedAdmin({...a,request:async route=>route.endsWith("/handoff")?mint():
        Response.json({landingPath:"https://other.invalid/"+ticket,csrf,expiresAt:Date.now()+1000},
            {headers:{"set-cookie":COOKIE+"="+cookie+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=500"}})
    }),{code:"R3_ADMIN_INVALID_SESSION",message:"R3_ADMIN_INVALID_SESSION"});
});

test("the production window helper uses an ephemeral isolated partition and keeps bearer and launch proof out of navigation",async()=>{
    const access=await beginPairedAdmin(openedOptions()), seen={};
    const partition=Object.assign(new EventEmitter(),{
        setCertificateVerifyProc(fn){seen.verify=fn;},setPermissionCheckHandler(fn){seen.check=fn;},setPermissionRequestHandler(){},
        cookies:{async set(data){seen.cookie=data;}},clearStorageData(){return Promise.resolve();},
        webRequest:{onBeforeRequest(fn){seen.route=fn;},onBeforeSendHeaders(fn){seen.headers=fn;}}
    });
    class Window extends EventEmitter {
        constructor(options){super();seen.options=options;this.webContents=Object.assign(new EventEmitter(),{
            id:1,getURL(){return seen.url;},setWindowOpenHandler(fn){seen.popup=fn;}
        });}
        setMenu(){}
        async loadURL(url){seen.url=url;}
    }
    const electron={BrowserWindow:Window,session:{fromPartition(reference){seen.partition=reference;return partition;}}};
    let opens=0;
    const loaded=prepareAdminWindow(electron,access,{openPluginManager(){opens++;}});
    await loaded.ready;
    assert.equal(seen.options.webPreferences.sandbox,true);
    assert.equal(seen.options.webPreferences.preload,undefined);
    assert.equal(seen.options.webPreferences.nodeIntegration,false);
    assert.match(seen.partition,/^r3-admin-/);
    assert.equal(seen.options.webPreferences.session,partition);
    assert.deepEqual(seen.cookie,{url:identity.origin,name:COOKIE,value:cookie,path:"/",secure:true,httpOnly:true,
        sameSite:"strict",expirationDate:access.expiresAt/1000});
    assert.equal(seen.url,identity.origin+"/AdminPanel/dashboard");
    for(const secret of [pair,ticket,cookie,csrf])assert.equal(seen.url.includes(secret),false);
    assert.deepEqual(seen.popup(),{action:"deny"});
    const link=identity.origin+"/AdminPanel/#local-plugins";
    for(const url of [link+"-other","https://else.invalid/AdminPanel/#local-plugins"]) {
        assert.deepEqual(seen.popup({url}),{action:"deny"});
    }
    assert.deepEqual(seen.popup({url:link,postBody:{}}),{action:"deny"});
    assert.equal(opens,0);
    assert.deepEqual(seen.popup({url:link}),{action:"deny"});
    assert.equal(opens,1);
    assert.equal(seen.check(),false);
    seen.verify({hostname:"not-the-core",certificate:{data:"synthetic"}},r=>assert.equal(r,-2));
    seen.route({method:"GET",webContentsId:1,url:identity.origin+"/AdminPanel/assets/js/index-abc.js"},x=>assert.equal(x.cancel,false));
    seen.route({method:"GET",webContentsId:1,url:identity.origin+"/AdminPanel/assets/css/index-abc.css"},x=>assert.equal(x.cancel,false));
    seen.route({method:"GET",webContentsId:1,url:identity.origin+"/AdminPanel/plugin/Example/config?tab=actions"},x=>assert.equal(x.cancel,false));
    seen.route({method:"GET",webContentsId:1,url:identity.origin+"/AdminPanel/assets/other/index-abc.js"},x=>assert.equal(x.cancel,false));
    seen.route({method:"GET",webContentsId:1,url:identity.origin+"/AdminPanelOther/assets/index.js"},x=>assert.equal(x.cancel,true));
    seen.route({method:"GET",webContentsId:1,url:"https://different.invalid/AdminPanel/"},x=>assert.equal(x.cancel,true));
    seen.route({method:"GET",webContentsId:2,url:identity.origin+"/AdminPanel/"},x=>assert.equal(x.cancel,true));
    seen.headers({method:"POST",webContentsId:1,url:identity.origin+"/admin_api/model-connections/default",
        requestHeaders:{Authorization:"Bearer fixture",Origin:identity.origin}},x=>{
        assert.equal(x.requestHeaders.Authorization,undefined);
        assert.equal(x.requestHeaders["X-R3-Admin-CSRF"],csrf);
    });
    function downloadAllowed(url,source=loaded.window.webContents){
        let allowed=true;
        partition.emit("will-download",{preventDefault(){allowed=false;}},{getURL:()=>url},source);
        return allowed;
    }
    assert.equal(downloadAllowed("blob:"+identity.origin+"/test"),true);
    assert.equal(downloadAllowed(identity.origin+"/admin_api/export"),true);
    assert.equal(downloadAllowed("blob:https://other.invalid/test"),false);
    assert.equal(downloadAllowed(identity.origin+"/admin_api/export",{}),false);
    // A verified Owner session is sufficient even without Windows launcher flags.
    for(const [method,path] of [["PUT","onering-config"],["PATCH","schedules/42"],["DELETE","knowledge/note/fixture"],["POST","agents/fixture.txt?scope=example"]]){
        const req={method,url:identity.origin+"/admin_api/"+path,webContentsId:1};
        seen.route(req,x=>assert.equal(x.cancel,false));
        seen.headers({...req,requestHeaders:{origin:identity.origin}},x=>assert.equal(x.requestHeaders["X-R3-Admin-CSRF"],csrf));
        seen.headers({...req,requestHeaders:{Origin:"https://other.invalid"}},x=>assert.equal(x.cancel,true));
    }
    seen.route({method:"POST",webContentsId:1,url:identity.origin+"/admin_api/verify-login"},x=>assert.equal(x.cancel,true));
    const socket=identity.origin.replace("https:","wss:");
    seen.route({method:"GET",webContentsId:1,url:socket+"/VCPlog/browser-notifications?ticket=test"},x=>assert.equal(x.cancel,false));
    seen.route({method:"GET",webContentsId:1,url:socket+"/core/ws/distributed"},x=>assert.equal(x.cancel,true));
    seen.headers({method:"POST",webContentsId:1,url:"https://different.invalid/admin_api/model-connections/default",
        requestHeaders:{}},x=>assert.equal(x.cancel,true));
});

test("certificate observation uses authenticated localhost TLS, including explicit app-trusted CA only",async t=>{
    const tls=require("node:tls"),fs=require("node:fs");
    const {execFileSync}=require("node:child_process");
    const {X509Certificate}=require("node:crypto");
    const root=await mkdtemp(path.join(os.tmpdir(),"r3-desktop-tls-"));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const key=path.join(root,"fixture.key"),cert=path.join(root,"fixture.crt");
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-keyout",key,"-out",cert,
        "-sha256","-days","1","-nodes","-subj","/CN=127.0.0.1","-addext","subjectAltName=IP:127.0.0.1"],{stdio:"ignore"});
    const pem=fs.readFileSync(cert);
    const server=tls.createServer({key:fs.readFileSync(key),cert:pem},socket=>socket.on("error",()=>{}));
    await new Promise((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    const origin="https://127.0.0.1:"+server.address().port;
    const {verifyLeaf}=require("../modules/services/pairedAdminHandoff.cjs");
    await assert.rejects(verifyLeaf(origin),{code:"R3_ADMIN_TLS_UNVERIFIED"});
    assert.equal(await verifyLeaf(origin,pem),new X509Certificate(pem).fingerprint256);
});
