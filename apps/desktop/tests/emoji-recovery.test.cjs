'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

function fixture(request, paired) {
    const handlers=new Map(), ipcMain={handle:(k,h)=>handlers.set(k,h),on:(k,h)=>handlers.set(k,h)};
    const filename=require.resolve('../modules/ipc/emoticonHandlers');
    const load=require('node:module').createRequire(filename), mod={exports:{}};
    const init=vm.runInThisContext('(function(require,module){'+fs.readFileSync(filename,'utf8')+'\n})');
    init(id=>id==='electron'?{ipcMain}:load(id),mod);
    let configured=true;
    const access={assertCurrent(){if(!configured)throw Error('CORE_CONNECTION_CHANGED')}};
    mod.exports.initialize({APP_DATA_ROOT_IN_PROJECT:__dirname,
        protocol:{handle:(k,h)=>handlers.set(k,h)},pairedApps:paired ?? {session:async()=>access,configured:async()=>configured,request}});
    mod.exports.setupEmoticonHandlers();
    return {get:handlers.get('get-emoticon-library'),image:handlers.get('vcp-emoji'),disconnect(){configured=false}};
}

test('paired image distinguishes missing, unavailable and invalid without forwarding error details', async()=>{
    let calls=0,status=404;
    const api=fixture(async route=>{
        if(route==='/emojis/list') return Response.json({success:true,data:{common:['item.png']}});
        calls++;
        if(status==='offline')throw Error('internal details');
        return new Response('fixture',{status:status==='ok'?200:status,headers:{
            'Content-Type':status==='ok'?'image/png':'text/plain','X-Internal':'private'}});
    });
    const [row]=await api.get();
    for (const [input,expected] of [[404,404],[401,404],[403,404],[429,503],[503,503],['offline',503],[200,502],['ok',200]]) {
        status=input;
        const res=await api.image(row);
        assert.equal(res.status,expected);
        assert.equal(res.headers.get('x-internal'),null);
        assert.equal(res.headers.get('cache-control'),'no-store');
        assert.equal(await res.text(),input==='ok'?'fixture':'');
    }
    assert.equal((await api.image({url:'vcp-emoji://paired/unknown'})).status,404);
    api.disconnect();
    assert.equal((await api.image(row)).status,404);
    assert.equal(calls,8);
});

const entry=require('../preloads/api/emoticons').api.getEmoticonLibrary;
function transport(api) {
    return {getEmoticonLibrary:entry.build({ipcRenderer:{invoke:(channel,...args)=>{
        assert.equal(channel,'get-emoticon-library');
        return api.get({},...args);
    }}})};
}
const catalog=()=>Response.json({success:true,data:{'通用表情包':['item.png']}});
const fixer=async()=> (await import('../modules/renderer/emoticonUrlFixer.js')).createEmoticonUrlFixer();

test('same pending chat image recovers through preload and IPC with one coalesced retry', async()=>{
    const {JSDOM}=require('jsdom');
    const {createImageHandler}=await import('../modules/renderer/imageHandler.js');
    let calls=0;
    const api=transport(fixture(async()=>{
        if(++calls===1)throw new TypeError('synthetic offline',{cause:{code:'ECONNRESET'}});
        return catalog();
    }));
    const owner=await fixer(),ready=owner.initialize(api);
    assert.equal(owner.initialize(api),ready);
    const dom=new JSDOM('<section></section>',{url:'https://fixture.invalid/'});
    const root=dom.window.document.querySelector('section');
    const handler=createImageHandler({fixUrl:owner.fixEmoticonUrl});
    handler.initialize({electronAPI:api,chatMessagesDiv:root,emoticonsReady:ready});
    handler.setContentAndProcessImages(root,'<img src="https://fixture.invalid/images/旧表情包/item.png">','item');
    const img=root.firstElementChild;
    assert.equal(img.hasAttribute('src'),false);
    await ready;
    assert.equal(calls,2);
    assert.equal(owner.snapshot().length,1);
    assert.equal(img.src,owner.snapshot()[0].url);
    assert.match(img.src,/^vcp-emoji:/);
    handler.dispose();
    dom.window.close();
});

test('valid empty result stays cached, permission failure is never automatically replayed',async()=>{
    for(const status of [200,403]){
        let calls=0;
        const api=transport(fixture(async()=>{
            calls++;
            return Response.json({success:true,data:{}},{status});
        }));
        const owner=await fixer();
        await owner.initialize(api);
        if(status===200)await owner.initialize(api);
        assert.equal(calls,1);
        assert.deepEqual(owner.snapshot(),[]);
    }
});

test('temporary 503 exhausts one retry, later explicit demand can recover same owner',async()=>{
    let calls=0;
    const api=transport(fixture(async()=>++calls<=2?new Response(null,{status:503}):catalog()));
    const owner=await fixer();
    await owner.initialize(api);
    assert.equal(calls,2);
    assert.deepEqual(owner.snapshot(),[]);
    await owner.initialize(api);
    assert.equal(calls,3);
    assert.equal(owner.snapshot()[0].filename,'item.png');
});

test('a late first result cannot overwrite a newer refresh or duplicate subscriptions',async()=>{
    let refresh,calls=0,subscriptions=0;
    const slow=Promise.withResolvers(),owner=await fixer();
    const api={onEmoticonLibraryUpdated(cb){subscriptions++;refresh=cb},
        getEmoticonLibrary:()=>++calls===1?slow.promise:[{filename:'new.png'}]};
    const ready=owner.initialize(api);
    await Promise.resolve();
    await refresh();
    slow.resolve([{filename:'old.png'}]);
    await ready;
    assert.equal(owner.snapshot()[0].filename,'new.png');
    assert.equal(subscriptions,1);
    assert.equal(calls,2);
});

test('a paired owner change is not replayed and legacy readers keep array shape',async()=>{
    let calls=0;
    const api=transport(fixture(async()=>{calls++;throw Error('CORE_CONNECTION_CHANGED')}));
    const owner=await fixer();
    await owner.initialize(api);
    assert.equal(calls,1);
    assert.deepEqual(await api.getEmoticonLibrary(),[]);
    assert.equal(calls,2);
});

test('ordinary TypeError is not a transport failure',async()=>{
    let calls=0;
    const api=transport(fixture(async()=>{calls++;throw new TypeError('bad option')}));
    const owner=await fixer();
    await owner.initialize(api);
    assert.equal(calls,1);
    assert.deepEqual(owner.snapshot(),[]);
});

test('disconnect during backoff prevents replay and index publication',async()=>{
    let calls=0;
    const first=Promise.withResolvers();
    const endpoint=fixture(async()=>{
        if(++calls===1){
            first.resolve();
            return new Response(null,{status:503});
        }
        return catalog();
    });
    const owner=await fixer();
    const ready=owner.initialize(transport(endpoint));
    await first.promise;
    await new Promise(resolve=>setTimeout(resolve,30));
    endpoint.disconnect();
    await ready;
    assert.equal(calls,1);
    assert.deepEqual(owner.snapshot(),[]);
});

test('revocation while reading retry body prevents stale publication',async()=>{
    let calls=0;
    const endpoint=fixture(async()=>{
        if(++calls===1)return new Response(null,{status:503});
        return {ok:true,async json(){endpoint.disconnect();return {success:true,data:{common:['old.png']}}}};
    });
    const owner=await fixer();
    await owner.initialize(transport(endpoint));
    assert.equal(calls,2);
    assert.deepEqual(owner.snapshot(),[]);
});

test('real paired client rejects changed owner even when both origins match',async()=>{
    const {createPairedApps}=require('../modules/services/pairedDesktopApps.cjs');
    const origin='https://fixture.invalid';
    const runtime=()=>({getNativeWsAccess:()=>({origin}),async beginPairedAdmin(){
        return {origin,assertCurrent(){},cookie:'fixture',csrf:'fixture',expiresAt:Date.now()+60000};
    }});
    let current=runtime(),calls=0;
    const paired=createPairedApps({runtime:()=>current,fetchImpl:async()=>{
        calls++;
        setTimeout(()=>{current=runtime()},30);
        return new Response(null,{status:503});
    }});
    const owner=await fixer();
    await owner.initialize(transport(fixture(null,paired)));
    assert.equal(calls,1);
    assert.deepEqual(owner.snapshot(),[]);
});

test('paired thumbnails and chat show a safe cause without retrying an image or losing alt text',async t=>{
    const {JSDOM}=require('jsdom');
    const {createImageHandler}=await import('../modules/renderer/imageHandler.js');
    let status=503,calls=0;
    const protocol=fixture(async route=>{
        if(route==='/emojis/list') return catalog();
        calls++;
        return new Response('internal fixture detail',{status,headers:{'Content-Type':'image/png'}});
    });
    const api={...transport(protocol),loadSettings:async()=>({})};
    const [row]=await api.getEmoticonLibrary();
    const dom=new JSDOM('<section></section><aside></aside><button></button><textarea></textarea>',{runScripts:'outside-only'});
    const {window}=dom,{document}=window;
    t.after(()=>window.close());
    window.chatAPI=api;
    window.eval(fs.readFileSync(require.resolve('../modules/emoticonManager.js'),'utf8'));
    const panel=document.querySelector('aside');
    await window.emoticonManager.initialize({emoticonPanel:panel,messageInput:document.querySelector('textarea')});
    window.emoticonManager.togglePanel(document.querySelector('button'));
    const img=panel.querySelector('img');
    assert.equal(img.src,row.url);
    const root=document.querySelector('section');
    const handler=createImageHandler();
    t.after(()=>handler.dispose());
    handler.initialize({electronAPI:api,chatMessagesDiv:root});
    handler.setContentAndProcessImages(root,'<img alt="sample" src="'+row.url+'">','example');
    const message=root.querySelector('img');
    const event=async (target,type)=>{
        target.dispatchEvent(new window.Event(type));
        await new Promise(resolve=>setImmediate(resolve));
    };
    assert.equal((await protocol.image(row)).status,503);
    await event(img,'error');
    assert.match(panel.textContent,/暂不可用/);
    status=403;
    assert.equal((await protocol.image(row)).status,404);
    await event(message,'error');
    assert.match(root.textContent,/资源不可用/);
    assert.equal(message.alt,'sample');
    assert.doesNotMatch(root.textContent+panel.textContent,/internal|paired|403|授权|https?:/);
    status=200;
    assert.equal((await protocol.image(row)).status,200);
    await event(message,'load');
    assert.equal(root.textContent,'');
    await event(message,'error');
    assert.match(root.textContent,/原因未知/);
    handler.cleanupContent(root);
    assert.equal(root.textContent,'');
    assert.equal(calls,3);
});
