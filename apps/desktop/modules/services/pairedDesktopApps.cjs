'use strict';

const { COOKIE } = require('./pairedAdminHandoff.cjs');
const { createApplicationSenderGuard } = require('../ipc/applicationSender');

// Each native document keeps its own API surface. Neither the session nor a
// caller-selected host can cross the preload boundary.
const pages = [
    ['forum','Forummodules/forum.html','open-forum-window'],
    ['memo','Memomodules/memo.html','open-memo-window'],
    ['task','Agenttaskmodules/task.html','open-task-window'],
    ['log','Logmodules/log.html','open-log-window'],
    ['translator','Translatormodules/translator.html','open-translator-window'],
    ['observer','RAGmodules/RAG_Observer.html'],
    ['chat','main.html'],
    ['desktop','Desktopmodules/desktop.html']
];
function nativePath(role, method, path) {
    if (typeof path !== 'string' || !path.startsWith('/') || /[\\#\x00-\x1f]/.test(path)) return false;
    if (!URL.canParse(path,'https://localhost')) return false;
    const url = new URL(path, 'https://localhost');
    if (url.origin !== 'https://localhost' || url.pathname !== path.split('?')[0]) return false;
    const p = url.pathname;
    if (method === 'GET' && p === '/weather') return ['chat','forum','desktop'].includes(role);
    if (method === 'POST' && path === '/ai/chat') return ['chat','translator','desktop'].includes(role);
    switch (role) {
        case 'chat': return method==='GET' && p==='/openher-persona/status';
        case 'forum': return p.startsWith('/forum/');
        case 'memo': return p.startsWith('/dailynotes/');
        case 'task': return /^\/(?:task-assistant|agent-assistant)\//.test(p);
        case 'log': return (method==='GET' && p==='/server-log') || (method==='POST' && p==='/server-log/clear');
        case 'desktop': return method==='GET' && p==='/dailyhot';
        default: return false;
    }
}
function createPairedApps({runtime,fetchImpl=fetch}) {
    let pending, owner;
    function configured() {
        return !!runtime()?.getNativeWsAccess?.()?.origin;
    }
    async function session(){
        const current=runtime();
        if(!current?.beginPairedAdmin)throw Error('CORE_CONNECTION_REQUIRED');
        // Coalesce simultaneous launches and renew before any request is sent.
        for (let attempt=0; attempt<2; attempt++) {
            if (!pending || owner!==current) {
                owner=current;
                pending=current.beginPairedAdmin();
            }
            const candidate=pending;
            try {
                const access=await candidate;
                if (current!==runtime()) throw Error('CORE_CONNECTION_CHANGED');
                access.assertCurrent();
                if (access.expiresAt>Date.now()+1000) return access;
                if (pending===candidate) pending=null;
            } catch (error) {
                if (pending===candidate) pending=null;
                throw error;
            }
        }
        throw Error('R3_ADMIN_SESSION_EXPIRED');
    }
    async function request(path,{method='GET',body,signal}={}){
        const access=await session();
        const url=new URL('/admin_api'+path,access.origin);
        if(url.origin!==access.origin || !url.pathname.startsWith('/admin_api/'))throw Error('NATIVE_APP_PATH');
        const response=await fetchImpl(url.href,{
            method,signal:AbortSignal.any([AbortSignal.timeout(180000),...(signal?[signal]:[])]),redirect:'error',cache:'no-store',
            headers:{ Cookie:COOKIE+'='+access.cookie,Origin:access.origin,
                ...(path==='/vtrade/api/duel' && {'X-VTrade-Request':'1'}),
                ...(method!=='GET' && {'X-R3-Admin-CSRF':access.csrf}),
                ...(body!==undefined && {'Content-Type':'application/json'})},
            body
        });
        if([401,403].includes(response.status))pending=null; // never replay a submission
        access.assertCurrent();
        return response;
    }
    function model(value){
        const preferred=process.env.VCPCHAT_AUXILIARY_MODEL;
        const defaults=Object.values(require('../utils/translationContract').models);
        if(preferred && (!value || defaults.includes(value) || value==='gemini-2.5-flash-preview-05-20'))return preferred;
        return value;
    }
    const chat=({body,signal})=>{
        const data=JSON.parse(body);
        return request('/ai/chat',{method:'POST',signal,body:JSON.stringify({
            messages:data.messages,model:model(data.model),temperature:data.temperature,
            max_tokens:data.max_tokens,stream:data.stream===true,tool_choice:'none'
        })});
    };
    return {configured,session,request,chat,model};
}

function registerPairedApps({ipcMain,apps,embedded,owns}){
    const guards=pages.map(([role,page,action])=>({role,action,
        valid:createApplicationSenderGuard({pages:[page]})}));
    function caller(event){
        return guards.find(({role,action,valid})=>
            (valid(event)&&owns(role,event.sender)) ||
            (action&&embedded()?.ownsRendererForAction(event,action)===true))?.role;
    }
    const active=new Map();
    const observers=new WeakMap();
    ipcMain.handle('native-app:observer',async event=>{
        if(caller(event)!=='observer'||!apps.configured())return false;
        const sender=event.sender,frame=event.senderFrame;
        const current=()=>!sender.isDestroyed()&&frame===sender.mainFrame&&!frame.detached&&caller(event)==='observer';
        try {
            const access=await apps.session();
            const response=await apps.request('/notifications/connection');
            const url=new URL((await response.json()).connection.wsUrl);
            if(!current()||url.protocol!=='wss:'||'https://'+url.host!==access.origin||
                url.pathname!=='/VCPlog/browser-notifications'||url.username||url.password)return false;
            url.searchParams.set('feed','info');
            const WebSocket=require('ws');
            observers.get(sender)?.close();
            const ws=new WebSocket(url,{origin:access.origin,headers:{Cookie:COOKIE+'='+access.cookie},
                handshakeTimeout:15000,followRedirects:false});
            observers.set(sender,ws);
            const stop=()=>ws.terminate();
            sender.once('destroyed',stop);
            sender.once('did-start-loading',stop);
            ws.on('error',()=>{}); // never log the short-lived ticket
            ws.on('message',buf=>{
                if(!current()||observers.get(sender)!==ws)return stop();
                try{
                    access.assertCurrent();
                    const data=JSON.parse(buf.toString());
                    if(data.type==='connection_ack')frame.send('native-app:info',{state:'open'});
                    else frame.send('native-app:info',{data});
                }catch{stop();}
            });
            ws.once('close',()=>{
                sender.removeListener('destroyed',stop);sender.removeListener('did-start-loading',stop);
                if(observers.get(sender)!==ws)return;
                observers.delete(sender);
                if(current())frame.send('native-app:info',{state:'closed'});
            });
            return true;
        }catch{return false;}
    });
    ipcMain.on('native-app:cancel',(event,id)=>{
        const task=active.get(id);
        if(task?.sender===event.sender)task.abort();
    });
    ipcMain.handle('native-app:request',async(event,options={})=>{
        const {id,path,method='GET',body}=options;
        const role=caller(event);
        if(!role)return {error:'NATIVE_APP_SENDER'};
        if(options.check){
            if(!apps.configured())return {owner:false};
            try {await apps.session();return {owner:true};}
            catch{return {owner:false};}
        }
        if(path===undefined)return {paired:apps.configured(),defaultModel:apps.configured()?apps.model():undefined};
        if(!apps.configured() || !['GET','POST','PUT','PATCH','DELETE'].includes(method) ||
            !nativePath(role,method,path) || typeof id!=='string' || active.has(id))return {error:'NATIVE_APP_SCOPE'};
        const ctrl=new AbortController(),abort=()=>ctrl.abort(),sender=event.sender,frame=event.senderFrame;
        const live=()=>!sender.isDestroyed()&&sender.mainFrame===frame&&!frame.detached&&caller(event)===role;
        active.set(id,{sender,abort});
        sender.once('destroyed',abort);
        sender.once('did-start-loading',abort);
        try{
            const options={method,body,signal:ctrl.signal};
            // Auxiliary model calls do not submit chat Work or write history.
            const res=path==='/ai/chat'?await apps.chat(options):await apps.request(path,options);
            const type=res.headers.get('content-type')||'application/json';
            if(res.ok && type.startsWith('text/event-stream')){
                for await(const chunk of res.body){
                    if(!live())throw Error('SENDER_GONE');
                    frame.send('native-app:chunk',{id,chunk});
                }
                return {status:res.status,type,stream:true};
            }
            const text=await res.text();
            return live()?{status:res.status,type,text}:{error:'NATIVE_APP_SENDER'};
        }catch(e){
            return {error:ctrl.signal.aborted?'ABORTED':/^R3_ADMIN_|^CORE_/.test(e.code||'')?e.code:'NATIVE_APP_REQUEST_FAILED'};
        }finally{
            active.delete(id);
            sender.removeListener('destroyed',abort);
            sender.removeListener('did-start-loading',abort);
        }
    });
}
module.exports={nativePath,createPairedApps,registerPairedApps};
