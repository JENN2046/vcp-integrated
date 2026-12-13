'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createServer}=require('node:http');
const {once}=require('node:events');
const fs=require('node:fs/promises');
const path=require('node:path');
const {BOX,host,localProvider,coreFixture}=require('./fixtures/coreSingleHarness.cjs');
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn,label,limit=12000){
    for(const start=Date.now();Date.now()-start<limit;){
        if(await fn())return;
        await pause(40);
    }
    throw Error('TIMEOUT '+label);
}

for (const variant of ['resume','navigate','revoked','privacy','tab-switch']) test('real MV3 continuity / '+variant,
    {skip:!process.env.VCP_TEST_MV3,timeout:55000},async t=>{
    assert.ok(process.env.VCP_TEST_SERVER);
    const provider=await localProvider(t);
    const {chat,pluginManager}=host(provider);
    const bridgeDir=BOX+'/Plugin/ChromeBridge';
    const bridge=require(bridgeDir+'/ChromeBridge');
    bridge.initialize({});
    pluginManager.plugins.set('ChromeBridge',{name:'ChromeBridge',pluginType:'hybridservice',communication:{protocol:'direct'}});
    pluginManager.serviceModules.set('ChromeBridge',{module:bridge});
    const f=await coreFixture(t,chat,{continuity:true});
    const config={name:'Browser fixture',model:'synthetic',systemPrompt:'Isolated test.'};
    const topic=await f.define({config});
    const {route,descriptor}=topic;
    const pwa=variant==='resume'&&process.env.VCP_TEST_MV3&&await require('./fixtures/continuityClient.cjs').openObserver(t,f,topic);
    const phone=await f.mobile();
    const desktop=await f.desktop('observer');
    const hub=require(BOX+'/WebSocketServer');
    const Ws=require(BOX+'/node_modules/ws');
    const server=createServer();
    hub.setPluginManager(pluginManager);
    hub.initialize(server,{vcpKey:'synthetic-bridge-only'});
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const sent=[],drops=[],observations=[],returned=[];
    let swapPage,swapped,revoked=false;
    const proxy=createServer((_req,res)=>{
        res.writeHead(200,{'content-type':'text/html'});
        res.end('<main>UNIQUE-READBACK-TEST <button id="confirm" onclick="window.clickCount=(window.clickCount||0)+1">Confirm once</button></main>');
    });
    const proxyWs=new Ws.WebSocketServer({server:proxy});
    proxyWs.on('connection',(browser,req)=>{
        const upstream=new Ws('ws://127.0.0.1:'+server.address().port+req.url);
        const queue=[];
        upstream.on('open',()=>queue.forEach(raw=>upstream.send(raw)));
        upstream.on('message',raw=>{
            const m=JSON.parse(raw);
            if(m.type==='command')sent.push(m.data.command);
            if(browser.readyState===1)browser.send(raw.toString());
        });
        browser.on('message',raw=>{
            const msg=JSON.parse(raw);
            if(msg.type==='bridgeReadResult'&&msg.data.status==='success')returned.push(msg.data.requestId);
            if(msg.type==='command_result'){
                drops.push(msg.data.status);
                if(variant==='revoked'){
                    revoked=true;
                    f.core.runner.resolveAcceptedTopic=()=>null;
                }
                if(variant==='navigate')swapped=swapPage().catch(()=>false);
                upstream.terminate();
                browser.terminate();
                return;
            }
            if(msg.type==='bridgeReceipt')observations.push(msg.data.status);
            if(upstream.readyState===1)upstream.send(raw.toString());
            else queue.push(raw.toString());
        });
        browser.on('close',()=>upstream.terminate());
        upstream.on('error',()=>browser.terminate());
    });
    proxy.listen(0,'127.0.0.1');await once(proxy,'listening');
    const port=proxy.address().port;
    const extension=bridgeDir+'/VCPChrome';
    await fs.writeFile(extension+'/managed-runtime-config.json',JSON.stringify({
        managedRuntime:true,managedToken:'synthetic-extension',serverUrl:'ws://127.0.0.1:'+port,vcpKey:'synthetic-bridge-only'
    }),{flag:'wx'});
    t.after(()=>fs.unlink(extension+'/managed-runtime-config.json'));
    if(variant==='privacy'){
        const controller=extension+'/continuity-test.html';
        await fs.writeFile(controller,'<!doctype html><title>Privacy control</title>',{flag:'wx'});
        t.after(()=>fs.unlink(controller));
    }
    let browser;
    const launch=async()=>require(BOX+'/node_modules/puppeteer').launch({
        executablePath:process.env.CHROME_BIN,headless:true,userDataDir:path.join(f.root,'browser'),
        enableExtensions:[extension],pipe:true,
        args:['--disable-background-networking','--no-first-run','--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    });
    try{
        browser=await launch();
        const page=(await browser.pages())[0]||await browser.newPage();
        await page.goto('http://127.0.0.1:'+port+'/');
        await page.bringToFront();
        swapPage=async()=>{
            await page.goto('data:text/html,<main>different document</main>',{waitUntil:'domcontentloaded',timeout:4000});
            return page.url().startsWith('data:');
        };
        await until(async()=> (await bridge.selectChromeClient({browserTarget:'user'},{allowAutoCreate:false}))?.capabilities.includes('receipt-v1'),'MV3 hello');
        let privacy,worker;
        if(variant==='privacy'||variant==='tab-switch'){
            const target=await browser.waitForTarget(target=>target.type()==='service_worker');
            worker=await target.worker();
            if(variant==='privacy'){
                const settings=await browser.newPage();
                await settings.goto(new URL('continuity-test.html',target.url()).href);
                await page.bringToFront();
                privacy=async value=>settings.evaluate(redactSensitiveDom=>chrome.runtime.sendMessage({
                    type:'PRIVACY_SETTINGS_CHANGED',redactSensitiveDom
                }),value);
                assert.equal((await privacy(false)).redactSensitiveDom,false);
                // Hold the real extension at the content -> background boundary.
                await worker.evaluate(()=>{
                    const publish=receiptContinuity.publish;
                    receiptContinuity.publish=async(...args)=>{
                        globalThis.waitingForPrivacy=true;
                        await new Promise(resolve=>{globalThis.resumePublish=resolve;});
                        return publish(...args);
                    };
                });
            }else{
                // Switch real tabs while the document check is returning.
                await worker.evaluate(()=>{
                    const send=chrome.tabs.sendMessage.bind(chrome.tabs);
                    chrome.tabs.sendMessage=async(id,message,...args)=>{
                        const answer=await send(id,message,...args);
                        if(message.type==='VCP_RECEIPT_DOCUMENT'){
                            const tab=await chrome.tabs.create({active:true,url:'about:blank'});
                            const [active]=await chrome.tabs.query({active:true,currentWindow:true});
                            globalThis.switched=tab.id!==id&&active.id===tab.id;
                        }
                        return answer;
                    };
                });
            }
        }
        let command='get_page_info', calls=0;
        provider.setReply((body,res)=>{
            const text=JSON.stringify(body.messages);
            const content=command==='get_page_info'&&text.includes('UNIQUE-READBACK-TEST')?'Recovered original read.':
                ['<<<[TOOL_REQUEST]>>>','tool_name:「始」ChromeBridge「末」,','command:「始」'+command+'「末」,',
                    'target:「始」#confirm「末」,','browserTarget:「始」user「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
            if(++calls>4)return res.writeHead(500).end();
            res.end(JSON.stringify({model:body.model,choices:[{message:{content},finish_reason:'stop'}]}));
        });
        const send=requestId=>phone.call(route+'/send',{requestId,text:'isolated browser task'},202);
        const state=id=>f.core.store.work(id)?.status;
        const first=await send('browser-read-1');
        if(variant==='privacy'){
            await until(()=>worker.evaluate(()=>globalThis.waitingForPrivacy),'pending unredacted result');
            assert.equal((await privacy(true)).redactSensitiveDom,true);
            await worker.evaluate(()=>globalThis.resumePublish());
        }
        if(variant==='revoked'){
            await until(()=>revoked&&observations.length===1,'late revoked notice');
            assert.equal(calls,1);
            assert.equal(f.core.store.db.prepare('SELECT status FROM core_invocation_observations').get().status,null);
            await until(()=>state(first.id)==='review_required','revoked read was fenced');
            assert.ok(f.core.store.unresolved(first.id));
            return;
        }
        await until(()=>state(first.id)==='completed'||state(first.id)==='review_required','read recovery');
        if(variant==='privacy'||variant==='tab-switch'){
            if(variant==='tab-switch')assert.equal(await worker.evaluate(()=>globalThis.switched),true);
            console.log('MV3_RACE',JSON.stringify({variant,reads:sent.length,recovered:returned.length,calls,status:state(first.id)}));
            assert.equal(returned.length,0);
            assert.equal(calls,1);
            assert.equal(state(first.id),'review_required');
            assert.deepEqual(sent,['get_page_info']);
            return;
        }
        if(variant==='navigate'){
            assert.ok(await swapped,'the active document really changed');
            assert.equal(state(first.id),'review_required');
            assert.equal(calls,1);
            assert.deepEqual(sent,['get_page_info']);
            assert.ok(f.core.store.unresolved(first.id));
            return;
        }
        assert.equal(state(first.id),'completed');
        assert.equal(calls,2);
        assert.deepEqual(sent,['get_page_info']);
        assert.deepEqual(drops,['success']);
        const work=async id=>(await phone.call(route+'/works')).works.find(w=>w.id===id);
        assert.equal((await work(first.id)).continuity.observations[0].recovered,true);
        await pwa?.expect(first.id,'已找回原页面读取结果');
        command='click';
        const second=await send('browser-click-1');
        await until(()=>state(second.id)==='review_required','unknown action');
        assert.equal(await page.evaluate(()=>window.clickCount),1);
        const serviceWorker=await (await browser.waitForTarget(target=>target.type()==='service_worker')).worker();
        const persisted=await serviceWorker.evaluate(async()=>{
            const names=(await chrome.storage.local.getKeys()).filter(k=>k.startsWith('vcp.bridge.receipt.'));
            const rows=Object.values(await chrome.storage.local.get(names));
            return rows.map(row=>Object.keys(row).sort());
        });
        assert.deepEqual(persisted,[['expires','scope','status','ticket']]);
        await browser.close();
        browser=await launch();
        await until(()=>observations.length===2,'late transport receipt');
        await pwa?.expect(second.id,'已收到浏览器回执');
        assert.equal((await work(second.id)).tools[0].status,'unknown');
        assert.equal((await work(second.id)).continuity.observations[0].receipt,'returned');
        assert.deepEqual(sent,['get_page_info','click']);
        assert.equal(calls,3);
        assert.equal((await desktop.runtime.getExecutionStatus(descriptor)).executions[0].canAbandon,false);
        await desktop.close();
        await f.restart();
        assert.equal((await work(second.id)).continuity.observations[0].receipt,'returned');
        assert.equal(state(second.id),'review_required');
        const confirmation={requestId:'fixture-reviewed-action',confirmed:true,evidenceVersion:(await work(second.id)).recovery.evidenceVersion};
        const release=()=>phone.call(route+'/works/'+second.id+'/release',confirmation);
        assert.deepEqual(await release(),await release());
        const released=await work(second.id);
        assert.equal(released.status,'review_released');
        assert.equal(released.continuity,undefined);
        assert.equal(released.tools[0].status,'unknown');
        assert.equal(f.core.runner.continuity.observations(second.id)[0].receipt,'returned');
        assert.equal(calls,3);
    }finally{
        await browser?.close();bridge.shutdown();await hub.shutdown();
        proxyWs.close();proxy.closeAllConnections();server.closeAllConnections();
        await Promise.all([server,proxy].map(s=>new Promise(r=>s.close(r))));
    }
});
