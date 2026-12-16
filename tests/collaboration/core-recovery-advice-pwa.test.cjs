'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash, X509Certificate } = require('node:crypto');
const { BOX, coreFixture, host, localProvider, wait } = require('../native/fixtures/coreSingleHarness.cjs');
const execution = require(BOX+'/modules/requestExecutionContext');

test('paired mobile owner receives live advice, keeps review and explicitly releases once', {timeout:30000}, async t => {
    assert.ok(process.env.VCP_TEST_SERVER);
    const records=require(BOX+'/modules/toolCallRecordStore');
    records.initialize();
    const previous=records.getConfig();
    if(!previous.enabled) records.saveConfig({enabled:true});
    t.after(()=>{ if(!previous.enabled) records.saveConfig(previous); records.shutdown(); });
    const handle=records.beginRecord({toolName:'FixtureBrowser',args:{}});
    const provider = await localProvider(t);
    let response, attempts = 0;
    provider.setReply((_, res) => { response = res; });
    const { chat } = host(provider);
    const native = chat.executeTurn.bind(chat);
    chat.executeTurn = async (...args) => {
        if (args[0].recoveryAdvice) return native(...args);
        execution.assertDispatch();
        const lost = Error('isolated loss');
        return execution.runToolInvocation({pluginName:'FixtureBrowser', recordId:handle.id, unconfirmedError:lost}, async () => {
            attempts++;
            throw lost;
        });
    };
    const f = await coreFixture(t, chat, { recoveryAdvice:true });
    const topic = await f.define({});
    const spki = createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser = await require(BOX+'/node_modules/puppeteer').launch({
        executablePath:process.env.CHROME_BIN || '/opt/google/chrome/chrome', headless:true,
        userDataDir:path.join(f.root,'review-browser'),
        args:['--ignore-certificate-errors-spki-list='+spki,'--disable-background-networking','--no-first-run','--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    });
    try {
        const page = await browser.newPage(), errors = [];
        page.on('pageerror',error=>errors.push(error.message));
        page.setDefaultTimeout(7000);
        await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true,deviceScaleFactor:1});
        const code = f.core.remote.sessions.createCode(['shared:personal:read','shared:personal:execute']).pairingCode;
        await page.goto(f.endpoint+'/mobile/#pair='+code,{waitUntil:'domcontentloaded'});
        await page.waitForSelector('#pair-submit:not([disabled])');
        await page.click('#pair-submit');
        await page.waitForSelector('#topic-select');
        await page.select('#topic-select',topic.key);
        await page.waitForSelector('#message-text:not([disabled])',{visible:true});
        await page.type('#message-text','synthetic');
        await page.click('#send');
        await wait(()=>response,'advice request');
        await page.click('#work-toggle');
        await page.waitForSelector('.recovery-advice',{visible:true});
        assert.match(await page.$eval('.recovery-advice',el=>el.textContent),/正在核对/);
        response.end(JSON.stringify({choices:[{message:{role:'assistant',content:'VERIFY_EFFECTS'},finish_reason:'stop'}]}));
        await page.waitForFunction(()=>document.querySelector('.recovery-advice')?.textContent.includes('目标系统的操作记录'));
        assert.match(await page.$eval('.native-tools',el=>el.textContent),/实际影响仍需核对/);
        assert.match(await page.$eval('#conversation-work',el=>el.textContent),/可以继续文字对话/);
        await page.click('#work-toggle');
        provider.setReply((_,res)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'text reply '+provider.calls.length},finish_reason:'stop'}]})));
        for(const n of [2,3]){
            await page.waitForSelector('#message-text:not([disabled])',{visible:true});
            await page.type('#message-text','explain '+n);
            await page.click('#send');
            await page.waitForFunction(n=>document.querySelector('#history').textContent.includes('text reply '+n),{},n);
        }
        assert.match(JSON.stringify(provider.calls[2].messages),/text reply 2/);
        assert.doesNotMatch(JSON.stringify(provider.calls[2].messages),/synthetic|FixtureBrowser/);
        await page.click('#work-toggle');
        await page.waitForSelector('.review-state button',{visible:true});
        assert.equal(await page.$eval('.review-state button',el=>el.disabled),true);
        await page.click('.review-state input');
        await page.waitForSelector('.review-state button:not([disabled])');
        // The host settles between the user's check and POST, without an SSE hint.
        records.finishRecord(handle,{success:true,result:'not for projection'});
        const stale=page.waitForResponse(r=>r.url().endsWith('/release'));
        await page.click('.review-state button');
        const rejection=await stale;
        assert.equal(rejection.status(),409);
        assert.equal((await rejection.json()).error.code,'WORK_REVIEW_STALE');
        await page.waitForFunction(()=>document.querySelector('.native-tools')?.textContent.includes('宿主记录已返回'));
        assert.equal(await page.$eval('.review-state input',el=>el.checked),false);
        assert.equal(f.core.store.db.prepare('SELECT status FROM works').get().status,'review_required');
        await page.click('.review-state input');
        await page.click('.review-state button');
        await page.waitForSelector('[data-state="review_released"]');
        assert.equal(await page.$('.recovery-advice'),null);
        assert.equal(provider.calls.length,3);
        assert.equal(attempts,1);
        assert.equal(f.core.store.db.prepare('SELECT status FROM work_invocations').get().status,'unknown');
        assert.deepEqual(errors,[]);
    } finally { await browser.close(); }
});

test('mobile receives archive contention, suppresses cancellation and sees the saved reply after unlock', {timeout:30000},async t=>{
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat);
    const topic=await f.define({});
    const {page}=await require('../native/fixtures/continuityClient.cjs').openObserver(t,f,topic);
    const owner=await f.mobile();
    const finish=f.core.store.finish.bind(f.core.store);
    let busy=true;
    f.core.store.finish=(...args)=>{
        if(busy)throw Object.assign(Error('synthetic contention'),{code:'SQLITE_BUSY'});
        return finish(...args);
    };
    const {id}=await owner.call(topic.route+'/send',{requestId:'mobile-archive-check',text:'one synthetic request'},202);
    const selector='[data-exec-id="'+id+'"]';
    await page.waitForFunction(s=>document.querySelector(s+' .work-continuity')?.textContent.includes('自动重试'),{},selector);
    assert.equal(await page.$(selector+' [data-cancel-id]'),null);
    busy=false;
    await page.waitForSelector(selector+'[data-state="completed"]');
    assert.equal(await page.$(selector+' .work-continuity'),null);
    assert.equal(provider.calls.length,1);
    assert.equal(f.core.store.history(f.core.store.work(id)).filter(m=>m.role==='assistant').length,1);
});
