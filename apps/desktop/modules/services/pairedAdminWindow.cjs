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
function prepareAdminWindow(electron,access,{onAllocated,openPluginManager}={}){
    const {BrowserWindow,session}=electron;
    access.assertCurrent();
    const partition=session.fromPartition("r3-admin-"+randomUUID(),{cache:false});
    pinPartition(partition,access);
    partition.on("will-download",(event,item,source)=>{
        // Retain Electron's user-facing save dialog for native exports.
        try {
            access.assertCurrent();
            const u=new URL(item.getURL());
            if(source===window.webContents && access.expiresAt>Date.now() && u.origin===access.origin &&
                (u.protocol==="blob:" || u.pathname.startsWith("/admin_api/")))return;
        }catch{}
        event.preventDefault();
    });
    const window=new BrowserWindow({title:"后台管理",width:1200,height:820,show:false,
        webPreferences:{session:partition,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,devTools:false}});
    const dispose=()=>partition.clearStorageData({storages:["cookies","localstorage","cachestorage","serviceworkers"]}).catch(()=>{});
    window.once("closed",dispose);
    try {
        onAllocated?.(window);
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
            try { access.assertCurrent(); } catch { return callback({cancel:true}); }
            const u=access.expiresAt>Date.now()?urlAt(details.url,access.origin):null;
            if(details.webContentsId!==window.webContents.id||!u)return callback({cancel:true});
            const read=["GET","HEAD"].includes(details.method);
            const view=read && (USERS.test(u.pathname)||notification(u,access.origin)||u.pathname.startsWith("/admin_api/"));
            callback({cancel:!view&&!panelWrite(u,details.method)});
        });
        partition.webRequest.onBeforeSendHeaders((details,callback)=>{
            const u=urlAt(details.url,access.origin);
            if(details.webContentsId!==window.webContents.id||!u)return callback({cancel:true});
            try {
                const requestHeaders=sessionHeaders(access, details.method, details.requestHeaders, false);
                callback({requestHeaders});
            } catch { callback({cancel:true}); }
        });
        partition.webRequest.onCompleted?.({urls:[access.origin+"/admin_api/logout"]},details=>{
            if(details.webContentsId===window.webContents.id&&details.statusCode===200&&!window.isDestroyed())window.close();
        });
        window.once("ready-to-show",()=>window.show());
        const ready=(async()=>{
            await partition.cookies.set({url:access.origin,name:COOKIE,value:access.cookie,
                path:"/",secure:true,httpOnly:true,sameSite:"strict",expirationDate:access.expiresAt/1000});
            access.assertCurrent();
            await window.loadURL(access.origin+'/AdminPanel/dashboard');
        })();
        return {window,ready};
    } catch (e) {
        if(!window.isDestroyed())window.destroy();
        throw e;
    }
}
module.exports={prepareAdminWindow};
