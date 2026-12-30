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

test("admin menu never falls back to another Core or a password window after Owner denial",async()=>{
    const {actualNamedFunction}=require("./helpers/ipc-source-fixture.cjs");
    const file=path.resolve(__dirname,"../modules/ipc/desktopHandlers.js");
    const opened=[];
    let origin="https://daily.example.test", enabled=false, owner=false;
    const ctx={
        process:{env:{}},resolveAppActionToAppId:()=>null,
        getPairedAdminRuntime:()=>({getNativeWsAccess:()=>({origin}),hasPairedAdmin:()=>enabled}),
        openPublicAdminPanel:async()=>opened.push("account"),
        openNativeAdminPanel:async()=>{
            if(!owner)throw Object.assign(Error(),{code:"R3_ADMIN_OWNER_REQUIRED"});
            opened.push("paired");
        },
        adminLaunchFailure:actualNamedFunction(file,"adminLaunchFailure",{}),dialog:{showErrorBox(){}}
    };
    const launch=actualNamedFunction(file,"launchVchatApp",ctx);
    const menu=()=>launch("open-native-admin-panel");
    assert.equal((await menu()).code,"R3_ADMIN_UNAVAILABLE");
    enabled=true;
    assert.equal((await menu()).code,"R3_ADMIN_OWNER_REQUIRED");
    assert.deepEqual(opened,[]);
    owner=true;
    assert.equal((await menu()).success,true);
    origin="https://vcp.skmt617.top";
    owner=false;
    assert.equal((await menu()).code,"R3_ADMIN_OWNER_REQUIRED");
    enabled=false;
    assert.equal((await menu()).success,true);
    assert.deepEqual(opened,["paired","account"]);
});

test("daily admin uses only the paired Core capability and probes without a bearer",async t=>{
    const root=await mkdtemp(path.join(os.tmpdir(),"daily-admin-"));
    t.after(()=>rm(root,{recursive:true,force:true}));
    const origin="https://daily.example.test";
    const session={workspace,deviceId,permissions:["read","config"],wsTicketVersion:1};
    const observed=[];
    t.mock.method(require("../modules/services/pairedAdminHandoff.cjs"),"verifyLeaf",async target=>{
        assert.equal(target,origin);
        return leaf;
    });
    let valid=true;
    t.mock.method(globalThis,"fetch",async(url,options)=>{
        const u=new URL(url);
        assert.equal(u.origin,origin);
        assert.equal(options.redirect,"error");
        if(u.pathname==="/core/api/session")return Response.json(session);
        if(u.pathname.endsWith("/identity"))return Response.json({workspace,storageId});
        if(u.pathname.endsWith("/desktop-directory"))return Response.json({agents:[],topics:[]});
        observed.push(u.pathname);
        assert.equal(options.headers["X-VCP-Core-Storage-Id"],storageId);
        assert.equal(options.headers.Origin,origin);
        if(u.pathname.endsWith("/handoff")){
            assert.equal(options.headers.Authorization,"Bearer "+pair);
            return mint();
        }
        assert.equal(options.headers.Authorization,undefined);
        if(u.pathname.endsWith("/session/exchange"))return finish();
        assert.equal(u.pathname,"/core/api/r3-admin/session");
        assert.equal(options.headers.Cookie,COOKIE+"="+cookie);
        return valid?Response.json({pairedOwner:true,workspace,audience:"r3-admin-panel",expiresAt:Date.now()+50000}):
            Response.json({code:"R3_ADMIN_SESSION_EXPIRED"},{status:401});
    });
    const runtime=await openLocalCore({
        queue:{configureSync(){},async inspect(){return {history:[]};}},appDataRoot:root,
        readSettings:async()=>({}),readAgent:async()=>null,workspace,remoteOrigin:origin,remoteToken:pair
    });
    t.after(()=>runtime.close());
    assert.equal(runtime.hasPairedAdmin(),false);
    await assert.rejects(runtime.beginPairedAdmin(),{code:"R3_ADMIN_PAIR_REQUIRED"});
    session.pairedAdmin={enabled:true,owner:false};
    await runtime.getSessionStatus();
    assert.equal(runtime.hasPairedAdmin(),true);
    await assert.rejects(runtime.beginPairedAdmin(()=>assert.fail("Owner registration")),{code:"R3_ADMIN_OWNER_REQUIRED"});
    assert.deepEqual(observed,[]);
    session.pairedAdmin.owner=true;
    await runtime.getSessionStatus();
    const access=await runtime.beginPairedAdmin();
    assert.equal(access.origin,origin);
    assert.equal(await access.sessionValid(),true);
    valid=false;
    assert.equal(await access.sessionValid(),false);
    session.pairedAdmin.owner=false;
    await runtime.getSessionStatus();
    assert.throws(()=>access.assertCurrent(),{code:"R3_ADMIN_OWNER_REQUIRED"});
});

test("admin window coalesces renewal, survives a lost session and never replays a write",async t=>{
    const hooks={}, cookies=[];
    const partition=Object.assign(new EventEmitter(),{
        setCertificateVerifyProc(){},setPermissionCheckHandler(){},setPermissionRequestHandler(){},
        cookies:{async set(entry){cookies.push(entry.value);}},async clearStorageData(){},
        webRequest:{onBeforeRequest(){},onBeforeSendHeaders(fn){hooks.send=fn;},onCompleted(filter,fn){hooks.complete=fn;}}
    });
    class Window extends EventEmitter{
        constructor(){super();this.webContents=Object.assign(new EventEmitter(),{id:1,setWindowOpenHandler(){}});}
        setMenu(){}
        async loadURL(){this.loads=(this.loads||0)+1;}
        destroy(){this.closed=true;this.emit("closed");}
        isVisible(){return true;}
        isMinimized(){return false;}
    }
    let now=Date.now(), valid=true, owner=true, issued=0;
    t.mock.method(Date,"now",()=>now);
    const start=()=>{
        if(!owner)throw Object.assign(Error(),{code:"R3_ADMIN_OWNER_REQUIRED"});
        valid=true;
        ++issued;
        return {identity,origin:identity.origin,leaf,expiresAt:now+600000,cookie:"cookie"+issued,csrf:"csrf"+issued,
            assertCurrent(){},async sessionValid(){return valid;}};
    };
    const electron={BrowserWindow:Window,session:{fromPartition:()=>partition}};
    const {window,ready}=prepareAdminWindow(electron,start(),{renew:start});
    t.after(()=>{if(!window.closed)window.destroy();});
    await ready;
    const write={method:"PUT",webContentsId:1,url:identity.origin+"/admin_api/test",
        requestHeaders:{Cookie:"stale",Authorization:"unused",Origin:identity.origin}};
    let sent=0;
    const send=()=>new Promise(resolve=>hooks.send(write,r=>{sent++;resolve(r);}));
    now+=550000;
    for(const {requestHeaders} of await Promise.all([send(),send()])){
        assert.equal(requestHeaders.Cookie,COOKIE+"=cookie2");
        assert.equal(requestHeaders["X-R3-Admin-CSRF"],"csrf2");
        assert.equal(requestHeaders.Authorization,undefined);
    }
    assert.equal(issued,2);
    valid=false;
    hooks.complete({...write,statusCode:403});
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(cookies,["cookie1","cookie2","cookie3"]);
    assert.equal(sent,2);
    assert.equal(window.loads,1);
    owner=valid=false;
    assert.deepEqual(await send(),{cancel:true});
    assert.equal(window.closed,true);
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
    let connections=0;
    server.on('connection',()=>connections++);
    await assert.rejects(verifyLeaf(origin),{code:"R3_ADMIN_TLS_UNVERIFIED"});
    assert.equal(connections,1,'untrusted certificates never retry');
    server.prependOnceListener('connection',socket=>socket.destroy());
    assert.equal(await verifyLeaf(origin,pem),new X509Certificate(pem).fingerprint256);
    assert.equal(connections,3,'first socket closed, second handshake authenticated');
    const resets=require('node:net').createServer(socket=>{ connections++; socket.destroy(); });
    await new Promise(resolve=>resets.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>resets.close(resolve)));
    await assert.rejects(verifyLeaf('https://127.0.0.1:'+resets.address().port,pem),{code:'R3_ADMIN_TLS_CONNECTION_FAILED'});
    assert.equal(connections,5);
});

test("Owner handoff uses server time across desktop clock skew, retaining strict lifetime bounds",async()=>{
    const local=1800000000000;
    for (const offset of [7, 1800010, -1800010]) {
        const server=local+offset;
        const options=(ttl=30000)=>({identity,assertCurrent(){},certificate:async()=>leaf,clock:()=>local,
            request:async(route,body,paired)=>{
                const headers={date:new Date(server).toUTCString()};
                if(paired)return Response.json({ticket,exchangePath:"/core/api/r3-admin/session/exchange",expiresAt:server+ttl},{headers});
                return Response.json({csrf,landingPath:"/AdminPanel/base-config",expiresAt:server+600000},
                    {headers:{...headers,"set-cookie":COOKIE+"="+cookie+"; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600"}});
            }});
        const accepted=await beginPairedAdmin(options());
        assert.ok(accepted.expiresAt>local+598000 && accepted.expiresAt<=local+600000);
        for (const ttl of [-1,32000]) await assert.rejects(beginPairedAdmin(options(ttl)),{code:"R3_ADMIN_INVALID_SESSION"});
    }
});

test("close and reopen validates live Owner, shares only the runtime's memory cache, and discards on logout",async()=>{
    const {acquireAdminAccess}=require("../modules/services/pairedAdminWindow.cjs");
    const runtime={},other={},partitions=[];
    let issued=0,probes=0,cleared=0,valid=true;
    const open=()=>({identity,origin:identity.origin,leaf,expiresAt:Date.now()+600000,
        cookie:'c'+(++issued),assertCurrent(){},async sessionValid(){probes++;return valid;}});
    class Window extends EventEmitter{
        constructor(options){super();this.webContents=Object.assign(new EventEmitter(),{id:1,
            session:options.webPreferences.session,setWindowOpenHandler(){}});}
        setMenu(){}
        async loadURL(){}
        close(){this.closed=true;this.emit('closed');}
        isDestroyed(){return !!this.closed;}
    }
    const electron={BrowserWindow:Window,session:{fromPartition(name,options){
        assert.match(name,/^r3-admin-/);
        assert.equal(options.cache,true);
        const part=Object.assign(new EventEmitter(),{setCertificateVerifyProc(){},setPermissionCheckHandler(){},
            setPermissionRequestHandler(){},cookies:{async set(){}},async clearStorageData(){cleared++;},
            webRequest:{onBeforeRequest(){},onBeforeSendHeaders(){},onCompleted(_filter,fn){part.complete=fn;}}});
        partitions.push(part);return part;
    }}};
    const use=async key=>{
        const access=await acquireAdminAccess(key,open);
        const {ready,window}=prepareAdminWindow(electron,access,{cacheKey:key});
        await ready;return window;
    };
    const first=await use(runtime);first.close();
    assert.equal(partitions[0].listenerCount("will-download"),0);
    const second=await use(runtime);
    assert.equal(issued,1);assert.equal(probes,1);assert.equal(cleared,1);
    assert.equal(second.webContents.session,first.webContents.session);
    second.close();valid=false;
    const third=await use(runtime);assert.equal(issued,2);assert.equal(probes,2);
    third.webContents.session.complete({webContentsId:1,url:identity.origin+'/admin_api/logout',statusCode:200});
    valid=true;
    const afterLogout=await use(runtime);
    assert.equal(issued,3);assert.equal(probes,2);
    const independent=await use(other);
    assert.notEqual(afterLogout.webContents.session,independent.webContents.session);
    for(const w of [afterLogout,independent])w.webContents.session.complete({webContentsId:1,url:identity.origin+'/admin_api/logout',statusCode:200});
});

test('a stalled TLS peer times out before any handoff or session exchange', {timeout:16000}, async t=>{
    const {verifyLeaf}=require('../modules/services/pairedAdminHandoff.cjs');
    const peers=[];
    const server=require('node:net').createServer(s=>{peers.push(s);s.resume();});
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{for(const s of peers)s.destroy();server.close();});
    let issued=0;
    const endpoint='https://127.0.0.1:'+server.address().port;
    await assert.rejects(beginPairedAdmin({...openedOptions(),identity:{...identity,origin:endpoint},
        certificate:verifyLeaf, request:()=>{issued++;}}),{code:'R3_ADMIN_TLS_TIMEOUT'});
    assert.equal(issued,0);
    assert.equal(peers.length,2);
});
