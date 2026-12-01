'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createHash, X509Certificate, randomUUID } = require('node:crypto');
const { BOX, coreFixture } = require('../native/fixtures/coreSingleHarness.cjs');

test('built mobile PWA renders the persisted Core topic creation time and explicit unknown after reload', { timeout: 45000 }, async t => {
    const f = await coreFixture(t, {
        config: {}, executeTurn() { throw Error('Metadata UI must not run a model'); }
    }, { jevService: null });
    const knownTime = Date.UTC(2025, 5, 12, 8, 30);
    const known = await f.define({ ownerId:'TimeUI',topicId:'topic_'+knownTime+'_'+randomUUID(),name:'Known time' });
    const unknown = await f.define({ ownerId:'TimeUI',topicId:'default',name:'Unknown time' });
    const spki = createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser = await require(BOX+'/node_modules/puppeteer').launch({
        executablePath:process.env.CHROME_BIN || '/opt/google/chrome/chrome',headless:true,
        userDataDir:path.join(f.root,'topic-time-browser'),
        args:['--ignore-certificate-errors-spki-list='+spki,'--disable-background-networking','--no-first-run','--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']
    });
    try {
        const page = await browser.newPage(), errors = [];
        page.on('pageerror',error=>errors.push(error.message));
        page.setDefaultTimeout(10000);
        await page.setViewport({width:390,height:844,isMobile:true,hasTouch:true,deviceScaleFactor:1});
        await page.emulateTimezone('Asia/Singapore');
        const code = f.core.remote.sessions.createCode(['shared:personal:read']).pairingCode;
        await page.goto(f.endpoint+'/mobile/#pair='+code,{waitUntil:'domcontentloaded'});
        await page.waitForSelector('#pair-submit:not([disabled])');
        await page.$eval('#pair-submit',button=>button.click());
        const check = async () => {
            await page.waitForSelector('#conversation-navigation');
            const open = await page.$eval('#conversation-navigation',nav=>nav.checkVisibility());
            if (!open) await page.click('#topic-toggle');
            const label = key => page.$eval('[data-topic-key="'+key+'"] .topic-created-at',node=>node.textContent.trim());
            await page.waitForSelector('[data-topic-key="'+known.key+'"] .topic-created-at',{visible:true});
            assert.match(await label(known.key), /话题创建于 2025-06-12 16:30$/);
            assert.match(await label(unknown.key), /话题创建时间未知$/);
            assert(!(await label(unknown.key)).includes('1970'));
        };
        await check();
        await page.reload({waitUntil:'domcontentloaded'});
        await check();
        assert.deepEqual(errors,[]);
        assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM works').get().n,0);
        assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM messages').get().n,0);
    } finally { await browser.close(); }
});
