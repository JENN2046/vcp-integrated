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
    assert.deepEqual(await call(event,{check:true}),{owner:true});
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
    assert.equal(await routes.paired({}),false);
});
