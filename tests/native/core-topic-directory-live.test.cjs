'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const fs = require('node:fs/promises');
const { setTimeout: sleep } = require('node:timers/promises');
const { coreFixture } = require('./fixtures/coreSingleHarness.cjs');

test('desktop directory follows both writers, keeps drafts and catches up after stream loss', {timeout:45000}, async t => {
    const f = await coreFixture(t, { config:{}, executeTurn: () => assert.fail('No model needed') }, {jevService:null});
    const ownerId = 'fixture';
    const {descriptor} = await f.define({ownerId});
    const a = await f.desktop('directoryA'), b = await f.desktop('directoryB');
    const file = client => path.join(client.data,'Agents',ownerId,'config.json');
    const read = async c => JSON.parse(await fs.readFile(file(c),'utf8'));
    async function create(client,id, publish=true) {
        const owner = await read(client);
        owner.topics.unshift({id,name:id});
        await fs.writeFile(file(client),JSON.stringify(owner));
        if (publish) await client.runtime.coreSingle.defineTopic({...descriptor,topicId:id});
    }
    async function wait(fn) {
        for(let i=0;i<140;i++){if(await fn())return;await sleep(100);}
        assert.fail('directory not refreshed');
    }
    const names = async c => (await read(c)).topics.map(t=>t.id);
    for (const c of [a,b]) {
        c.runtime.coreSingle.observe(c.runtime.coreSingle.mapping(descriptor));
        await wait(()=>c.runtime.coreSingle.lastKey);
    }
    const original = await read(b);
    await create(b,'localDraft',false);
    await create(a,'fromA');
    await wait(async()=> (await names(b)).includes('fromA'));
    assert.equal((await read(b)).current_topic_id, original.current_topic_id);
    assert.ok((await names(b)).includes('localDraft'));
    await create(b,'fromB');
    await wait(async()=> (await names(a)).includes('fromB'));
    assert.ok(!(await names(a)).includes('localDraft'));
    const old = f.core.local.desktopTopicRevision(f.core.historyDeleted);
    const {token}=await f.pair('desktop',['read']);
    const route='/core/api/personal/desktop-directory?since='+old;
    const data=await (await f.request(route,{headers:{Authorization:'Bearer '+token}})).json();
    assert.deepEqual(data,{unchanged:true,topicRevision:old});
    assert.notEqual((await f.request(route)).status,200);
    await b.runtime.coreSingle.close();
    await create(a,'missed');
    assert.ok(!(await names(b)).includes('missed'));
    b.runtime.coreSingle.observe(b.runtime.coreSingle.mapping(descriptor));
    await wait(async()=> (await names(b)).includes('missed'));
    await Promise.all([b.runtime.onTopicRevision(old),b.runtime.onTopicRevision(old)]);
    assert.equal((await names(b)).filter(n=>n==='missed').length,1);
    const mapping = a.runtime.coreSingle.mapping({...descriptor,topicId:'missed'});
    f.core.local.remove('agent',ownerId,mapping.sharedId,f.core.local.actor,'delete-remote-directory-1',()=>{});
    await b.runtime.onTopicRevision(f.core.local.desktopTopicRevision(f.core.historyDeleted));
    await b.runtime.onTopicRevision(old);
    assert.ok(!(await names(b)).includes('missed'));
    assert.ok((await names(b)).includes('localDraft'));
    assert.equal(f.core.store.db.prepare('select count(*) n from works').get().n,0);
});

