'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');

function ipc(request) {
    const handlers = new Map();
    const ipcMain={handle:(k,h)=>handlers.set(k,h),on:(k,h)=>handlers.set(k,h)};
    const filename=require.resolve('../modules/ipc/emoticonHandlers');
    const load=require('node:module').createRequire(filename);
    const mod={exports:{}};
    const init=vm.runInThisContext('(function(require,module){'+fs.readFileSync(filename,'utf8')+'\n})');
    init(id=>id==='electron'?{ipcMain}:load(id),mod);
    mod.exports.initialize({APP_DATA_ROOT_IN_PROJECT:__dirname,protocol:{handle(){}},
        pairedApps:{configured:async()=>true,request}});
    mod.exports.setupEmoticonHandlers();
    return {get:handlers.get('get-emoticon-library'),refresh:handlers.get('regenerate-emoticon-library')};
}

test('main, panel and side surface share one request even for a valid empty paired catalog',async()=>{
    let calls=0;
    const api=ipc(async route=>{
        assert.equal(route,'/emojis/list');
        calls++;
        return Response.json({success:true,data:calls===1?{}:{common:['item.png']}});
    });
    const rows=await Promise.all([api.get(),api.get(),api.get()]);
    assert.equal(calls,1);
    assert.deepEqual(rows,[[],[],[]]);
    assert.deepEqual(await api.get(),[]);
    assert.equal(calls,1);
    await api.refresh();
    assert.equal((await api.get())[0].url,'vcp-emoji://paired/common/item.png');
    assert.equal(calls,2);
});

test('failed reads are not a successful empty catalog, the next demand can recover',async()=>{
    let calls=0;
    const api=ipc(async()=>{
        if(++calls===1)throw Error('R3_ADMIN_TLS_UNVERIFIED');
        return Response.json({success:true,data:{common:['retry.png']}});
    });
    assert.deepEqual(await api.get(),[]);
    assert.equal((await api.get())[0].filename,'retry.png');
    assert.equal(calls,2);
});
