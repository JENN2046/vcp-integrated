"use strict";

const {randomUUID,X509Certificate}=require("node:crypto");
const {COOKIE}=require("./pairedAdminHandoff.cjs");
const ownerView=origin=>process.platform==='win32' && (process.env.VCPCHAT_R3_OWNER_BINDING==='1' ||
    (process.env.VCPCHAT_R3_ADMIN_ORIGIN===origin && process.env.VCPCHAT_CORE_REMOTE_ORIGIN===origin));
const USERS=/^\/AdminPanel\/(?:index\.html|dashboard|base-config)?$/;
const ASSETS=/^\/AdminPanel\/(?:[A-Za-z0-9_.-]+\.(?:css|js|woff2?|png|ico|svg)|assets\/(?:(?:css|js)\/)?[A-Za-z0-9_.-]+\.(?:css|js|woff2?|png|ico|svg|webp|ttf))$/;
const MODELS=/^\/admin_api\/model-connections(?:\/(?:default|catalog-consent|catalog-refresh|secure-editor))?$/;
// The native panel owns its forms. Core checks each management route and
// revalidates the live Owner; the renderer never receives the CSRF secret.
function panelWrite(u,method,origin){
    return !u.search && ownerView(origin) && (method==="POST"||method==="DELETE") &&
        /^\/admin_api\/(?:plugins|preprocessors|plugin-store|tool-list-editor|toolbox|dynamic-tools|tool-approval-config|jev-tool-review-config|jev\/registry|tool-call-records\/config)(?:\/|$)/.test(u.pathname);
}
function urlAt(raw,origin){
    try {
        const u=new URL(raw);
        return u.origin===origin&&!u.username&&!u.password&&(!u.search || (ownerView(origin) && u.pathname.startsWith("/admin_api/")))?u:null;
    } catch { return null; }
}
function prepareAdminWindow(electron,access,{onAllocated}={}){
    const {BrowserWindow,session}=electron;
    access.assertCurrent();
    const partition=session.fromPartition("r3-admin-"+randomUUID(),{cache:false});
    const host=new URL(access.origin).hostname;
    // Never affect the application's normal session or system trust. This
    // short-lived, single-origin partition is pinned to the verified leaf.
    partition.setCertificateVerifyProc((request,callback)=>{
        let leaf;
        try{leaf=new X509Certificate(request.certificate?.data).fingerprint256;}catch{}
        callback(request.hostname===host&&leaf===access.leaf&&access.expiresAt>Date.now()?0:-2);
    });
    partition.setPermissionCheckHandler(()=>false);
    partition.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
    partition.on("will-download",event=>event.preventDefault());
    const window=new BrowserWindow({title:"后台管理",width:1200,height:820,show:false,
        webPreferences:{session:partition,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,devTools:false}});
    const dispose=()=>partition.clearStorageData({storages:["cookies","localstorage","cachestorage","serviceworkers"]}).catch(()=>{});
    window.once("closed",dispose);
    try {
        onAllocated?.(window);
        window.setMenu(null);
        window.webContents.setWindowOpenHandler(()=>({action:"deny"}));
        const stay=(event,target)=>{
            const u=urlAt(event.url??target,access.origin);
            if(!u||!USERS.test(u.pathname))event.preventDefault();
        };
        window.webContents.on("will-navigate",stay);
        window.webContents.on("will-redirect",stay);
        partition.webRequest.onBeforeRequest((details,callback)=>{
            try { access.assertCurrent(); } catch { return callback({cancel:true}); }
            const u=access.expiresAt>Date.now()?urlAt(details.url,access.origin):null;
            callback({cancel: details.webContentsId!==window.webContents.id || !u ||
                !((["GET","HEAD"].includes(details.method)&&
                (USERS.test(u.pathname)||ASSETS.test(u.pathname)||u.pathname==="/admin_api/check-auth" || (ownerView(access.origin) && u.pathname.startsWith("/admin_api/"))))||
                    (["GET","HEAD","POST"].includes(details.method)&&MODELS.test(u.pathname))||
                    panelWrite(u,details.method,access.origin))});
        });
        partition.webRequest.onBeforeSendHeaders((details,callback)=>{
            const u=urlAt(details.url,access.origin);
            const headers={...details.requestHeaders};
            for(const key of Object.keys(headers))if(key.toLowerCase()==="x-r3-admin-csrf"||
                key.toLowerCase()==="authorization")delete headers[key];
            if(details.webContentsId!==window.webContents.id||!u)return callback({cancel:true});
            if((details.method==="POST"&&MODELS.test(u.pathname))||panelWrite(u,details.method,access.origin)) {
                for(const key of Object.keys(headers))if(key.toLowerCase()==="origin"){
                    if(headers[key]!==access.origin)return callback({cancel:true});
                    delete headers[key];
                }
                headers.Origin=access.origin;
                headers["X-R3-Admin-CSRF"]=access.csrf;
            }
            callback({requestHeaders:headers});
        });
        window.once("ready-to-show",()=>window.show());
        const ready=(async()=>{
            await partition.cookies.set({url:access.origin,name:COOKIE,value:access.cookie,
                path:"/",secure:true,httpOnly:true,sameSite:"strict",expirationDate:access.expiresAt/1000});
            access.assertCurrent();
            await window.loadURL(ownerView(access.origin) ? access.origin+'/AdminPanel/dashboard' : access.landingUrl);
        })();
        return {window,ready};
    } catch (e) {
        if(!window.isDestroyed())window.destroy();
        throw e;
    }
}
module.exports={prepareAdminWindow};
