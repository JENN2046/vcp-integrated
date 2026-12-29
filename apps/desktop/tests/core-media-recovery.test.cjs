'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {fileURLToPath} = require('node:url');
const {createHash} = require('node:crypto');
const {CoreSingleClient} = require('../modules/services/nativeSync/coreSingleClient');
const fm = require('../modules/fileManager');
const hash = b => createHash('sha256').update(b).digest('hex');
const topic = {itemType:'agent',itemId:'fixture',topicId:'one'};
const mapping = {local:topic,sharedId:'fixture'};
const sticker = '/images/合成表情包/1.gif';
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
const original = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"></svg>');
const art = {name:'draft.svg',hash:hash(original),size:original.length,type:'image/svg+xml'};
async function setup(t,attachments=[art]) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(require('node:os').tmpdir(),'media-test-')));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    fm.initializeFileManager(path.join(root,'UserData'),path.join(root,'Agents'));
    const downloads = [];
    const message = {id:'test',revision:1,ordinal:1,attachments,
        nativeStickerReferences:[{src:sticker,index:0,file:'1.gif',type:'image/gif'}]};
    const runtime = {root,dir:path.join(root,'.vcp-core'),queue:{revision:()=>1},assertSharedAccess(){},
        async send(route) {
            return route.startsWith('changes?') ? {changes:[],head:1,next:1} : {messages:[structuredClone(message)],seq:1};
        },
        async download(route) {
            downloads.push(route);
            if (route==='blob/'+art.hash) return original;
            if (route==='stickers/test/0') return gif;
            assert.fail('unexpected route');
        },
        storeAttachment:fm.storeFile
    };
    const client = new CoreSingleClient(runtime);
    client.mapping = ()=>mapping;
    client.route = (_,leaf)=>leaf;
    const read = async()=> (await client.history(topic)).history[0];
    const m = await read();
    const source = fileURLToPath(m.attachments[0].src);
    const face = fileURLToPath(m.nativeStickerFiles[0].file);
    return {root,client,source,face,runtime,read,downloads};
}

test('one topic repairs missing and same-size damaged artwork and stickers, including a cold start',async t=>{
    const {client,source,face,read,downloads,runtime} = await setup(t);
    await read();assert.equal(downloads.length,2);
    await fs.unlink(face);
    await fs.writeFile(source,Buffer.alloc(original.length));
    await Promise.all([read(),read()]);
    assert.equal(downloads.length,4);
    assert.deepEqual(await fs.readFile(source),original);
    assert.deepEqual(await fs.readFile(face),gif);
    await fs.writeFile(face,Buffer.alloc(gif.length));
    await fs.unlink(source);
    const next = new CoreSingleClient(runtime);
    next.route = client.route;
    await next.readHistory(mapping);
    assert.equal(downloads.length,6);
    assert.deepEqual(await fs.readFile(face),gif);
    assert.deepEqual(await fs.readFile(source),original);
    assert.equal((await read()).nativeStickerFiles[0].hash,hash(gif));
    assert.equal(downloads.length,6);
});

test('opens are scoped to the cached message, validate bytes, and do not trust renderer paths or corrupt downloads',async t=>{
    const {client,source,face,downloads,runtime} = await setup(t);
    const open=(data={})=>client.checkOpenedAttachment(topic,{messageId:'test',hash:art.hash,...data});
    assert.equal((await open()).repaired,false);
    await assert.rejects(open({messageId:'not-visible'}),/CORE_ATTACHMENT_NOT_FOUND/);
    await assert.rejects(open({hash:'f'.repeat(64)}),/CORE_ATTACHMENT_NOT_FOUND/);
    await assert.rejects(open({sticker:'other',hash:hash(gif)}),/CORE_ATTACHMENT_NOT_FOUND/);
    assert.equal(downloads.length,2);
    await fs.unlink(face);
    assert.equal((await open({sticker,hash:hash(gif)})).repaired,true);
    await fs.unlink(source);
    assert.equal((await open({src:'/unused'})).repaired,true);
    assert.deepEqual(await fs.readFile(source),original);
    await fs.writeFile(source,Buffer.alloc(original.length));
    runtime.download=async()=>Buffer.alloc(original.length,1);
    await assert.rejects(open(),/ATTACHMENT_HASH_MISMATCH/);
    assert.deepEqual(await fs.readFile(source),Buffer.alloc(original.length));
});

test('an aliased local cache entry is never a repair destination',async t=>{
    const {source,root,read}=await setup(t);
    const outside=path.join(root,'untouched');
    await fs.writeFile(outside,'keep');await fs.unlink(source);
    await fs.link(outside,source);
    await assert.rejects(read(),/ATTACHMENT_SOURCE_ALIAS/);
    await assert.rejects(fm.storeFile(original,art.name,'fixture','one',art.type),/Invalid attachment target/);
    assert.equal(await fs.readFile(outside,'utf8'),'keep');
});

test('open waits for recovery and never opens into another topic',async()=>{
    const {createAttachmentInteraction}=await import('../modules/services/nativeSync/attachmentPresentation.mjs');
    let active=topic, resolve;
    const check=createAttachmentInteraction({VCPStateChannels:{get:()=>({get:()=>active})},
        chatAPI:{checkOpenedAttachment:()=>new Promise(r=>{resolve=r;})}});
    const changes=[];
    const open=()=>check({reason:'open',messageId:'test',attachment:art,wrapper:{isConnected:true},refresh:x=>changes.push(x)});
    const first=open();
    resolve({success:true,repaired:true,src:'file:///test.svg'});
    assert.equal(await first,false);assert.equal(changes.length,1);
    const later=open();active={...topic,topicId:'two'};
    resolve({success:true,repaired:true,src:'file:///other.svg'});
    assert.equal(await later,true);assert.equal(changes.length,1);
});

test('an inline native sticker recovers on load error and verifies again before opening',async t=>{
    const {JSDOM}=require('jsdom');
    const {createAttachmentInteraction}=await import('../modules/services/nativeSync/attachmentPresentation.mjs');
    const {createImageHandler}=await import('../modules/renderer/imageHandler.js');
    const {window}=new JSDOM('<main><div></div></main>');
    const handler=createImageHandler(),content=window.document.querySelector('div');
    t.after(()=>{handler.dispose();window.close();});
    const calls=[],views=[];
    window.VCPStateChannels={get:()=>({get:()=>topic})};
    const file='file:///synthetic/face.gif';
    window.chatAPI={checkOpenedAttachment:async input=>{
        calls.push(input);
        return {success:true,src:file,repaired:calls.length===1};
    }};
    handler.initialize({electronAPI:{openImageViewer:x=>views.push(x)},chatMessagesDiv:content.parentNode});
    handler.setContentAndProcessImages(content,'<img src="'+sticker+'">','test',
        [{src:sticker,hash:hash(gif),file}],createAttachmentInteraction(window));
    const img=content.querySelector('img');
    img.dispatchEvent(new window.Event('error'));
    await new Promise(r=>setImmediate(r));
    assert.equal(calls[0].sticker,sticker);
    img.click();await new Promise(r=>setImmediate(r));
    assert.equal(calls.length,2);
    assert.equal(views[0].src,file);
});

test('a missing local file cannot open offline, but an intact one needs no connection',async t=>{
    const {client,runtime,source}=await setup(t);
    runtime.send=async()=>{throw Object.assign(Error('no network'),{code:'NETWORK_UNAVAILABLE'});};
    const open=()=>client.checkOpenedAttachment(topic,{messageId:'test',hash:art.hash});
    assert.equal((await open()).repaired,false);
    await fs.unlink(source);
    await assert.rejects(open(),/ATTACHMENT_BLOB_MISSING/);
});

test('same bytes under two extensions open and repair the selected file only',async t=>{
    const {createAttachmentInteraction}=await import('../modules/services/nativeSync/attachmentPresentation.mjs');
    const files=['sample.py','sample.txt'].map(name=>({...art,name,type:'text/plain'}));
    const {client,read,downloads}=await setup(t,files);
    const [first,second]=(await read()).attachments;
    assert.notEqual(first.src,second.src);
    const refreshed=[];
    const open=createAttachmentInteraction({VCPStateChannels:{get:()=>({get:()=>topic})},
        chatAPI:{checkOpenedAttachment:input=>client.checkOpenedAttachment(topic,input)}});
    const click=()=>open({reason:'open',wrapper:{isConnected:true},messageId:'test',
        attachment:second,refresh:src=>refreshed.push(src)});
    assert.equal(await click(),false);
    assert.deepEqual(refreshed,[]);
    await fs.unlink(fileURLToPath(second.src));
    const count=downloads.length;
    assert.equal(await click(),false);
    assert.deepEqual(refreshed,[second.src]);
    assert.equal(downloads.length,count+1);
    assert.deepEqual(await fs.readFile(fileURLToPath(second.src)),original);
    assert.deepEqual(await fs.readFile(fileURLToPath(first.src)),original);
    for(const name of ['unknown.txt',undefined]){
        await assert.rejects(client.checkOpenedAttachment(topic,{messageId:'test',hash:art.hash,name}),
            /CORE_ATTACHMENT_NOT_FOUND/);
    }
});
