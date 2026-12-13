'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {BOX}=require('./fixtures/coreSingleHarness.cjs');
const {studioContinuity}=require('./fixtures/studioContinuity.cjs');

for(const mode of ['reconnect','lost response','exhaustion'])test('real management UI checks original version / '+mode,
    {skip:!process.env.JSO_TEST_ROOT||!process.env.CHROME_BIN,timeout:40000},async t=>{
    const offline=mode==='reconnect';
    const options={loseHTTP:true,dropCheck:mode==='exhaustion'};
    const c=await studioContinuity(t,options);
    const browser=await require(BOX+'/node_modules/puppeteer').launch({
        executablePath:process.env.CHROME_BIN,headless:true,
        args:['--disable-background-networking','--no-first-run','--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    });
    try {
        const page=await browser.newPage();
        const calls=[],errors=[];
        page.on('pageerror',e=>errors.push(e.message));
        page.on('request',req=>{
            if(req.method()==='POST'&&req.url().includes('/studio-coordination/'))calls.push(new URL(req.url()).pathname.split('/').at(-2));
        });
        page.setDefaultTimeout(13000);
        await page.goto(c.origin+'/manage',{waitUntil:'domcontentloaded'});
        await page.type('#token','fixture-owner');
        await page.click('#login-button');
        const click=async selector=>{await page.waitForSelector(selector,{visible:true});await page.click(selector);};
        await click('#studio-owner-refresh:not(:disabled)');
        await click('#studio-owner-queue button:not(:disabled)');
        if(offline)options.disconnect=()=>page.setOfflineMode(true);
        await click('.studio-owner-confirm button:not(:disabled)');
        if(offline){
            await page.waitForFunction(()=>document.querySelector('#studio-owner-status').textContent.includes('恢复连接后'));
            assert.deepEqual(calls,['confirm']);
            await page.setOfflineMode(false);
        }
        if(options.dropCheck){
            await page.waitForFunction(()=>document.querySelector('.studio-owner-recovery')?.textContent.includes('核对服务暂不可用'));
            for(let i=0;i<3;i++){
                const reviewed=page.waitForResponse(r=>r.url().includes('/studio-coordination/review/'));
                await click('.studio-owner-recovery button:not(:disabled)');
                await reviewed;
            }
            await page.waitForFunction(()=>document.querySelector('.studio-owner-recovery')?.textContent.includes('核对次数已用完'));
            assert.equal(await page.$('.studio-owner-recovery button'),null);
            assert.deepEqual(calls,['confirm',...Array(4).fill('reconcile')]);
            assert.equal(c.provider.calls.length,3);
        }else{
            await page.waitForFunction(()=>document.querySelector('.studio-owner-recovery')?.textContent.includes('小咔已核实'));
            assert.deepEqual(calls,['confirm','reconcile']);
        }
        assert.deepEqual(errors,[]);
        assert.equal(c.counters().executions,1);
        assert.equal(c.counters().operations,1);
        assert.equal(c.counters().revisionDelta,1);
        assert.equal(await page.$('.studio-owner-confirm'),null);
        for(const width of [1280,390]){
            await page.setViewport({width,height:850});
            const card=await page.$eval('.studio-owner-recovery',node=>({text:node.textContent,overflow:node.scrollWidth>node.clientWidth+1}));
            assert.match(card.text,/当前场次.*10:30/);
            assert.equal(card.overflow,false);
        }
    }finally{await browser.close();}
});
