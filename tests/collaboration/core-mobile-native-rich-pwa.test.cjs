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
        '工具名称: Fixture',
        '执行状态: success',
        '返回内容: <script>window.__richExecuted=true</script>',
        'VCP调用结果结束]]'
    ].join('\n');
    f.core.store.insertMessage({id:'rich-fixture',key:topic.key,role:'assistant',content:source});
    const spki=createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser=await require(BOX+'/node_modules/puppeteer').launch({
        executablePath:process.env.CHROME_BIN||'/opt/google/chrome/chrome',headless:true,
        userDataDir:path.join(f.root,'rich-browser'),
        args:['--ignore-certificate-errors-spki-list='+spki,'--disable-background-networking','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    });
    try {
        const page=await browser.newPage(), errors=[], forbidden=[], violations=[];
        page.on('pageerror',error=>errors.push(error.message));
        page.on('request',request=>{if(request.url().includes('rich-forbidden'))forbidden.push(request.url());});
        page.on('console',msg=>{if(msg.type()==='error')violations.push(msg.text().slice(0,200));});
        await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true,deviceScaleFactor:1});
        page.setDefaultTimeout(15000);
        const code=f.core.remote.sessions.createCode(['shared:personal:read']).pairingCode;
        const response=await page.goto(f.endpoint+'/mobile/#pair='+code,{waitUntil:'domcontentloaded'});
        assert.match(response.headers()['content-security-policy'],/default-src 'self'/);
        assert.doesNotMatch(response.headers()['content-security-policy'],/unsafe-inline|unsafe-eval/);
        await page.waitForSelector('#pair-submit:not([disabled])');
        await page.$eval('#pair-submit',button=>button.click());
        await page.waitForSelector('#topic-select');
        await page.select('#topic-select',topic.key);
        const selector='[data-message-id="rich-fixture"] .native-rich-message';
        await page.waitForSelector(selector);
        await page.waitForSelector(selector+' table');
        assert.equal(await page.$eval(selector+' th',n=>n.textContent),'项目');
        assert.equal(await page.$eval(selector+' pre code',n=>n.textContent.includes('<script>literal</script>')),true);
        await page.waitForSelector(selector+' .katex');
        await page.waitForFunction(s=>[...document.querySelectorAll(s+' img.native-rich-diagram')].filter(img=>img.complete&&img.naturalWidth>0).length>=2,{},selector);
        const actual=await page.$eval(selector,root=>{
            const card=[...root.querySelectorAll('strong')].find(x=>x.textContent==='静态原生卡片')?.parentElement;
            const bad=[...root.querySelectorAll('a')].filter(a=>a.hasAttribute('href'));
            const math=root.querySelector('.katex .strut');
            const caption=[...root.querySelectorAll('span')].find(x=>x.textContent==='卡片说明');
            return {cardBackground:card&&getComputedStyle(card).backgroundColor,cardPadding:card&&getComputedStyle(card).padding,
                inlineColor:caption&&getComputedStyle(caption).color,
                mathMetric:math?.style.height,mathHeight:math?.getBoundingClientRect().height,
                unsafeLinks:bad.map(a=>a.getAttribute('href')),active:root.querySelectorAll('script,iframe,form,input,button,[onclick],[data-send],[id]').length,
                executed:!!window.__richExecuted,styleLeak:getComputedStyle(document.body).position,
                tool:!!root.querySelector('details.native-rich-tool'),viewport:document.documentElement.scrollWidth};
        });
        assert.equal(actual.cardBackground,'rgb(24, 70, 100)');
        assert.equal(actual.cardPadding,'12px');
        assert.equal(actual.inlineColor,'rgb(255, 200, 20)');
        assert.match(actual.mathMetric,/em$/);
        assert.ok(actual.mathHeight>1,'formula metrics applied under strict CSP');
        assert.equal(actual.active,0);
        assert.equal(actual.executed,false);
        assert.equal(actual.tool,true);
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
        assert.equal(f.core.store.snapshot(topic.key,Number.MAX_SAFE_INTEGER,20).find(m=>m.id==='rich-fixture').content,source);
        assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM works').get().n,0);
    }finally{await browser.close();}
});
