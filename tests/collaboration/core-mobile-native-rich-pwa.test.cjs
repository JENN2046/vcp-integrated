'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const {createHash,X509Certificate} = require('node:crypto');
const {BOX,coreFixture} = require('../native/fixtures/coreSingleHarness.cjs');

test('PWA inherits native compiler rich presentation without granting model content browser authority', {timeout:45000}, async t => {
    const f=await coreFixture(t,{config:{},executeTurn(){throw Error('History rendering must not run a model');}},{jevService:null});
    const topic=await f.define({ownerId:'RichFixture',topicId:'rich',name:'Rich fixture'});
    const origin=f.core.topic(f.core.local.actor,'personal',topic.key,'read');
    f.core.store.ensureConversation(origin);
    const source=[
        '# 原生富渲染',
        '',
        '**粗体** 与 ~~删除线~~',
        '',
        '| 项目 | 结果 |',
        '| --- | --- |',
        '| Markdown | 正常 |',
        '',
        '```js',
        'const sample = "<script>literal</script>";',
        '```',
        '',
        '公式 \\(x^2+1\\)',
        '',
        '<button data-send="请查看日历">准备指令</button>',
        '',
        '<video src="https://manual-media.invalid/sample.mp4" autoplay></video>',
        '',
        '```html',
        '<strong>安全静态预览</strong><script>window.__richExecuted=true</script>',
        '```',
        '',
        '<div class="fixture-card"><style>.fixture-card{background-color:rgb(24, 70, 100);color:white;padding:12px;border-radius:12px;display:grid;gap:8px}.fixture-card strong{font-size:20px}</style><strong>静态原生卡片</strong><span style="color:rgb(255, 200, 20)">卡片说明</span></div>',
        '',
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40" width="120" height="40"><rect width="120" height="40" rx="5" fill="#277a6c"/><text x="10" y="24" fill="white">SVG</text></svg>',
        '',
        '```mermaid',
        'flowchart LR',
        ' A[Input] --> B[Output]',
        '```',
        '',
        '<div><strong>静态部分</strong><script>window.__richExecuted=true;fetch("/mobile/api/rich-forbidden")</script><button data-send="forbidden" onclick="window.__richExecuted=true">不得触发发送</button></div>',
        '<a href="javascript:window.__richExecuted=true">禁止脚本链接</a>',
        '<a href="/mobile/api/rich-forbidden">禁止内部链接</a>',
        '![禁止自动网络资源](https://rich-forbidden.invalid/asset.png)',
        '<span style="background-image:url(https://rich-forbidden.invalid/css.png);position:fixed;z-index:999999">安全样式</span>',
        '',
        '[[VCP调用结果信息汇总:',
        '- 工具名称: Fixture',
        '- 执行状态: success',
        '- 返回内容: **原生结果格式** <script>window.__richExecuted=true</script>',
        'VCP调用结果结束]]'
    ].join('\n');
    const narrowCard = '<div style="width:680px;min-width:620px;padding:76px;margin:8px 90px;white-space:nowrap;display:grid;grid-template-columns:400px 400px">'
        + '<p>' + 'Unbroken'.repeat(35) + '</p><p>窄屏富文本</p></div>';
    f.core.store.insertMessage({id:'rich-fixture',key:topic.key,role:'assistant',content:source+'\n\n'+narrowCard});
    const chartMessage='native-chart-fixture';
    const chartFence=['```vcp-chart','id: fixture-chart','height: 240','title: Sandbox chart','```'].join('\n');
    f.core.store.insertMessage({id:chartMessage,key:topic.key,role:'assistant',content:chartFence});
    const wrongChartMessage='wrong-chart-fixture';
    f.core.store.insertMessage({id:wrongChartMessage,key:topic.key,role:'assistant',
        content:['```vcp-chart','id: other-chart','```'].join('\n')});
    const {readCoreContext}=require('../../apps/desktop/modules/services/nativeSync/coreContextNode');
    const fixtureManifest=id=>({id,name:'Native fixture',libraries:['anime'],owner:{agentId:'RichFixture',topicId:id==='fixture-chart'?'rich':'different-topic'}});
    const requests=[];
    f.core.desktopContext.announce(f.core.local.actor,'a'.repeat(64));
    f.core.desktopContext.toolHost={bindDistributedTool(name,hash){
        assert.equal(name,'internal_core_context');
        assert.equal(hash,'a'.repeat(64));
        return async request=>{
            requests.push(request.chart.id);
            return readCoreContext(request,{chartService:{
                readManifest:async id=>fixtureManifest(id),
                readSources:async id=>({
                    manifest:fixtureManifest(id),template:'<button id="raise">Add</button><output id="result"></output>',
                    style:'output { display:block }',
                    data:{value:3}, runtime:`let isolated;try{parent.document;isolated=false;}catch{isolated=true;}
                      let count=data.value;return {mount(){const root=document.querySelector('#vcp-chart-root');
                      const out=root.querySelector('#result');out.textContent=isolated+':'+count;
                      root.querySelector('#raise').addEventListener('click',()=>{out.textContent=isolated+':'+(++count);});
                      fetch('https://rich-forbidden.invalid/chart').catch(()=>{});}};`
                })
            }});
        };
    }};
    const editableId='plain-user-edit-fixture';
    f.core.store.insertMessage({id:editableId,key:topic.key,role:'user',content:'旧正文'});
    const workId = '06283ad8-45bf-47b6-9a67-b8671bd08fb9';
    const replyId = 'reply_' + workId;
    const taskId = 'aa-delegation-1796206135029-a43dc454';
    const wrongTaskId = 'aa-delegation-1796206135030-a43dc455';
    const marker = id => '{{VCP_ASYNC_RESULT::AgentAssistant::'+id+'}}';
    const archivedReply = '报告 '+marker(taskId)+'\n\n另一个任务 '+marker(wrongTaskId);
    f.core.store.insertMessage({id:replyId,key:topic.key,role:'assistant',content:archivedReply});
    // Exercise the real mobile read routes with an isolated immutable archive fixture.
    const db = f.core.store.db;
    const addWork = db.prepare(`INSERT INTO works (id,conversation_id,principal,request_id,status,admitted_seq,reply_message_id,frozen_config_json,created_at)
        VALUES (?,?,'fixture',?,'completed',?,?, '{}',0)`);
    addWork.run(workId,topic.key,workId,0,replyId);
    for (let i=1;i<=100;i++) addWork.run('filler-'+i,topic.key,'filler-'+i,i,null);
    const archiveReads = [];
    f.core.runner.agentAssistant.list = async work => work.id === workId ? [{id:taskId,revision:1,state:'completed'}] : [];
    f.core.runner.agentAssistant.result = (work,id) => {
        assert.equal(work.id,workId);
        assert.equal(id,taskId);
        archiveReads.push(id);
        return {id,revision:1,state:'completed',content:'Verified AA report from historical reply.'};
    };
    const spki=createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser=await require(BOX+'/node_modules/puppeteer').launch({
        executablePath:process.env.CHROME_BIN||'/opt/google/chrome/chrome',headless:true,
        userDataDir:path.join(f.root,'rich-browser'),
        args:['--ignore-certificate-errors-spki-list='+spki,'--disable-background-networking','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    });
    try {
        const page=await browser.newPage(), errors=[], forbidden=[], violations=[];
        page.on('pageerror',error=>errors.push(error.message));
        page.on('request',request=>{if(/rich-forbidden|manual-media.invalid/.test(request.url()))forbidden.push(request.url());});
        page.on('console',msg=>{if(msg.type()==='error')violations.push(msg.text().slice(0,200));});
        await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true,deviceScaleFactor:1});
        page.setDefaultTimeout(15000);
        const code=f.core.remote.sessions.createCode(['shared:personal:read','shared:personal:execute']).pairingCode;
        const response=await page.goto(f.endpoint+'/mobile/#pair='+code,{waitUntil:'domcontentloaded'});
        assert.match(response.headers()['content-security-policy'],/default-src 'self'/);
        assert.doesNotMatch(response.headers()['content-security-policy'],/unsafe-inline|unsafe-eval/);
        await page.waitForFunction(async()=>{
            const registration=await navigator.serviceWorker.getRegistration('/mobile/');
            return registration?.active?.scriptURL.endsWith('/mobile/sw.js')
                && (await caches.keys()).includes('vcp-mobile-shell-native-rich-r9');
        });
        await page.waitForSelector('#pair-submit:not([disabled])');
        await page.$eval('#pair-submit',button=>button.click());
        await page.waitForSelector('#topic-select');
        await page.select('#topic-select',topic.key);
        const selector='[data-message-id="rich-fixture"] .native-rich-message';
        await page.waitForSelector(selector);
        await page.waitForSelector(selector+' table');
        assert.equal(await page.$eval(selector+' th',n=>n.textContent),'项目');
        assert.equal(await page.$eval(selector+' pre code',n=>n.textContent.includes('<script>literal</script>')),true);
        const chart='[data-message-id="'+chartMessage+'"] .native-chart-slot';
        await page.waitForSelector(chart+' button');
        assert.equal(await page.$eval(chart,e=>e.querySelectorAll('iframe').length),0);
        await page.$eval(chart+' button',e=>e.click());
        await page.waitForSelector(chart+' iframe');
        const sandbox=await (await page.$(chart+' iframe')).contentFrame();
        // An offscreen iframe can have animation frames paused in headless Chrome.
        await sandbox.waitForFunction(()=>document.querySelector('#result')?.textContent==='true:3', { polling: 50 });
        await sandbox.click('#raise');
        await sandbox.waitForFunction(()=>document.querySelector('#result')?.textContent==='true:4', { polling: 50 });
        assert.equal(await page.$eval(chart+' iframe',e=>e.getAttribute('sandbox')),'allow-scripts');
        const pathPrefix='/mobile/api'+topic.route+'/messages/';
        const blocked=await page.evaluate(async (prefix,id)=>[
            (await fetch(prefix+id+'/charts/other-chart')).status,
            (await fetch(prefix+'wrong-chart-fixture/charts/other-chart')).status
        ],pathPrefix,chartMessage);
        assert.deepEqual(blocked,[409,409]);
        assert.deepEqual(requests,['fixture-chart','other-chart']);
        await page.$eval(chart+' button',e=>e.click());
        await page.waitForFunction(s=>!document.querySelector(s+' iframe'),{},chart);
        const permissions=await page.createCDPSession();
        await permissions.send('Browser.grantPermissions',{origin:f.endpoint,permissions:['clipboardReadWrite','clipboardSanitizedWrite']});
        await page.bringToFront();
        const codeText=await page.$eval(selector+' pre code',node=>node.textContent);
        await page.click(selector+' .native-rich-copy-code');
        await page.waitForFunction(s=>document.querySelector(s+' .native-rich-copy-code')?.textContent!=='复制代码',{},selector);
        assert.equal(await page.$eval(selector+' .native-rich-copy-code',node=>node.textContent),'已复制代码');
        assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),codeText);
        await page.waitForSelector(selector+' pre code.hljs .hljs-keyword');
        const action=selector+' .native-rich-prepare-action';
        await page.click(action);
        assert.equal(await page.$eval('#message-text',el=>el.value),'[[点击按钮:请查看日历]]');
        await page.$eval('#message-text',el=>{el.value='已有草稿';el.dispatchEvent(new Event('input',{bubbles:true}));});
        await page.click(action);
        assert.equal(await page.$eval('#message-text',el=>el.value),'已有草稿');
        assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,101);
        const preview=selector+' .native-rich-html-preview';
        await page.click(preview);
        assert.equal(await page.$eval(selector+' .native-rich-html-preview-content strong',el=>el.textContent),'安全静态预览');
        await page.click(preview);
        assert.equal(await page.$eval(selector+' .native-rich-html-preview-content',el=>el.hidden),true);
        assert.equal(await page.$eval(selector+' a[href*="manual-media.invalid"]',el=>el.textContent),'打开视频');
        await page.waitForSelector(selector+' .katex');
        await page.waitForFunction(s=>[...document.querySelectorAll(s+' img.native-rich-diagram')].filter(img=>img.complete&&img.naturalWidth>0).length>=2,{},selector);
        const actual=await page.$eval(selector,root=>{
            const card=[...root.querySelectorAll('strong')].find(x=>x.textContent==='静态原生卡片')?.parentElement;
            const bad=[...root.querySelectorAll('a')].filter(a=>a.hasAttribute('href')&&!a.href.includes('manual-media.invalid'));
            const math=root.querySelector('.katex .strut');
            const caption=[...root.querySelectorAll('span')].find(x=>x.textContent==='卡片说明');
            const wide=[...root.querySelectorAll('.native-rich-grid')].at(-1);
            return {cardBackground:card&&getComputedStyle(card).backgroundColor,cardPadding:card&&getComputedStyle(card).padding,
                widePadding:['paddingTop','paddingRight','paddingBottom','paddingLeft'].map(side=>parseFloat(getComputedStyle(wide)[side])),
                wideWithin:wide.getBoundingClientRect().right<=root.getBoundingClientRect().right+1,
                wideWrap:wide.firstElementChild.getBoundingClientRect().height>40,
                wideNoOverflow:wide.scrollWidth<=wide.clientWidth+1,
                inlineColor:caption&&getComputedStyle(caption).color,
                mathMetric:math?.style.height,mathHeight:math?.getBoundingClientRect().height,
                unsafeLinks:bad.map(a=>a.getAttribute('href')),active:root.querySelectorAll('script,iframe,form,input,button:not(.native-rich-copy-code,.native-rich-html-preview,.native-rich-prepare-action),[onclick],[data-send],[id]').length,
                executed:!!window.__richExecuted,styleLeak:getComputedStyle(document.body).position,
                tool:!!root.querySelector('details.native-rich-tool'),viewport:document.documentElement.scrollWidth};
        });
        assert.equal(actual.cardBackground,'rgb(24, 70, 100)');
        assert.equal(actual.cardPadding,'12px');
        assert.equal(actual.inlineColor,'rgb(255, 200, 20)');
        assert.ok(actual.widePadding.every(value=>value>0&&value<=16));
        assert.equal(actual.wideWithin,true);
        assert.equal(actual.wideWrap,true);
        assert.equal(actual.wideNoOverflow,true);
        assert.match(actual.mathMetric,/em$/);
        assert.ok(actual.mathHeight>1,'formula metrics applied under strict CSP');
        assert.equal(actual.active,0);
        assert.equal(actual.executed,false);
        assert.equal(actual.tool,true);
        await page.click(selector+' .native-rich-tool > summary');
        await page.waitForFunction(s=>document.querySelector(s+' .native-rich-tool strong')?.textContent==='原生结果格式',{},selector);
        assert.equal(await page.$eval(selector+' .native-rich-tool',el=>el.querySelectorAll('script,[onclick],[data-send]').length),0);
        assert.equal(await page.evaluate(()=>!!window.__richExecuted),false);
        assert.deepEqual(actual.unsafeLinks,[]);
        assert.equal(actual.styleLeak,'static');
        assert.ok(actual.viewport<=390);
        assert.deepEqual(forbidden,[]);
        assert.deepEqual(errors,[]);
        t.diagnostic('console diagnostics: '+JSON.stringify(violations.slice(0,8)));
        const evidence=process.env.VCP_MOBILE_UI_EVIDENCE;
        if(evidence){await fs.mkdir(evidence,{recursive:true});await page.screenshot({path:path.join(evidence,'native-rich-390.png')});}
        await page.reload({waitUntil:'domcontentloaded'});
        await page.waitForSelector(selector+' table');
        const reportButton='[data-message-id="'+replyId+'"] .native-sync-aa-report-link';
        await page.waitForSelector(reportButton);
        const buttons=await page.$$(reportButton);
        assert.equal(buttons.length,2);
        await buttons[1].click();
        await page.waitForFunction(()=>document.querySelector('#conversation-work')?.innerText.includes('报告暂不可核对'));
        assert.deepEqual(archiveReads,[]);
        await page.click('#conversation-work button[aria-label="返回聊天"]');
        await page.click(reportButton);
        await page.waitForFunction(()=>document.querySelector('#conversation-work')?.innerText.includes('Verified AA report from historical reply.'));
        assert.deepEqual(archiveReads,[taskId]);
        assert.equal(f.core.store.snapshot(topic.key,Number.MAX_SAFE_INTEGER,20).find(m=>m.id===replyId).content,archivedReply);
        assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,101);
        await page.click('#conversation-work button[aria-label="返回聊天"]');
        const original='[data-message-id="'+editableId+'"]';
        const openEditor=()=>page.click(original+' .message-edit-action');
        const replaceText=text=>page.$eval('#message-edit-text',(el,text)=>{
            el.value=text;
            el.dispatchEvent(new Event('input',{bubbles:true}));
        },text);
        await openEditor();
        await page.waitForSelector('dialog[open] #message-edit-text');
        await replaceText('手机修改后的正文');
        await page.click('#message-edit-submit');
        await page.waitForFunction(selector=>document.querySelector(selector)?.innerText.includes('手机修改后的正文'),{},original);
        await openEditor();
        await page.waitForSelector('dialog[open] #message-edit-text');
        await replaceText('过期修改');
        f.core.store.mutateMessage(topic.key,'fixture-desktop','desktop-edit-test',editableId,{revision:2,text:'桌面先修改',delete:false});
        await page.click('#message-edit-submit');
        await page.waitForFunction(()=>document.querySelector('dialog[open] [role=alert]')?.textContent.includes('其他设备变更'));
        await page.$eval('dialog[open]',dialog=>[...dialog.querySelectorAll('button')].find(x=>x.textContent==='关闭').click());
        await page.waitForFunction(selector=>document.querySelector(selector)?.innerText.includes('桌面先修改'),{},original);
        await openEditor();
        await page.$eval('dialog[open]',dialog=>[...dialog.querySelectorAll('button')].find(x=>x.textContent==='删除消息…').click());
        assert.ok(await page.$(original),'preparing deletion keeps the original visible');
        await page.click('#message-edit-submit');
        await page.waitForSelector(original,{hidden:true});
        assert.equal(db.prepare('SELECT deleted FROM messages WHERE id=?').get(editableId).deleted,1);
        assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,101);
    }finally{await browser.close();}
});

test('PWA uses existing group Work, Flowlock and compaction controls', {timeout:45000}, async t => {
    const {host, localProvider, wait} = require('../native/fixtures/coreSingleHarness.cjs');
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const group = await f.define({ ownerType: 'group', ownerId: 'controls', name: 'Controls', config: {
        group: { name: 'Controls', mode: 'sequential', members: ['first', 'second'] },
        agents: [
            { id: 'first', name: 'First', model: 'synthetic', systemPrompt: 'First speaker.' },
            { id: 'second', name: 'Second', model: 'synthetic', systemPrompt: 'Second speaker.' }
        ]
    } });
    const replies = ['First original', 'Second original', 'First replacement', 'Context snapshot'];
    provider.setReply((_body, res) => res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: replies[provider.calls.length - 1] || 'Continuation' }, finish_reason: 'stop' }]
    })));
    const prior = await f.mobile();
    const work = await prior.call(group.route + '/send', {requestId:'mobile-controls-original',text:'Initial message'}, 202);
    await wait(() => f.core.store.work(work.id)?.status === 'completed', 'original group settled');
    const spki = createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser = await require(BOX + '/node_modules/puppeteer').launch({
        executablePath: process.env.CHROME_BIN || '/opt/google/chrome/chrome', headless:true,
        userDataDir:path.join(f.root,'controls-browser'),
        args:['--ignore-certificate-errors-spki-list='+spki,'--disable-background-networking','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    });
    try {
        const page = await browser.newPage();
        await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true,deviceScaleFactor:1});
        const code = f.core.remote.sessions.createCode(['shared:personal:read','shared:personal:execute','shared:personal:config']).pairingCode;
        await page.goto(f.endpoint+'/mobile/#pair='+code,{waitUntil:'domcontentloaded'});
        await page.waitForSelector('#pair-submit:not([disabled])');
        await page.$eval('#pair-submit', button => button.click());
        await page.waitForSelector('#topic-select');
        await page.select('#topic-select', group.key);
        const redo = '#history [data-message-id="reply_'+work.id+'_0"] .message-regenerate-action';
        await page.waitForSelector(redo);
        await page.$eval(redo, button => button.click());
        assert.match(await page.$eval('dialog[open]', dialog => dialog.innerText), /移除其后的 1 条消息/);
        await page.click('dialog[open] button[type=submit]');
        await page.waitForFunction(() => document.querySelector('#history')?.innerText.includes('First replacement'));
        assert.doesNotMatch(await page.$eval('#history', el => el.innerText), /First original|Second original/);
        await page.click('#work-toggle');
        const panelButton = name => page.$eval('#conversation-work', (panel, label) =>
            [...panel.querySelectorAll('button')].find(button => button.textContent === label).click(), name);
        await panelButton('压缩上下文');
        await page.waitForSelector('dialog[open] input');
        await page.$eval('dialog[open] input', input => {
            input.value = 'synthetic';
            input.dispatchEvent(new Event('input', { bubbles:true }));
        });
        await page.click('dialog[open] button[type=submit]');
        await page.waitForSelector('dialog[open]',{hidden:true});
        assert(f.core.store.snapshot(group.key, Number.MAX_SAFE_INTEGER, 20).some(row=>row.contextCompaction));
        await panelButton('启动 Flowlock');
        await page.waitForSelector('dialog[open]');
        await page.click('dialog[open] button[type=submit]');
        await page.waitForFunction(() => document.querySelector('#conversation-work')?.innerText.includes('Flowlock 已启动'));
        await panelButton('停止 Flowlock');
        await page.waitForSelector('dialog[open]');
        await page.click('dialog[open] button[type=submit]');
        await page.waitForFunction(() => document.querySelector('#conversation-work')?.innerText.includes('Flowlock 已停止'));
        assert.equal(f.core.runner.flowlock.state(group.key).active, false);
    } finally { await browser.close(); }
});
