'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {BOX, coreFixture, host, localProvider, wait} = require('./fixtures/coreSingleHarness.cjs');
const native = require(BOX + '/modules/requestExecutionContext');

test('one Core history across message pages, TopicMemo and per-reply trajectory', async t => {
    const provider = await localProvider(t);
    const {chat} = host(provider);
    const f = await coreFixture(t, chat);
    const {core, workspace} = f;
    const ownerId = 'nobao';
    const {key} = await f.define({ownerId, topicId:'qawindow', name:'Window primary',
        config:{name:'Fixture', model:'synthetic', systemPrompt:'Local fixture.', streamOutput:false}});
    await f.define({ownerId, topicId:'qasecond', name:'Window secondary'});
    await f.define({ownerId, topicId:'qaother', name:'Third'});
    const actor = core.local.actor;
    const topic = {...core.topic(actor, workspace, key, 'execute'), actor};
    core.store.ensureConversation(topic);
    for (let i=1; i<=32; i++) core.store.insertMessage({id:'m'+i, key,
        role:i%2 ? 'user':'assistant', content:'QAMarker '+i});
    const grant = await f.pair('desktop', ['read','execute','config']);
    const headers = {authorization:'Bearer '+grant.token, 'x-vcp-core-storage-id':core.store.storageId};
    const api = async (route, body) => {
        const res = await f.request('/core/api/'+workspace+'/'+key+'/'+route,{headers,body});
        assert.ok(res.ok, route+' '+res.status);
        return res.json();
    };
    const work = await api('send',{text:'new fixture',requestId:randomUUID()});
    await wait(()=>core.store.work(work.id)?.status==='completed','local reply');
    const replyId = 'reply_'+work.id;
    const authority = require(BOX+'/core/nativeCapabilityGrants').createWorkAuthority(
        core.readNativeGrants,workspace,ownerId,()=>{},{kind:'owner'});
    const memo = (command, args={}) => native.runCoreTurn({workId:'qa-window',coreNativeAuthority:authority,
        signal:new AbortController().signal,fence(){}},()=>core.memoryTool(topic,'TopicMemo',
        {command,...(command==='ListTopics'?{}:{topic_id:key}),...args}));
    const history = core.store.compactionHistory(key);
    const newer = await api('messages?limit=17');
    const older = await api('messages?limit=17&before='+newer.nextBefore);
    const live = await api('model-trajectory?replyId='+replyId);
    const old = await api('model-trajectory?replyId=m2');
    await t.test('016: all IDs and readable bodies agree across automatic tail, explicit windows and search', async () => {
        assert.equal(history.length,34);
        const ids = rows => rows.map(row=>row.id);
        assert.deepEqual(ids([...older.messages,...newer.messages]),ids(history));
        const extract = text => Array.from(text.matchAll(/^messageId: "([^"]+)"/gm),m=>m[1]);
        assert.deepEqual(extract(await memo('GetTopicContent')),ids(history.slice(-20)));
        const first = await memo('GetTopicContent',{startSeq:1,endSeq:17});
        const second = await memo('GetTopicContent',{startSeq:18,endSeq:34});
        assert.deepEqual([...extract(first),...extract(second)],ids(history));
        for(let i=1;i<=32;i++) assert.ok((first+second).includes('QAMarker '+i+'\n'));
        assert.match(await memo('GetTopicContent',{messageId:replyId}),/core reply/);
        const hits = await memo('SearchTopic',{query:'QAMarker',maxResults:40});
        assert.deepEqual(Array.from(hits.matchAll(/\*\*#(\d+)\*\*/g),m=>+m[1]),Array.from({length:32},(_,i)=>i+1));
        assert.match(await memo('SearchTopic',{query:'QAMarker'}),/命中 20 处.*尚有楼层未扫描/);
    });
    await t.test('017: one local provider call links to its reply, imported-style history has no capture', () => {
        assert.equal(provider.calls.length,1);
        assert.equal(live.records.length,1);
        assert.equal(live.records[0].replyMessageId,replyId);
        assert.equal(live.records[0].source.workId,work.id);
        assert.equal(live.missingHistoricalTraces,false);
        assert.equal(old.records.length,0);
        assert.equal(old.missingHistoricalTraces,true);
    });
    await t.test('016: exact last page is terminal', async () => {
        assert.equal(newer.hasMore,true);
        assert.equal((await api('messages?limit=17&before='+older.nextBefore)).messages.length,0);
        assert.equal(older.hasMore,false);
    });
    await t.test('022: filtered topic pages distinguish exhaustion from no matches', async () => {
        const list = offset=>memo('ListTopics',{query:'Window',offset,limit:1});
        const pages = [await list(0),await list(1)];
        assert.ok(pages.every(text=>text.includes('筛选命中 2 个')));
        assert.match(pages[0],/第 1–1 个/);
        assert.match(pages[1],/第 2–2 个/);
        assert.match(await memo('ListTopics',{query:'not-matched'}),/无匹配话题/);
        assert.match(await list(2),/筛选命中 2 个[\s\S]*没有更多话题/);
    });
    for(const command of ['OutlineTopic','GetTopicContent']) await t.test(command+' never repeats the final turn beyond the window',async()=>{
        assert.match(await memo(command,{startSeq:34}),/#34/);
        assert.match(await memo(command,{start_seq:'35'}),/没有更多楼层/);
    });
});
