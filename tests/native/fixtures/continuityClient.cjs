'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const {createHash,X509Certificate}=require('node:crypto');
const {BOX}=require('./coreSingleHarness.cjs');

async function openObserver(t,f,topic){
    const spki=createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser=await require(BOX+'/node_modules/puppeteer').launch({
        executablePath:process.env.CHROME_BIN,headless:true,userDataDir:path.join(f.root,'pwa-observer'),
        args:['--ignore-certificate-errors-spki-list='+spki,'--disable-background-networking','--no-first-run','--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    });
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    t.after(async()=>{await browser.close();assert.deepEqual(errors,[]);});
    page.setDefaultTimeout(9000);
    await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true,deviceScaleFactor:1});
    const code=f.core.remote.sessions.createCode(['shared:personal:read']).pairingCode;
    await page.goto(f.endpoint+'/mobile/#pair='+code,{waitUntil:'domcontentloaded'});
    await page.waitForSelector('#pair-submit:not([disabled])');
    await page.click('#pair-submit');
    await page.waitForSelector('#topic-select');
    await page.select('#topic-select',topic.key);
    await page.waitForSelector('#work-toggle',{visible:true});
    await page.click('#work-toggle');
    return {page,async expect(id,expected){
        const selector='[data-exec-id="'+id+'"]';
        await page.waitForFunction((s,text)=>document.querySelector(s+' .work-continuity')?.textContent.includes(text),{},selector,expected);
        const view=await page.$eval(selector,node=>({controls:!!node.querySelector('.review-state button,[data-cancel-id]'),
            tag:!!node.querySelector('.work-continuity b'),overflow:node.scrollWidth>node.clientWidth+1}));
        assert.deepEqual(view,{controls:false,tag:false,overflow:false});
    }};
}
module.exports={openObserver};
