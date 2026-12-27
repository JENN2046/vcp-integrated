'use strict';

const { sessionHeaders } = require('./pairedAdminHandoff.cjs');
const { createApplicationSenderGuard } = require('../ipc/applicationSender');

// A renderer can reach its own native resource, never the whole Owner panel.
// Domain actions and permissions are resolved by the server's native router.
const pages = {
    forum: { page:'Forummodules/forum.html', action:'open-forum-window', domains:['forum'], read:['/weather'] },
    memo: { page:'Memomodules/memo.html', action:'open-memo-window', domains:['dailynotes'] },
    task: { page:'Agenttaskmodules/task.html', action:'open-task-window', domains:['task-assistant','agent-assistant'] },
    log: { page:'Logmodules/log.html', action:'open-log-window', read:['/server-log'], post:['/server-log/clear'] },
    translator: { page:'Translatormodules/translator.html', action:'open-translator-window', chat:true },
    observer: { page:'RAGmodules/RAG_Observer.html' },
    chat: { page:'main.html', read:['/weather','/openher-persona/status'], chat:true },
    desktop: { page:'Desktopmodules/desktop.html', read:['/weather','/dailyhot'], chat:true }
};
function nativePath(role, method, path) {
    const scope = pages[role];
    if (!scope || typeof path !== 'string' || !/^\/[^/]/.test(path) || /[\\#\x00-\x1f]/.test(path)) return false;
    const pathname = path.split('?')[0];
    if (new URL(path,'https://localhost').pathname !== pathname) return false;
    if (method==='POST' && path==='/ai/chat') return !!scope.chat;
    if (method==='GET' && scope.read?.includes(pathname)) return true;
    if (method==='POST' && scope.post?.includes(pathname)) return true;
    return !!scope.domains?.some(domain=>pathname.startsWith('/'+domain+'/'));
}
function createPairedApps({runtime,getCoreAccess=()=>runtime()?.getNativeWsAccess?.(),catalog=()=>[],agentModels,fetchImpl=fetch}) {
    const cloud = require('../bootstrap/mac-cloud.cjs').active;
    let pending, owner;
    async function configured() {
        return Boolean((await getCoreAccess())?.origin);
    }
    async function session(){
        const current=runtime();
        if(!current?.beginPairedAdmin)throw Error('CORE_CONNECTION_REQUIRED');
        const accessState=current.getNativeWsAccess?.();
        if(accessState?.authenticated===false)throw Object.assign(Error('Core offline'),{code:accessState.error});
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
    async function request(path,{method='GET',body,signal,headers}={}){
        const access=await session();
        const url=new URL('/admin_api'+path,access.origin);
        if(url.origin!==access.origin || !url.pathname.startsWith('/admin_api/'))throw Error('NATIVE_APP_PATH');
        const response=await fetchImpl(url.href,{
            ...(cloud && url.origin === cloud.origin && {dispatcher:cloud.dispatcher}),
            method,signal:AbortSignal.any([AbortSignal.timeout(180000),...(signal?[signal]:[])]),redirect:'error',cache:'no-store',
            headers:sessionHeaders(access,method,{
                ...headers,
                Origin:access.origin,
                ...(body!==undefined && {'Content-Type':'application/json'})
            }),
            body
        });
        if([401,403].includes(response.status))pending=null; // never replay a submission
        access.assertCurrent();
        return response;
    }
    const builtins={...require('../utils/translationContract').models,summary:'gemini-2.5-flash-preview-05-20'};
    const presets=new Set(Object.values(builtins));
    function model(value){
        return !value || presets.has(value) ? process.env.VCPCHAT_AUXILIARY_MODEL || value : value;
    }
    // The menu and the request use the same active profile. Never retry a generation.
    async function directory(refresh=false){
        const current=runtime();
        const rows=await catalog(refresh);
        const ids=[...new Set(rows.map(row=>typeof row==='string'?row:row?.id).filter(Boolean))];
        const preferred=process.env.VCPCHAT_AUXILIARY_MODEL;
        const inherited=!preferred && agentModels && ids.length && current?.getNativeWsAccess?.()?.origin
            ? (await agentModels()).find(id=>ids.includes(id)) : undefined;
        if (runtime()!==current) throw Error('CORE_CONNECTION_CHANGED');
        const resolve=value=>preferred || (ids.includes(value)?value:inherited || value);
        return { ids, defaults:Object.fromEntries(Object.entries(builtins).map(([key,id])=>[key,resolve(id)])), inherited:resolve() };
    }
    async function resolveModel(value){
        if (!agentModels || process.env.VCPCHAT_AUXILIARY_MODEL || (value && !presets.has(value))) return model(value);
        const {ids,inherited}=await directory();
        return ids.includes(value) ? value : inherited || value;
    }
    const chat=async ({body,signal})=>{
        const data=JSON.parse(body);
        const selected=await resolveModel(data.model);
        signal?.throwIfAborted();
        return request('/ai/chat',{method:'POST',signal,body:JSON.stringify({
            messages:data.messages,model:selected,temperature:data.temperature,
            max_tokens:data.max_tokens,stream:data.stream===true,tool_choice:'none'
        })});
    };
    return {configured,session,request,chat,model,directory,resolveModel};
}

function registerPairedApps({ipcMain,apps,embedded,owns}){
    const guards=Object.entries(pages).map(([role,{page,action}])=>({role,action,
        valid:createApplicationSenderGuard({pages:[page]})}));
    function caller(event){
        return guards.find(({role,action,valid})=>
            (valid(event)&&owns(role,event.sender)) ||
            (action&&embedded()?.ownsRendererForAction(event,action)===true))?.role;
    }
    const active=new Map();
    const observers=new WeakMap();
    ipcMain.handle('native-app:observer',async event=>{
        if(caller(event)!=='observer'||!await apps.configured())return false;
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
            const ws=new WebSocket(url,{origin:access.origin,headers:sessionHeaders(access,'GET'),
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
        let paired;
        try { paired=await apps.configured(); }
        catch { return {error:'CORE_CONNECTION_UNAVAILABLE'}; }
        if (caller(event)!==role) return {error:'NATIVE_APP_SENDER'};
        if(options.models===true){
            if(path!==undefined || !['translator','chat'].includes(role))return {error:'NATIVE_APP_SCOPE'};
            try {
                const result=await apps.directory(options.refresh===true);
                if(caller(event)!==role||event.senderFrame!==event.sender.mainFrame)return {error:'NATIVE_APP_SENDER'};
                return {paired,ids:result.ids,...(paired && {defaults:result.defaults,inherited:result.inherited})};
            } catch {return {error:'CORE_MODEL_CATALOG_UNAVAILABLE'};}
        }
        if(options.check){
            if(!paired)return {paired:false};
            try {await apps.session();return {paired:true,owner:true};}
            catch(error){
                if(error.code==='R3_ADMIN_OWNER_REQUIRED')return {paired:true,owner:false};
                return {paired:true,error:error.code==='R3_ADMIN_PAIR_REQUIRED'?'CORE_PAIR_REQUIRED':'CORE_CONNECTION_UNAVAILABLE'};
            }
        }
        if(path===undefined)return {paired,defaultModel:paired?apps.model():undefined};
        if(!paired || !['GET','POST','PUT','PATCH','DELETE'].includes(method) ||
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
