'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const { EventEmitter }=require('node:events');
const { pathToFileURL }=require('node:url');
const { resolve }=require('node:path');
const { nativePath,createPairedApps,registerPairedApps }=require('../modules/services/pairedDesktopApps.cjs');
const routes=require('../modules/utils/vcpServerRoutes');

test('native documents reach their original endpoints only',()=>{
    assert.ok(nativePath('forum','POST','/forum/posts'));
    assert.ok(nativePath('memo','GET','/dailynotes/note/a/b'));
    assert.ok(nativePath('task','GET','/agent-assistant/config'));
    assert.ok(nativePath('log','POST','/server-log/clear'));
    assert.ok(nativePath('desktop','GET','/dailyhot'));
    assert.ok(nativePath('chat','GET','/openher-persona/status'));
    for(const p of ['/forum/../config/main','//other.com/forum/','/forum/%2e%2e/config','/dailynotes/create','/forum/abc#x'])
        assert.equal(nativePath('forum','GET',p),false);
    assert.equal(nativePath('translator','POST','/ai/chat?bypass'),false);
    assert.equal(nativePath('observer','GET','/config/main'),false);
});
function harness(respond){
    const origin='https://fixture.invalid';
    const calls=[];
    let issued=0, expired=false;
    const core={getNativeWsAccess:()=>({origin}),async beginPairedAdmin(){
        const id=++issued;
        return {origin,assertCurrent(){},cookie:'fake-'+id,csrf:'fixture',get expiresAt(){return expired&&id===1?0:Date.now()+50000}};
    }};
    const apps=createPairedApps({runtime:()=>core,fetchImpl:async (url,options)=>{
        calls.push({url,options});
        return respond?respond(options):new Response('{}');
    }});
    return {apps,calls,issued:()=>issued,expire:()=>{expired=true}};
}
test('one live session shared across launches and renewed before an expired submission',async()=>{
    const h=harness();
    await Promise.all([h.apps.session(),h.apps.session()]);
    assert.equal(h.issued(),1);h.expire();
    await h.apps.chat({body:JSON.stringify({messages:[],stream:true,tools:['not requested']})});
    assert.equal(h.issued(),2);
    const [{url,options}]=h.calls;
    assert.equal(url,'https://fixture.invalid/admin_api/ai/chat');
    assert.equal(options.headers.Cookie,'__Host-r3-admin=fake-2');
    assert.equal(options.headers['X-R3-Admin-CSRF'],'fixture');
    assert.equal(options.redirect,'error');
    assert.deepEqual(JSON.parse(options.body),{messages:[],stream:true,tool_choice:'none'});
});
test('permission refusal retires the session without replaying a mutation',async()=>{
    const h=harness(()=>new Response('',{status:403}));
    assert.equal((await h.apps.request('/dailynotes/create',{method:'POST',body:'{}'})).status,403);
    await h.apps.session();assert.equal(h.issued(),2);assert.equal(h.calls.length,1);
});
test('IPC requires the registered top frame, does not reveal credentials, and accepts cancellation',async()=>{
    const h=harness(({signal})=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancel')))));
    const handlers={};
    const ipcMain={handle:(key,fn)=>handlers[key]=fn,on:(key,fn)=>handlers[key]=fn};
    const url=pathToFileURL(resolve(__dirname,'../Forummodules/forum.html')).href;
    const sender=Object.assign(new EventEmitter(),{isDestroyed:()=>false,getType:()=>'window',getURL:()=>url,mainFrame:{url}});
    const event={sender,senderFrame:sender.mainFrame};
    registerPairedApps({ipcMain,apps:h.apps,owns:(_,s)=>s===sender,embedded:()=>null});
    const call=handlers['native-app:request'];
    assert.deepEqual(await call(event,{check:true}),{paired:true,owner:true});
    assert.equal((await call({...event,senderFrame:{url}},{})).error,'NATIVE_APP_SENDER');
    const task=call(event,{id:'active',path:'/forum/posts'});
    await new Promise(setImmediate);
    handlers['native-app:cancel'](event,'active');
    assert.equal((await task).error,'ABORTED');
    assert.equal(sender.listenerCount('destroyed'),0);
});
test('pairedFetch keeps the raw SSE chunks and releases its listener',async()=>{
    let off=false,receive;
    const api={onNativeAppChunk(fn){receive=fn;return ()=>{off=true}},
        async nativeAppRequest({id}){
            receive({id,chunk:Buffer.from('data: first\n\n')});
            receive({id,chunk:Buffer.from('data: [DONE]\n\n')});
            return {status:200,stream:true,type:'text/event-stream'};
        }};
    const result=await routes.pairedFetch(api,'/ai/chat',{method:'POST'});
    assert.equal(await result.text(),'data: first\n\ndata: [DONE]\n\n');
    assert.equal(off,true);
    await assert.rejects(routes.paired({}), /Core/);
    assert.equal(await routes.paired({nativeAppRequest:async()=>({paired:false})}),false);
});

test('shared admin connection never borrows a legacy account on refusal or resubmits a write',async()=>{
    const calls=[];
    const api={
        async loadSettings(){assert.fail('paired pages must not read password settings');},
        async loadForumConfig(){assert.fail('no Basic fallback');},
        onNativeAppChunk(){return ()=>{};},
        async nativeAppRequest(input){
            if(input.check)return {paired:true,owner:false};
            calls.push(input);
            return {status:403,text:'{}',type:'application/json'};
        }
    };
    await assert.rejects(routes.adminConnection(api),/Owner/);
    const request=api.nativeAppRequest;
    api.nativeAppRequest=opts=>opts.check?{paired:true,owner:true}:request(opts);
    const admin=await routes.adminConnection(api);
    assert.equal((await admin.request('/forum/posts',{method:'POST',body:'{}'})).status,403);
    assert.equal(calls.length,1);
    assert.equal(calls[0].path,'/forum/posts');
});
test('standalone forum keeps interactive sign-in, binds UTF-8 Basic to its own server',async t=>{
    const api={nativeAppRequest:async()=>({paired:false}), loadSettings:async()=>({vcpServerUrl:'https://example.invalid/v1'})};
    assert.equal(await routes.adminConnection(api,{interactive:true}),null);
    const admin=await routes.adminConnection(api,{credentials:{username:'原生',password:'fixture'}});
    assert.equal(admin.paired,false);
    let calls=0;
    t.mock.method(global,'fetch',async (url,opts)=>{
        assert.equal(url,'https://example.invalid/admin_api/forum/posts');
        assert.equal(opts.redirect,'error');
        assert.equal(opts.headers.Authorization,'Basic '+Buffer.from('原生:fixture').toString('base64'));
        calls++;
        return new Response('{}');
    });
    await admin.request('/forum/posts');
    assert.throws(()=>admin.request('/../other'));
    assert.equal(calls,1);
});
test('paired forum changes the signature only, without returning or replacing legacy credentials',async t=>{
    const Module=require('node:module'), handlers={}, original=Module._load;
    let value={username:'old',password:'fake',rememberCredentials:true,replyUsername:'before'};
    const files={ensureDir:async()=>{},pathExists:async()=>true,readJson:async()=>value,writeJson:async(_,v)=>{value=v}};
    t.mock.method(Module,'_load',function(name,...args){
        if(name==='electron')return {ipcMain:{handle:(key,fn)=>handlers[key]=fn}};
        if(name==='fs-extra')return files;
        return original.call(this,name,...args);
    });
    const pairedApps={configured:()=>true};
    require('../modules/ipc/forumHandlers').initialize({USER_DATA_DIR:'/synthetic',pairedApps});
    const prior={...value};
    assert.deepEqual(await handlers['load-forum-config'](),{replyUsername:'before'});
    const result=await handlers['save-forum-config'](null,{replyUsername:'after'});
    assert.ok(result.success);
    assert.deepEqual(value,{...prior,replyUsername:'after'});
});
test('new domain routes inherit their host scope without giving other documents access',()=>{
    assert.ok(nativePath('forum','PATCH','/forum/next/abc'));
    assert.ok(nativePath('memo','GET','/dailynotes/folder/%E4%BA%BA'));
    for(const role of ['observer','log','desktop','chat','task','memo','translator']){
        assert.equal(nativePath(role,'PATCH','/forum/next/abc'),false);
        assert.equal(nativePath(role,'POST','/config/main'),false);
    }
});

test('auxiliary model requests use only the selected transport and never submit a chat Work',async()=>{
    const payload={model:'fixture',messages:[],stream:false};
    const signal=new AbortController().signal;
    let calls=0;
    const api={onNativeAppChunk(){return ()=>{};},async nativeAppRequest(req){
        calls++;assert.equal(req.path,'/ai/chat');
        assert.equal(req.headers,undefined);
        assert.deepEqual(JSON.parse(req.body),payload);
        return {status:403,text:'{}',type:'application/json'};
    }};
    const fail=()=>assert.fail('no fallback');
    const res=await routes.auxiliaryChat({api,fetcher:fail},payload,signal);
    assert.equal(res.status,403);
    assert.equal(calls,1);
    const apps={chat(opts){calls++;assert.equal(opts.headers,undefined);assert.equal(opts.signal,signal);return new Response('{}')}};
    await routes.auxiliaryChat({apps,fetcher:fail},payload,signal);
    assert.equal(calls,2);
    await routes.auxiliaryChat({url:'https://standalone.invalid',key:'fixture',fetcher:(url,opts)=>{
        assert.equal(url,'https://standalone.invalid/v1/chat/completions');
        assert.equal(opts.headers.Authorization,'Bearer fixture');
        assert.equal(opts.redirect,'error');
        assert.equal(opts.signal,signal);
    }},payload,signal);
});

test('Memo reuses only the bound Core transport for paired diary reads',async t=>{
    const mac=require('../modules/bootstrap/mac-cloud.cjs');
    const dispatcher={};
    t.after(()=>{delete mac.active;});
    for(const origin of ['https://fixture.invalid','https://elsewhere.invalid']){
        mac.active={origin,dispatcher};
        const h=harness();
        await h.apps.request('/dailynotes/folders');
        assert.equal(h.calls[0].options.dispatcher,origin==='https://fixture.invalid'?dispatcher:undefined);
    }
});

test('daily Memo follows the selected Core across startup and refresh, including semantic search and create',async t=>{
    const {JSDOM}=require('jsdom');
    const fs=require('node:fs');
    const read=f=>fs.readFileSync(resolve(__dirname,'../Memomodules',f),'utf8');
    const url=pathToFileURL(resolve(__dirname,'../Memomodules/memo.html')).href;
    const {window:w}=new JSDOM(read('memo.html'),{url,runScripts:'outside-only'});
    t.after(()=>w.close());
    await new Promise(resolve=>w.document.addEventListener('DOMContentLoaded',resolve,{once:true}));
    const handlers={}, origin='https://current.invalid', calls=[];
    let current=null, legacy=0;
    const apps=createPairedApps({runtime:()=>current,getCoreAccess:async()=>({origin}),
        fetchImpl:async (url,opts)=>{calls.push([url,opts.method]);return Response.json({folders:[]});}});
    const sender=Object.assign(new EventEmitter(),{mainFrame:{url},getURL:()=>url,getType:()=>'window',isDestroyed:()=>false});
    const ipcMain={handle:(k,v)=>handlers[k]=v,on:(k,v)=>handlers[k]=v};
    registerPairedApps({ipcMain,apps,owns:(_,s)=>s===sender,embedded:()=>null});
    w.utilityAPI={
        nativeAppRequest:opts=>handlers['native-app:request']({sender,senderFrame:sender.mainFrame},opts),
        onNativeAppChunk:()=>()=>{},loadMemoConfig:async()=>({}),
        loadSettings:async()=>({vcpServerUrl:'https://old.invalid',humanToolUrl:'https://tools.invalid',humanToolToken:'synthetic'}),
        loadForumConfig:async()=>{legacy++;return {username:'fixture',password:'fixture'};}
    };
    t.mock.method(global,'fetch',async()=>{legacy++;throw Error('wrong server');});
    w.console.error=()=>{};
    w.vcpServerRoutes=routes;
    w.eval(['memo.js','memo-graph.js','memo-workbench.js'].map(read).join('\n;')+
        '\nwindow.memoTest={initApp,setupEventListeners,sendMemoRequest}');
    const ui=w.memoTest;
    ui.setupEventListeners();
    await ui.initApp();
    const grid=w.document.getElementById('memo-grid');
    assert.match(grid.textContent,/Core/);
    assert.doesNotMatch(grid.textContent,/Owner|URL/);
    current={getNativeWsAccess:()=>({origin}),async beginPairedAdmin(){throw Object.assign(Error(),{code:'R3_ADMIN_OWNER_REQUIRED'});}};
    await ui.initApp();
    assert.match(grid.textContent,/Owner/);
    assert.deepEqual(calls,[]);
    current={getNativeWsAccess:()=>({origin}),async beginPairedAdmin(){
        return {origin,assertCurrent(){},cookie:'synthetic',csrf:'fixture',expiresAt:Date.now()+30000};
    }};
    await w.document.getElementById('refresh-folders-btn').onclick();
    await ui.sendMemoRequest('LightMemo',{query:'test'});
    await ui.sendMemoRequest('DailyNote',{maid:'Fixture',Date:'2026-01-01',Content:'synthetic'});
    assert.equal(legacy,0);
    assert.deepEqual(calls,['folders','semantic-search','create'].map((route,i)=>[
        origin+'/admin_api/dailynotes/'+route,i?'POST':'GET']));
});

test('a failed or absent profile lookup never authorizes the previous server',async()=>{
    for(const status of [undefined,{}, {error:'NATIVE_APP_SENDER'}, {paired:false,error:'CORE_CONNECTION_UNAVAILABLE'}]){
        const api={nativeAppRequest:async()=>status,loadSettings:()=>assert.fail('legacy read')};
        await assert.rejects(routes.paired(api),/Core/);
        await assert.rejects(routes.adminConnection(api),/Core/);
    }
    const standalone=createPairedApps({runtime:()=>null,getCoreAccess:async()=>null});
    assert.equal(await standalone.configured(),false);
});

test('auxiliary calls honor the selected Core catalog, explicit models and no generation replay',async t=>{
    const requests=[];
    const {models}=require('../modules/utils/translationContract');
    const runtime={getNativeWsAccess:()=>({origin:'https://test.invalid'}),
        async beginPairedAdmin(){return {origin:'https://test.invalid',cookie:'fixture',csrf:'fixture',expiresAt:Date.now()+30000,assertCurrent(){}}}};
    const apps=createPairedApps({runtime:()=>runtime,
        catalog:()=>[{id:models.fast},{id:'catalog-only'},{id:'active-chat'}],
        agentModels:async()=>['absent','active-chat'],
        fetchImpl:async (url,opts)=>{requests.push(JSON.parse(opts.body).model);return new Response('',{status:503});}});
    const old=process.env.VCPCHAT_AUXILIARY_MODEL;
    t.after(()=>{if(old===undefined)delete process.env.VCPCHAT_AUXILIARY_MODEL;else process.env.VCPCHAT_AUXILIARY_MODEL=old;});
    delete process.env.VCPCHAT_AUXILIARY_MODEL;
    const run=model=>apps.chat({body:JSON.stringify({model,messages:[]})});
    for(const model of [models.fast,models.balanced,'gemini-2.5-flash-preview-05-20','custom-model'])
        assert.equal((await run(model)).status,503);
    process.env.VCPCHAT_AUXILIARY_MODEL='selected';
    await run(models.quality);
    await run('other');
    assert.deepEqual(requests,[models.fast,'active-chat','active-chat','custom-model','selected','other']);
});

test('translator uses the selected catalog for all tiers and submits the visible choice without saving defaults', async t=>{
    const {JSDOM}=require('jsdom');
    const read=name=>require('fs').readFileSync(resolve(__dirname,'../Translatormodules',name),'utf8');
    const url=pathToFileURL(resolve(__dirname,'../Translatormodules/translator.html')).href;
    const w=new JSDOM(read('translator.html'),{url,runScripts:'outside-only'}).window;
    t.after(()=>w.close());
    const control=id=>w.document.getElementById(id);
    const h={},origin='https://example.invalid', sent=[];
    let refreshes=0;
    const core={getNativeWsAccess:()=>({origin}),async beginPairedAdmin(){
        return {origin,assertCurrent(){},cookie:'synthetic',csrf:'test',expiresAt:Date.now()+60000};
    }};
    const apps=createPairedApps({runtime:()=>core,agentModels:async()=>['not-listed','chat'],
        catalog:async reload=>{if(reload)refreshes++;return [{id:'chat'},{id:'custom'},'chat',...(refreshes?['fresh']:[])];},
        fetchImpl:async (where,opts)=>{
            sent.push([where,JSON.parse(opts.body).model]);
            return Response.json({choices:[{message:{content:'translated'}}]});
        }});
    const sender=Object.assign(new EventEmitter(),{mainFrame:{url},getURL:()=>url,getType:()=>'window',isDestroyed:()=>false});
    registerPairedApps({ipcMain:{handle:(k,v)=>h[k]=v,on:(k,v)=>h[k]=v},apps,embedded:()=>null,owns:(_,s)=>s===sender});
    w.structuredClone=structuredClone;
    w.vcpTranslationContract=require('../modules/utils/translationContract');
    w.vcpServerRoutes=routes;
    w.utilityAPI={nativeAppRequest:opts=>h['native-app:request']({sender,senderFrame:sender.mainFrame},opts),
        onNativeAppChunk:()=>()=>{},getCurrentTheme:async()=>'dark',onThemeUpdated(){},
        loadTranslatorSettings:async()=>({success:true,settings:{models:{balanced:'custom'}}}),
        saveTranslatorSettings:()=>assert.fail('no implicit save')};
    w.eval(read('translator.js'));
    await new Promise(r=>w.addEventListener('load',r,{once:true}));
    await new Promise(setImmediate);
    assert.deepEqual(Array.from(control('modelSelect').options,o=>o.title),['chat','custom','chat']);
    control('translator-settings-btn').click();
    await new Promise(setImmediate);
    for(const key of ['fast','balanced','quality'])assert.equal(control(key+'ModelInput').list,control('translationModelChoices'));
    control('qualityModelInput').value='unsaved';
    control('refreshTranslationModels').click();
    await new Promise(setImmediate);
    assert.equal(refreshes,1);
    assert.equal(control('qualityModelInput').value,'unsaved');
    assert.deepEqual(Array.from(control('translationModelChoices').options,o=>o.value),['chat','custom','fresh']);
    control('closeSettingsModalBtn').click();
    control('sourceText').value='fixture';
    for(const tier of ['fast','balanced']){
        control('modelSelect').value=tier;
        control('translateBtn').click();
        await new Promise(setImmediate);
    }
    assert.deepEqual(sent, ['chat','custom'].map(id=>[origin+'/admin_api/ai/chat',id]));
});
