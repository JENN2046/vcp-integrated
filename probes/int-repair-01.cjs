'use strict';
// Run as a separate Node test process. All state and HTTP listeners are local fixtures.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawn} = require('node:child_process');
const S = path.resolve(__dirname, '../apps/server');
const D = path.resolve(__dirname, '../apps/desktop');
function temp(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'int01-'));
    t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
    return dir;
}
async function listen(t,app) {
    const server = app.listen(0,'127.0.0.1');
    await require('node:events').once(server,'listening');
    t.after(() => { server.closeAllConnections(); server.close(); });
    return 'http://127.0.0.1:' + server.address().port;
}
test('019 FileInfo: capture both side channel and caller receipt', async t => {
    const root = temp(t);
    fs.writeFileSync(path.join(root,'ok'),'fixture');
    process.env.ALLOWED_DIRECTORIES = root;
    const desktop = require(D+'/VCPDistributedServer/Plugin/FileOperator/FileOperator');
    async function invoke(host,body) {
        if (host === 'desktop') {
            let items;
            try {
                const result = await desktop.processToolCall(body,{reportFileItems:x=>{items=x;}});
                return {items,result,ok:true};
            } catch (err) { return {items,error:err.message,ok:false}; }
        }
        const proc = spawn(process.execPath,[S+'/Plugin/FileOperator/FileOperator.js'],{
            timeout:10000
        });
        const output=[];
        proc.stdout.on('data',chunk=>output.push(chunk));
        proc.stderr.resume();
        const closed=require('node:events').once(proc,'close');
        proc.stdin.end(JSON.stringify(body)+'\n');
        assert.equal((await closed)[0],0);
        const {fileItems,status,...rest}=JSON.parse(Buffer.concat(output).toString().trim());
        return {items:fileItems,ok:status==='success',...rest};
    }
    fs.writeFileSync(path.join(root,'body'),'SYNTHETIC-BODY-019');
    for (const host of ['desktop','server']) for (const missing of [1,2,3]) {
        const out=await invoke(host,Object.fromEntries([1,2,3].flatMap(i=>
            [['command'+i,'ReadFile'],['path'+i,path.join(root,i===missing?'absent':'body')]])));
        assert.equal(out.ok,false);
        assert.match(out.error,/ENOENT/);
        assert.doesNotMatch(out.error,/SYNTHETIC-BODY-019/);
        for(const i of [1,2,3]) assert.ok(out.error.includes('#'+i+' ReadFile='+(i===missing?'error':'success')));
        console.log('019',host,out.error.split('\n')[0],'ENOENT, marker absent');
    }
    for (const host of ['desktop','server']) for (let missing=0;missing<=3;missing++) {
        const args=[1,2,3].map(i=>({command:'FileInfo',path:path.join(root,i===missing?'missing':'ok')}));
        const batch=Object.fromEntries(args.flatMap((a,i)=>[['command'+(i+1),a.command],['path'+(i+1),a.path]]));
        const out=await invoke(host,batch);
        const separate=await Promise.all(args.map(a=>invoke(host,a)));
        const expected=args.map((_,i)=>i+1===missing?'error':'success');
        const statuses=out.items?.map(x=>x.status);
        console.log('019',host,missing,statuses,'topSuccess',out.ok,'resultPresent',!!out.result,'separate',separate.map(x=>x.ok));
        assert.deepEqual(statuses,expected);
        assert.deepEqual(out.items.map(x=>x.index),[1,2,3]);
        assert.deepEqual(separate.map(x=>x.ok),expected.map(x=>x==='success'));
        assert.equal(out.ok,!missing);
        const visible = missing ? out.error : JSON.stringify(out.result.content);
        assert.match(visible, /只读批次.*遇错继续/);
        for (const [i,status] of expected.entries()) {
            assert.ok(visible.includes('#' + (i+1) + ' FileInfo=' + status));
        }
        if (missing) assert.match(visible, /ENOENT/);
        else assert.doesNotMatch(visible, /File info of undefined/);
    }
});
for (const mode of ['ordinary','drop','restore','invalid']) test('002 managed save '+mode,async t=>{
    const drop=mode==='drop';
    const root=temp(t);
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=root;
    const state=require(S+'/modules/nativePluginState');
    const manifest=JSON.parse(fs.readFileSync(S+'/Plugin/FileOperator/plugin-manifest.json.block'));
    await state.write('FileOperator',{name:manifest.name,enabled:true,contract:state.contract(manifest),configText:'ALLOWED_DIRECTORIES='});
    const express=require('express'), app=express();
    const content='ALLOWED_DIRECTORIES='+(mode==='invalid'?'relative':root);
    let saves=0,loads=0,active;
    app.use(express.json(),(req,res,next)=>{
        if(req.method!=='POST') return next();
        saves++;
        if(drop) res.json=()=>res.destroy();
        next();
    });
    const plugins=new Map();
    app.use(require(S+'/routes/admin/plugins')({pluginManager:{plugins,loadedConfigRevision:p=>p.revision,async loadPlugins(){
        loads++;
        if(mode==='restore' && loads===1) return {ok:false};
        const saved=await state.read('FileOperator');
        active=saved.configText;
        plugins.set(manifest.name,{basePath:S+'/Plugin/FileOperator',revision:saved.configRevision});
        return {ok:true};
    }}}));
    const origin=await listen(t,app);
    const configRevision=require('node:crypto').randomUUID();
    let received;
    try {
        const res=await fetch(origin+'/plugins/'+manifest.name+'/config',{method:'POST',
            headers:{'content-type':'application/json'},body:JSON.stringify({content,configRevision})});
        received=res.status;
        if(mode==='invalid'){
            const body=await res.json();
            assert.equal(received,400);
            assert.equal(body.code,'PLUGIN_CONFIG_NOT_ACCEPTED');
            assert.equal(body.configRevision,configRevision);
        }
    } catch(err) { if (!drop) throw err; }
    const stored=(await state.read('FileOperator')).configText;
    console.log('002', {saves,loads,received,stored:stored===content,simulatedActive:active===content});
    const readback=await fetch(origin+'/plugins/'+manifest.name+'/config-status');
    assert.equal(readback.status,200);
    const status=await readback.json();
    if(mode==='restore' || mode==='invalid') {
        assert.equal(saves,1);
        assert.equal(stored,'ALLOWED_DIRECTORIES=');
        assert.equal(status.savedRevision,null);
        assert.equal(status.loadedRevision,null);
        if(mode==='restore'){
            assert.equal(received,500);
            assert.equal(loads,2);
            assert.equal(active,stored);
        } else assert.equal(loads,0);
        return;
    }
    assert.equal(status.savedRevision,configRevision);
    assert.equal(status.loadedRevision,configRevision);
    assert.ok(!JSON.stringify(status).includes(root));
    assert.equal(saves,1);
    assert.equal(loads,1);
    assert.equal(stored,content);
    assert.equal(active,content);
    assert.equal(received,drop?undefined:200);
});

test('001 compare real and linked image roots through admin, paired client and protocol',async t=>{
    const root=temp(t);
    const {createCanvas,loadImage}=require('@napi-rs/canvas');
    const express=require('express'), app=express();
    const admin=path.join(root,'routes/admin');
    fs.mkdirSync(admin,{recursive:true});
    fs.copyFileSync(S+'/routes/admin/emojis.js',admin+'/emojis.js');
    fs.symlinkSync(S+'/modules',root+'/modules','dir');
    const images=root+'/image';
    fs.mkdirSync(images+'/sample',{recursive:true});
    const canvas=createCanvas(4,4);
    canvas.getContext('2d').fillRect(0,0,4,4);
    for(const ext of ['png','jpeg']) fs.writeFileSync(images+'/sample/x.'+ext,canvas.toBuffer('image/'+ext));
    process.env.VCP_EMOJI_LIST_DIR=root+'/lists';
    fs.mkdirSync(root+'/lists');
    fs.writeFileSync(root+'/lists/sample.txt','x.png|x.jpeg');
    const router=require(admin+'/emojis');
    delete process.env.VCP_EMOJI_IMAGE_ROOT;

    const ordinary=router({});
    process.env.VCP_EMOJI_IMAGE_ROOT=root+'/assets';
    let handler=ordinary;
    const approved=router({});
    app.use('/admin_api',(req,res,next)=>handler(req,res,next));
    delete process.env.VCP_EMOJI_IMAGE_ROOT;
    const origin=await listen(t,app);
    const runtime={beginPairedAdmin:async()=>({origin,expiresAt:Date.now()+60000,assertCurrent(){},cookie:'synthetic'})};
    const pairedApps=require(D+'/modules/services/pairedDesktopApps.cjs').createPairedApps({
        runtime:()=>runtime,getCoreAccess:()=>({origin})});
    const ipc=root+'/desktop/ipc';
    fs.mkdirSync(ipc+'/node_modules/electron',{recursive:true});
    fs.writeFileSync(ipc+'/node_modules/electron/index.js','exports.ipcMain={on(){},handle(k,v){this.get=v}}');
    fs.symlinkSync(D+'/modules/utils',root+'/desktop/utils','dir');
    fs.copyFileSync(D+'/modules/ipc/emoticonHandlers.js',ipc+'/emoticonHandlers.js');
    const handlers=require(ipc+'/emoticonHandlers.js');
    let protocol;
    await handlers.initialize({APP_DATA_ROOT_IN_PROJECT:root,pairedApps,protocol:{handle(k,v){protocol=v;}}});
    handlers.setupEmoticonHandlers();
    const getLibrary=require(ipc+'/node_modules/electron').ipcMain.get;
    const entries=await getLibrary();
    assert.equal(entries.length,2);
    async function observe(response,label,status) {
        const bytes=Buffer.from(await response.arrayBuffer());
        const decoded=await loadImage(bytes).then(img=>img.width>0,()=>false);
        console.log('001',label,response.status,response.headers.get('content-type'),bytes.length,decoded);
        assert.equal(response.status,status);
        assert.equal(decoded,status===200);
    }
    for(const linked of [false,true]) {
        if(linked) {
            fs.renameSync(images,root+'/assets');
            fs.symlinkSync(root+'/assets',images,'dir');
            const denied=await pairedApps.request('/emojis/file?path=sample/x.png');
            const url=entries[0].url;
            const response=await protocol({url});
            assert.equal(response.status,404);
            assert.equal(await getLibrary(null,'image-status',url),'表情资源不可用');
            assert.equal(denied.status,404);
            assert.deepEqual(await denied.json(),{success:false,error:'Emoji file not found'});
            handler=approved;
        }
        for(const entry of entries) {
            for(const variant of ['','&variant=thumb&size=64']) {
                const route='/emojis/file?path='+encodeURIComponent('sample/'+entry.filename)+variant;
                const label=[linked,entry.filename,variant].join('/');
                await observe(await fetch(origin+'/admin_api'+route),'admin/'+label,200);
                await observe(await pairedApps.request(route),'paired/'+label,200);
            }
            await observe(await protocol({url:entry.url}),'protocol/'+linked+'/'+entry.filename,200);
        }
    }
    assert.equal(await getLibrary(null,'image-status',entries[0].url),null);
    fs.symlinkSync(images+'/sample/x.png',images+'/sample/linked.png');
    const nested=await pairedApps.request('/emojis/file?path=sample/linked.png');
    assert.equal(nested.status,404);
    assert.deepEqual(await nested.json(),{success:false,error:'Emoji file not found'});
    fs.unlinkSync(images);
    fs.mkdirSync(root+'/other');
    fs.symlinkSync(root+'/other',images,'dir');
    const changed=await pairedApps.request('/emojis/file?path=sample/x.png');
    assert.equal(changed.status,404);
    await changed.body.cancel();
});

test('002 reopened list waits for a queued save even after disconnect', {timeout:10000}, async t=>{
    const root=temp(t);
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=root;
    const state=require(S+'/modules/nativePluginState');
    const mf=JSON.parse(fs.readFileSync(S+'/Plugin/FileOperator/plugin-manifest.json.block'));
    await state.write('FileOperator',{name:mf.name,enabled:false,contract:state.contract(mf),configText:'ALLOWED_DIRECTORIES='});
    const express=require('express'), app=express();
    const entered=Promise.withResolvers(), release=Promise.withResolvers();
    const original=state.write;
    let complete=false, writes=0, disconnect;
    t.mock.method(state,'write',async (...args)=>{
        writes++;
        disconnect();
        await release.promise;
        await original(...args);
        complete=true;
    });
    app.use(express.json(),(req,res,next)=>{
        if(req.method==='POST') disconnect=()=>res.destroy();
        if(req.query.settled==='1') entered.resolve();
        next();
    });
    app.use(require(S+'/routes/admin/plugins')({pluginManager:{plugins:new Map()}}));
    const origin=await listen(t,app);
    const content='ALLOWED_DIRECTORIES='+root;
    try {
        await assert.rejects(fetch(origin+'/plugins/'+mf.name+'/config',{method:'POST',
            headers:{'content-type':'application/json'},body:JSON.stringify({content})}));
        const result=fetch(origin+'/plugins?settled=1');
        await entered.promise;
        // Ordinary navigation remains usable while the editor waits.
        const nav=await fetch(origin+'/plugins');
        await nav.arrayBuffer();
        assert.equal(nav.status,200);
        assert.equal(complete,false);
        release.resolve();
        const res=await result;
        assert.equal(res.headers.get('cache-control'),'no-store');
        const rows=await res.json();
        const item=(rows.plugins||rows).find(row=>row.manifest.name===mf.name);
        assert.equal(item.configEnvContent,content);
        assert.equal(complete,true);
        assert.equal(writes,1);
    } finally { release.resolve(); }
});
