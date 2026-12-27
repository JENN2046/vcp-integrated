import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';
import {JSDOM} from 'jsdom';
import {createContentProcessor} from '../modules/renderer/contentProcessor.js';
import {mountIsolatedHtmlIslands,prepareIsolatedHtmlMarkup,cleanupIsolatedHtmlIslands,sealActiveHtmlRoot} from '../modules/renderer/isolatedHtmlFrame.js';
const require=createRequire(import.meta.url);
const {actualIpcCallback}=require('./helpers/ipc-source-fixture.cjs');
const {createApplicationSenderGuard}=require('../modules/ipc/applicationSender');
const desktop=fileURLToPath(new URL('..',import.meta.url));
const channel='chat:save-html-source';
const handlerFile=path.join(desktop,'modules/ipc/fileDialogHandlers.js');
const source='<!doctype html>\n<html><p>中文 &amp; original</p><script>neverExecute()</script></html>\n';
function sender(page='main.html') {
    const url=pathToFileURL(path.join(desktop,page)).href;
    const wc={isDestroyed:()=>false,getType:()=>'window',getURL:()=>url}; wc.mainFrame={url,detached:false};
    return {sender:wc,senderFrame:wc.mainFrame};
}
function handler({dialog,writeFile=fs.writeFile}) {
    return actualIpcCallback(handlerFile,channel,{
        canSaveHtmlSource:createApplicationSenderGuard({pages:['main.html'],projectRoot:desktop}),Buffer,
        BrowserWindow:{fromWebContents:()=>({})}, dialog:{showSaveDialog:dialog},fs:{writeFile}
    });
}
test('actual native source save handler writes exact UTF-8 only after user-selected destination', async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nest-html-source-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const dest=path.join(dir,'selected.html');
    const save=handler({dialog:async (_owner,options)=>{
        assert.equal(options.defaultPath,'chat-source.html');return {canceled:false,filePath:dest};
    }});
    const receipt=await save(sender(),source);assert.equal(receipt.status,'saved');assert.equal(receipt.filePath,dest);
    assert.equal(await fs.readFile(dest,'utf8'),source);
});
test('native save refuses child and foreign documents, cancel/stale owner/failure are not success',async()=>{
    let dialogs=0,writes=0;
    const save=handler({dialog:async()=>{dialogs++;return {canceled:true};},writeFile:async()=>{writes++;}});
    const sub=sender();sub.senderFrame={url:sub.senderFrame.url};
    for(const event of [sub,sender('modules/text-viewer.html')])assert.equal((await save(event,source)).status,'failed');
    assert.equal((await save(sender(),{path:'/wrong'})).status,'failed');assert.equal(dialogs,0);
    assert.equal((await save(sender(),source)).status,'canceled');assert.equal(writes,0);
    const event=sender();
    assert.equal((await handler({dialog:async()=>{event.sender.mainFrame={url:event.senderFrame.url};return {filePath:'/synthetic/out.html'};},writeFile:async()=>{writes++;}})(event,source)).status,'failed');
    assert.equal(writes,0);
    assert.equal((await handler({dialog:async()=>({filePath:'/synthetic/out.html'}),writeFile:async()=>{throw Error('fixture disk write denied');}})(sender(),source)).status,'failed');
});
test('fenced HTML and raw active cards offer host source export without sandbox widening or synthetic click',async()=>{
    const dom=new JSDOM('<body><div id="chat"><pre><code class="language-html"></code></pre></div></body>');
    const {document}=dom.window;const root=document.querySelector('#chat');root.querySelector('code').textContent=source;
    let saves=0;dom.window.chatAPI={saveHtmlSource:async()=>{saves++;return {status:'saved'};}};
    const messages=[];const processor=createContentProcessor();processor.initializeContentProcessor({chatMessagesDiv:root,messageCommands:{handleSendMessage:text=>messages.push(text)},uiHelper:{}});processor.processRenderedContent(root,{}, {skipMath:true});
    const save=root.querySelector('button[aria-live]');assert.equal(save.textContent,'保存 HTML 源码');save.click();assert.equal(saves,0);
    root.querySelector('.vcp-html-preview-toggle').click();const iframe=root.querySelector('iframe');assert.equal(iframe.getAttribute('sandbox'),'allow-scripts');
    root.querySelector('.vcp-html-preview-toggle').click();
    const raw=document.createElement('section');raw.innerHTML=prepareIsolatedHtmlMarkup('<div><script>console.log("fixture")</script></div>',document);root.append(raw);
    mountIsolatedHtmlIslands(raw);assert.equal(raw.querySelector('button[aria-live]').textContent,'保存预览片段');assert.equal(raw.querySelector('iframe').getAttribute('sandbox'),'allow-scripts');
    processor.processRenderedContent(root,{}, {skipMath:true});raw.querySelector('button[aria-live]').click();assert.equal(saves,0);
    await new Promise(resolve=>setTimeout(resolve,35));assert.deepEqual(messages,[]);
    assert.equal(save.dataset.vcpInteractive,undefined);assert.equal(raw.querySelector('button[aria-live]').dataset.vcpInteractive,undefined);
    const ordinary=document.createElement('button');ordinary.className=save.className;ordinary.dataset.send='合法按钮';root.append(ordinary);processor.processInteractiveButtons(root);ordinary.click();await new Promise(resolve=>setTimeout(resolve,35));assert.deepEqual(messages,['[[点击按钮:合法按钮]]']);
    const slot=raw.querySelector('[data-vcp-isolated-html]'),frame=slot.querySelector('iframe'),ownedSave=slot.querySelector('button');
    for(let i=0;i<3;i++){sealActiveHtmlRoot(raw);mountIsolatedHtmlIslands(raw);assert.equal(slot.querySelector('iframe'),frame);assert.equal(slot.querySelector('button'),ownedSave);assert.equal(raw.querySelectorAll('[data-vcp-isolated-html]').length,1);assert.equal(slot.querySelectorAll('button').length,1);}
    const fake=ownedSave.cloneNode(true);fake.setAttribute('onclick','selfOnly()');slot.append(fake);sealActiveHtmlRoot(raw);mountIsolatedHtmlIslands(raw);
    assert.equal(fake.isConnected,false);assert.equal(slot.querySelector('iframe'),frame);assert.equal(slot.querySelector('button'),ownedSave);
    cleanupIsolatedHtmlIslands(raw);assert.equal(frame.isConnected,false);assert.equal(ownedSave.isConnected,false);processor.dispose();dom.window.close();
});

test('PWA download distinguishes request, unavailable API and thrown launch', async()=>{
    const {saveAttachment}=await import('../../mobile/src/attachmentRead.js');
    const oldURL=globalThis.URL,oldDocument=globalThis.document,oldTimeout=globalThis.setTimeout;
    let clicked=0,released=0;
    try{
        globalThis.document={body:{append(){}},createElement:()=>({download:'',click(){clicked++;},remove(){}})};
        globalThis.setTimeout=fn=>{fn();return 0;};
        globalThis.URL={createObjectURL(){return 'blob:fixture';},revokeObjectURL(){released++;}};
        assert.equal(saveAttachment(new Blob(['fixture']),'source.html').status,'requested');assert.equal(clicked,1);assert.equal(released,1);
        globalThis.URL={};assert.equal(saveAttachment(new Blob(['fixture']),'source.html').status,'unavailable');assert.equal(clicked,1);
        globalThis.URL={createObjectURL(){throw Error('fixture');},revokeObjectURL(){}};
        assert.equal(saveAttachment(new Blob(['fixture']),'source.html').status,'failed');
    }finally{globalThis.URL=oldURL;globalThis.document=oldDocument;globalThis.setTimeout=oldTimeout;}
});

// Optional real Chromium entry test, with all network intercepted; no Core,
// model, production services or actual Electron profile used.
test('Chromium trusted click saves source via host; PWA download writes the selected source bytes', {skip:!process.env.CHROME_BIN,timeout:25000}, async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nest-html-browser-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const browser=await require('puppeteer').launch({executablePath:process.env.CHROME_BIN,headless:true,userDataDir:path.join(dir,'profile'),args:['--disable-background-networking','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']});
    t.after(()=>browser.close());
    const page=await browser.newPage();
    page.setDefaultTimeout(8000);
    const sandboxSource=`<button id="child-download">Download fixture</button><script>
        window.blobProbe={api:typeof URL.createObjectURL};
        document.querySelector('#child-download').onclick=()=>{try{
            const url=URL.createObjectURL(new Blob(['synthetic child bytes'],{type:'text/plain'}));
            window.blobProbe.created=url.startsWith('blob:');
            const a=document.createElement('a');a.href=url;a.download='sandbox-probe.txt';document.body.append(a);a.click();a.remove();
        }catch(error){window.blobProbe.error=String(error);}};
    </script>`;
    const root=path.resolve(desktop,'..');
    await page.setRequestInterception(true);
    page.on('request',async req=>{
        const url=new URL(req.url());
        if(url.hostname!=='fixture.invalid')return req.abort();
        if(url.pathname==='/fixture.html')return req.respond({contentType:'text/html; charset=utf-8',body:`<!doctype html><meta charset="utf-8"><body><div id="chat"><pre><code class="language-html"></code></pre></div><div id="fenced"><pre><code class="language-html"></code></pre></div><div id="raw"></div><button id="download">download</button><script type="module">
            import {createContentProcessor} from '/desktop/modules/renderer/contentProcessor.js';
            import {prepareIsolatedHtmlMarkup,mountIsolatedHtmlIslands} from '/desktop/modules/renderer/isolatedHtmlFrame.js';
            import {saveAttachment} from '/mobile/src/attachmentRead.js';
            const source=${JSON.stringify(source).replace(/</g,'\\u003c')};
            document.querySelector('code').textContent=source;
            window.calls=[]; window.chatMessages=[]; window.nextReceipt={status:'saved'};
            window.chatAPI={saveHtmlSource:async text=>{window.calls.push(text);return window.nextReceipt;}};
            const processor=createContentProcessor();
            const chat=document.querySelector('#chat');
            processor.initializeContentProcessor({chatMessagesDiv:chat,messageCommands:{handleSendMessage:text=>window.chatMessages.push(text)},uiHelper:{}});
            const ordinary=document.createElement('button');ordinary.className='vcp-code-copy-button';ordinary.dataset.send='合法按钮';ordinary.id='legit';ordinary.textContent='合法按钮';chat.append(ordinary);
            processor.processRenderedContent(chat,{}, {skipMath:true});
            const probe=${JSON.stringify(sandboxSource).replace(/</g,'\\u003c')};
            document.querySelector('#fenced code').textContent=probe;
            processor.processRenderedContent(document.querySelector('#fenced'),{}, {skipMath:true});
            const raw=document.querySelector('#raw');raw.innerHTML=prepareIsolatedHtmlMarkup(probe,document);mountIsolatedHtmlIslands(raw);processor.processRenderedContent(raw,{}, {skipMath:true});
            document.querySelector('#download').onclick=()=>{window.downloadReceipt=saveAttachment(new Blob([source],{type:'text/html;charset=utf-8'}),'fixture.html');};
        </script></body>`});
        // Only the explicit fixture module tree; never serve project data or credentials.
        if(!/^\/(?:desktop\/(?:modules\/renderer\/|node_modules\/css-tree\/dist\/)|mobile\/src\/attachmentRead\.js$)/.test(url.pathname))return req.abort();
        try{return await req.respond({contentType:'text/javascript',body:await fs.readFile(path.join(root,url.pathname))});}catch{return req.abort();}
    });
    await page.goto('https://fixture.invalid/fixture.html');
    await page.waitForSelector('#chat button[aria-live]');
    const button='#chat button[aria-live]';
    await page.$eval(button,el=>el.click());assert.deepEqual(await page.evaluate(()=>window.calls),[]);
    await page.click(button);await page.waitForFunction(sel=>document.querySelector(sel).textContent==='已保存',{},button);
    assert.deepEqual(await page.evaluate(()=>window.calls),[source]);
    await page.evaluate(()=>window.nextReceipt={status:'canceled'});await page.click(button);await page.waitForFunction(sel=>document.querySelector(sel).textContent.includes('已取消'),{},button);
    await page.evaluate(()=>window.nextReceipt={status:'failed',error:'fixture failure'});await page.click(button);await page.waitForFunction(sel=>document.querySelector(sel).textContent.includes('保存失败'),{},button);
    const rawSave='#raw button[aria-live]';
    for(const [receipt,expected] of [[{status:'saved'},'已保存'],[{status:'canceled'},'已取消'],[{status:'failed'},'保存失败']]){
        await page.evaluate(receipt=>window.nextReceipt=receipt,receipt);await page.click(rawSave);await page.waitForFunction((sel,expected)=>document.querySelector(sel).textContent.includes(expected),{},rawSave,expected);
    }
    await page.evaluate(()=>window.chatAPI={});await page.click(button);await page.waitForFunction(sel=>document.querySelector(sel).textContent.includes('不支持保存'),{},button);
    await page.click(rawSave);await page.waitForFunction(sel=>document.querySelector(sel).textContent.includes('不支持保存'),{},rawSave);
    await page.$eval(rawSave,el=>el.click());
    await new Promise(resolve=>setTimeout(resolve,50));assert.deepEqual(await page.evaluate(()=>window.chatMessages),[]);
    await page.click('#legit');await page.waitForFunction(()=>window.chatMessages.length===1);
    assert.deepEqual(await page.evaluate(()=>window.chatMessages),['[[点击按钮:合法按钮]]']);
    const client=await page.createCDPSession();await client.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir});
    // The two actual app preview paths both create Blob URLs normally in
    // this Chromium build, but sandbox still forbids download. This does not
    // reproduce a user's unidentified client-side TypeError.
    await page.click('#fenced .vcp-html-preview-toggle');
    await new Promise(resolve=>setTimeout(resolve,250)); // wait for preview/code layout handoff
    for(const selector of ['#fenced iframe','#raw iframe']){
        const iframe=await page.waitForSelector(selector);assert.equal(await iframe.evaluate(el=>el.getAttribute('sandbox')),'allow-scripts');
        const frame=await iframe.contentFrame();await frame.waitForFunction(()=>window.blobProbe?.api==='function');
        await frame.click('#child-download');await frame.waitForFunction(()=>window.blobProbe.created===true);
        assert.equal(await frame.evaluate(()=>window.blobProbe.error),undefined);
    }
    await new Promise(resolve=>setTimeout(resolve,400));
    assert.equal((await fs.readdir(dir)).some(name=>name.startsWith('sandbox-probe')),false);
    await page.click('#download');assert.equal(await page.evaluate(()=>window.downloadReceipt.status),'requested');
    const file=path.join(dir,'fixture.html');
    for(let n=0;n<50;n++){if(await fs.readFile(file,'utf8').then(x=>x===source,()=>false))break;await new Promise(resolve=>setTimeout(resolve,100));}
    assert.equal(await fs.readFile(file,'utf8'),source);
    await page.evaluate(()=>URL.createObjectURL=undefined);await page.click('#download');assert.equal(await page.evaluate(()=>window.downloadReceipt.status),'unavailable');
});
