'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

function fixture(request) {
    const handlers=new Map(), ipcMain={handle:(k,h)=>handlers.set(k,h),on:(k,h)=>handlers.set(k,h)};
    const filename=require.resolve('../modules/ipc/emoticonHandlers');
    const load=require('node:module').createRequire(filename), mod={exports:{}};
    const init=vm.runInThisContext('(function(require,module){'+fs.readFileSync(filename,'utf8')+'\n})');
    init(id=>id==='electron'?{ipcMain}:load(id),mod);
    let configured=true;
    mod.exports.initialize({APP_DATA_ROOT_IN_PROJECT:__dirname,
        protocol:{handle:(k,h)=>handlers.set(k,h)},pairedApps:{configured:async()=>configured,request}});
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
    for (const [input,expected] of [[404,404],[401,404],[403,404],[503,503],['offline',503],[200,502],['ok',200]]) {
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
    assert.equal(calls,7);
});
