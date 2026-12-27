"use strict";

const {randomUUID}=require("node:crypto");
const {COOKIE,pinPartition,sessionHeaders}=require("./pairedAdminHandoff.cjs");
const USERS=/^\/AdminPanel(?:\/|$)/;
function notification(u,origin){
    return u.protocol==="wss:" && "https://"+u.host===origin &&
        u.pathname==="/VCPlog/browser-notifications";
}
function panelWrite(u,method){
    return ["POST","PUT","PATCH","DELETE"].includes(method) &&
        u.pathname.startsWith("/admin_api/") && u.pathname!=="/admin_api/verify-login";
}
function urlAt(raw,origin){
    try {
        const u=new URL(raw);
        return !u.username&&!u.password&&(u.origin===origin||notification(u,origin))?u:null;
    } catch { return null; }
}
// Cache only a closed window's live handoff in the desktop main process.
// No background renewal; reopening must pass the original live Owner check.
const dormant = new WeakMap();
async function acquireAdminAccess(runtime, open) {
    const saved=dormant.get(runtime);
    if(!saved)return open();
    dormant.delete(runtime);
    clearTimeout(saved.timer);
    const {access}=saved;
    if (access.expiresAt>Date.now()+5000 && await access.sessionValid()) {
        access.assertCurrent();
        return access;
    }
    return open();
}

const partitions=new WeakMap();
function prepareAdminWindow(electron,access,{onAllocated,openPluginManager,renew,cacheKey,isCurrent=()=>true}={}){
    const {BrowserWindow,session}=electron;
    access.assertCurrent();
    const scope=JSON.stringify([access.origin,access.identity.storageId,access.identity.workspace,access.identity.deviceId,access.leaf]);
    let entry=cacheKey && partitions.get(cacheKey);
    if(!entry || entry.scope!==scope){
        const partition=session.fromPartition("r3-admin-"+randomUUID(),{cache:!!cacheKey});
        pinPartition(partition,{origin:access.origin,leaf:access.leaf});
        entry={partition,scope};
        if(cacheKey)partitions.set(cacheKey,entry);
    }
    const {partition}=entry;
    const download=(event,item,source)=>{
        // Retain Electron's user-facing save dialog for native exports.
        try {
            access.assertCurrent();
            const u=new URL(item.getURL());
            if(source===window.webContents && access.expiresAt>Date.now() && u.origin===access.origin &&
                (u.protocol==="blob:" || u.pathname.startsWith("/admin_api/")))return;
        }catch{}
        event.preventDefault();
    };
    partition.on("will-download",download);
    const window=new BrowserWindow({title:"后台管理",width:1200,height:820,show:false,
        webPreferences:{session:partition,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,devTools:false}});
    let closed=false, reusable=false, pending, timer, checkedAt=Date.now(), renewAt;
    const dispose=()=>{
        closed=true;
        clearInterval(timer);
        partition.removeListener("will-download",download);
        if(cacheKey) {
            partition.webRequest.onBeforeRequest(null);
            partition.webRequest.onBeforeSendHeaders(null);
            partition.webRequest.onCompleted?.(null);
            if(reusable && isCurrent() && !pending && access.expiresAt>Date.now()+5000) {
                const saved={access};
                saved.timer=setTimeout(()=>{
                    if(dormant.get(cacheKey)===saved)dormant.delete(cacheKey);
                },access.expiresAt-Date.now());
                saved.timer.unref();
                dormant.set(cacheKey,saved);
            }
        }
        // Drain cookie & DOM storage removal before installing another session.
        // Chromium's HTTP cache is separate and contains only immutable assets.
        entry.cleaning=partition.clearStorageData().catch(()=>{
            if(cacheKey && partitions.get(cacheKey)===entry)partitions.delete(cacheKey);
            return false;
        });
    };
    window.once("closed",dispose);
    const changed=()=>Object.assign(Error("R3_ADMIN_CONNECTION_CHANGED"),{code:"R3_ADMIN_CONNECTION_CHANGED"});
    function current(){
        if(closed||!isCurrent())throw changed();
        access.assertCurrent();
    }
    function handleFailure(error){
        // A transient interruption leaves drafts intact; the next use checks
        // the session again. A lost Owner grant must close the privileged UI.
        if(!closed && ["R3_ADMIN_OWNER_REQUIRED","R3_ADMIN_CONNECTION_CHANGED","R3_ADMIN_PAIR_REQUIRED",
            "HOST_DRAINING","PAIR_REQUIRED"].includes(error?.code)) {
            reusable=false;
            window.destroy();
        }
    }
    async function install(next){
        current();
        next.assertCurrent();
        if(next.origin!==access.origin || next.leaf!==access.leaf ||
            ["deviceId","workspace","storageId"].some(k=>next.identity[k]!==access.identity[k]))throw changed();
        await partition.cookies.set({url:next.origin,name:COOKIE,value:next.cookie,
            path:"/",secure:true,httpOnly:true,sameSite:"strict",expirationDate:next.expiresAt/1000});
        current();
        next.assertCurrent();
        access=next;
        checkedAt=Date.now();
        renewAt=next.expiresAt-Math.min(60000,(next.expiresAt-checkedAt)/4);
    }
    // Renew only the menu-opened session, never replay an admin operation.
    // Simultaneous requests wait for one handoff before their first send.
    function ensure(probe=false){
        if(pending)return pending;
        pending=(async()=>{
            current();
            if(!renew)return;
            if(Date.now()<renewAt) {
                if(!probe && Date.now()-checkedAt<30000)return;
                if(await access.sessionValid()){
                    current();
                    checkedAt=Date.now();
                    return;
                }
            }
            current();
            await install(await renew());
        })().catch(error=>{
            checkedAt=0;
            handleFailure(error);
            throw error;
        }).finally(()=>{pending=null;});
        return pending;
    }
    try {
        onAllocated?.(window,ensure);
        window.setMenu(null);
        window.webContents.setWindowOpenHandler(details=>{
            // Only focus the trusted local editor. No configuration or IPC crosses the panel boundary.
            if(openPluginManager && details?.url===access.origin+"/AdminPanel/#local-plugins" &&
                access.expiresAt>Date.now() && !details.postBody) {
                try {
                    access.assertCurrent();
                    const source=urlAt(window.webContents.getURL(),access.origin);
                    if(source && USERS.test(source.pathname)) openPluginManager();
                } catch { /* A stale panel cannot open desktop windows. */ }
            }
            return {action:"deny"};
        });
        const stay=(event,target)=>{
            const u=urlAt(event.url??target,access.origin);
            if(!u||!USERS.test(u.pathname))event.preventDefault();
        };
        window.webContents.on("will-navigate",stay);
        window.webContents.on("will-redirect",stay);
        partition.webRequest.onBeforeRequest((details,callback)=>{
            try { current(); } catch(error) { handleFailure(error); return callback({cancel:true}); }
            const u=(renew||access.expiresAt>Date.now())?urlAt(details.url,access.origin):null;
            if(details.webContentsId!==window.webContents.id||!u)return callback({cancel:true});
            const read=["GET","HEAD"].includes(details.method);
            const view=read && (USERS.test(u.pathname)||notification(u,access.origin)||u.pathname.startsWith("/admin_api/"));
            callback({cancel:!view&&!panelWrite(u,details.method)});
        });
        partition.webRequest.onBeforeSendHeaders((details,callback)=>{
            const u=urlAt(details.url,access.origin);
            if(details.webContentsId!==window.webContents.id||!u)return callback({cancel:true});
            const send=()=>{
                try {
                    current();
                    // Chromium may have prepared the old cookie before the
                    // handoff. Send this session's cookie and CSRF together.
                    const requestHeaders=sessionHeaders(access, details.method, details.requestHeaders);
                    callback({requestHeaders});
                } catch(error) { handleFailure(error); callback({cancel:true}); }
            };
            if(!renew)return send();
            ensure(panelWrite(u,details.method)).then(send,()=>callback({cancel:true}));
        });
        partition.webRequest.onCompleted?.({urls:["<all_urls>"]},details=>{
            if(closed||details.webContentsId!==window.webContents.id)return;
            if(details.url===access.origin+"/admin_api/logout" && [200,401,403].includes(details.statusCode)){
                reusable=false;
                window.close();
            }else if(renew && [401,403].includes(details.statusCode)){
                void ensure(true).catch(()=>{});
            }
        });
        window.once("ready-to-show",()=>window.show());
        const ready=(async()=>{
            if(entry.cleaning && await entry.cleaning===false)throw changed();
            await install(access);
            await window.loadURL(access.origin+'/AdminPanel/dashboard');
            reusable=true;
            if(renew && !closed) {
                const check=()=>void ensure(true).catch(()=>{});
                window.on("focus",check);
                timer=setInterval(()=>{if(window.isVisible()&&!window.isMinimized())check();},30000);
                timer.unref();
            }
        })();
        return {window,ready};
    } catch (e) {
        if(!window.isDestroyed())window.destroy();
        throw e;
    }
}
module.exports={prepareAdminWindow,acquireAdminAccess};
