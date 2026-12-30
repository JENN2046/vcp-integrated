'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const execution = require('../modules/requestExecutionContext');

function patched(ring, cap, origin) {
    const current = [{ role:'user', content:'new question' }];
    const anchor = ring._markTimelineBindings(current, current,
        {0:{timestamp:'2099-01-01 00:00:00.000',frontendSource:'VCPChat'}},'Tester','Nova','VCPChat');
    return ring._doHashOnlyTimestampPatch(anchor,'Nova','VCPChat',cap+1,'',origin)
        .filter(m => m.content !== 'new question');
}

test('Core Live records only admitted text and final replies across topics, including on cold start', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ring-live-'));
    const old = process.env.ONERING_NATIVE_STATE_DIR;
    process.env.ONERING_NATIVE_STATE_DIR = root;
    const ring = require('../Plugin/OneRing/OneRing');
    const db = require('../Plugin/OneRing/OneRingDB');
    t.after(() => {
        ring.shutdown();
        if (old == null) delete process.env.ONERING_NATIVE_STATE_DIR;
        else process.env.ONERING_NATIVE_STATE_DIR = old;
        fs.rmSync(root, { force: true, recursive: true });
    });
    const agent = 'Nova';
    const prompt = '[[OneRing::Nova::VCPChat::Live]]\n[[OneRingMemo::Nova]]';
    const turn = (id, text, history, reply, patch = '', inherited = false) => execution.runCoreTurn({
        privateOwnerTurn: true, workId: id, agentAlias: agent, agentPrompt: prompt
    }, async () => {
        execution.bindCurrentOwnerInput('unrelated', 'other input');
        assert.equal(execution.currentOwnerInput(), null);
        execution.bindCurrentOwnerInput(id, text, {topic:id, user:id+'1', assistant:id, inherited});
        assert.equal(execution.currentOwnerOrigin('unrelated'), null);
        const messages = [{ role: 'system', content: inherited ? prompt.replace('::Live','') : prompt }, ...history];
        const packet = require('../Plugin/NativeSync/mobile/nativePacket').nativePacket(messages.map((m, i) =>
            i ? { ...m, __vcpchatTimestampMeta: { messageId: id+i, timestamp: Date.now() + (id === 'A' ? -5000 : 1000) + i } } : m
        ), null, id, {});
        const result = await ring.processMessages(packet.messages, {
            vcpchatExtensions: packet.vcpchatExtensions,
            ONERING_ALLOW_CONTEXT_PATCH: patch, ONERING_RECORD_ONLY: 'false', ONERING_USER_NAME: 'Tester'
        });
        await new Promise(resolve => setImmediate(resolve));
        const meta = ring.extractMetaFromMessages(result);
        assert.ok(meta.turnId);
        await ring.recordAIResponseWithMeta(meta, reply, { completed: true });
        return JSON.stringify(result);
    });
    const oldPair = [{role:'user', content:'PREVIOUS question'}, {role:'assistant', content:'PREVIOUS answer'}];
    const first = await turn('A', 'fresh apple', [...oldPair, {role:'user',content:'fresh apple + INJECTED'}], 'bright orchard');
    assert.match(first, /PREVIOUS/);
    assert.equal(first.split("fresh apple").length, 2);
    assert.equal(db.getRecentMessages(agent, 10).length, 2);
    const second = await turn('B', 'next turn', [{role:'user',content:'next turn'}], 'done');
    assert.match(second, /fresh apple/);
    assert.match(second, /bright orchard/);
    assert.doesNotMatch(second, /PREVIOUS|INJECTED/);
    const rows = db.getRecentMessages(agent, 10);
    assert.equal(rows.length, 4);
    assert.ok(rows.every(m => /^core:[a-f0-9]{64}$/.test(m.postContextHash)));
    const covered = [{role:'user', id:'B1'}, {role:'assistant', sourceWorkId:'B'}];
    const patch = (topic, cap) => patched(ring,cap,{topic,covered});
    assert.equal(patch('B', 2).length, 0, 'never refill from older history');
    assert.equal(patch('A', 2).length, 2, 'another topic cannot claim the pair');
    assert.deepEqual(patch('B', 4).map(x => x.content), ['fresh apple','bright orchard']);
    assert.equal(db.getRecentMessages(agent, 10).length, 4);
    await turn('redo', null, oldPair, 'new answer');
    const conn = db.getDb(agent);
    assert.equal(conn.prepare("SELECT count(*) n FROM messages WHERE role='user'").get().n, 2);
    assert.equal(conn.prepare("SELECT count(*) n FROM postTurns WHERE status='pending'").get().n, 0);
    const off = await turn('off', 'new only', [{role:'user',content:'new only'}], 'ok', false);
    assert.doesNotMatch(off, /fresh apple|bright orchard/);
    const beforeFork = db.getRecentMessages(agent, 100).length;
    const fork = await turn('fork', 'fresh branch', [...oldPair,{role:'user',content:'fresh branch'}],
        'child answer',false,true);
    assert.match(fork,/PREVIOUS question/);
    assert.equal(db.getRecentMessages(agent, 100).length,beforeFork+2);
    for (const {name} of conn.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) {
        assert.doesNotMatch(JSON.stringify(conn.prepare('SELECT * FROM "' + name + '"').all()), /PREVIOUS|INJECTED/);
    }
});

test('Live uses only the newest usable native checkpoint and keeps ambiguous legacy rows', async t => {
    const { effectiveRequest } = require('../Plugin/NativeSync/mobile/effectiveContext');
    const ring = require('../Plugin/OneRing/OneRing');
    const db = require('../Plugin/OneRing/OneRingDB');
    const old = process.env.DEFAULT_TIMEZONE;
    process.env.DEFAULT_TIMEZONE = 'Asia/Shanghai';
    t.after(() => { if (old == null) delete process.env.DEFAULT_TIMEZONE; else process.env.DEFAULT_TIMEZONE = old; });
    const pair = [
        { id:'1', role:'user', content:'same question', timestamp: Date.parse('2026-01-03T01:10:00.567+08:00') },
        { id:'2', role:'assistant', content:'same answer', sourceWorkId:'w', timestamp: Date.parse('2026-01-03T01:10:02.931+08:00') }
    ];
    const checkpoint = value => ({role:'user',content:value,contextCompaction:{kind:'vchat-context-checkpoint',version:1,checkpoint:value}});
    const valid = checkpoint('summary');
    const invalid = checkpoint('[UPSTREAM_ERROR] failed');
    const history = [...pair, valid, {id:'3',role:'user',content:'tail'}, invalid];
    let covered;
    const select = h => effectiveRequest(h,{},'3',undefined,undefined,cp => { covered=h.slice(0,h.indexOf(cp)); });
    await select([...pair, invalid]);
    assert.equal(covered, undefined);
    await select(history);
    assert.deepEqual(covered,pair);
    covered = covered.map(m => ({...m,sameText:text => m.content === text}));
    const rows = pair.map((m,i) => ({ id:i+1, role:m.role, content:m.content, frontendSource:'VCPChat',
        timestamp: '2026-01-03 01:10:' + (i?'02':'00.567') }));
    const other = rows.map(row => ({...row,id:row.id+2,timestamp:row.timestamp.replace('01:10:','01:11:')}));
    t.mock.method(db,'getRecentMessages',()=>[...rows,...other]);
    const patch = cap => patched(ring,cap,{topic:'A',covered});
    assert.equal(patch(4).length,2);
    assert.equal(patch(3).length,2,'reply validated through its user outside selected window');
    rows[0].timestamp='2026-01-03 01:10:00.568';
    assert.equal(patch(4).length,4);
    // Even the exact timestamp and content are insufficient when two
    // unbound conversations produced an indistinguishable pair.
    rows[0].timestamp='2026-01-03 01:10:00.567';
    other.forEach((row,i)=>{row.timestamp=rows[i].timestamp;});
    assert.equal(patch(4).length,4,'ambiguous legacy origin cannot establish checkpoint coverage');
    assert.equal(history.length,5);
});

test('native diary refresh uses the complete block, provider sees only current content and provenance', async () => {
    const authority = require('../modules/nativeDiaryAuthority');
    const block = '<!-- VCP_RAG_BLOCK_START {"dbName":"test","k":7,"modifiers":"::Time"} -->'+
        'first line\nsource.md\n<!-- VCP_RAG_BLOCK_END -->';
    const stale = block.replace('"k":7','"k":9');
    const view = block.replace(/ \{.*?\}/,'');
    const messages=[{role:'system',content:stale+block},
        {role:'user',content:[{type:'text',text:block},{type:'image_url',image_url:{url:'fixture'}}]}];
    const before=JSON.stringify(messages);
    await execution.runCoreTurn({privateOwnerTurn:true,workId:'A',coreNativeAuthority:{blocks:new Set()}},async()=>{
        authority.rememberBlock(block);
        assert.equal(authority.stripOldBlocks(messages)[0].content,'');
        for (let i=0;i<2;i++) {
            const projected=authority.stripOldBlocks(messages,{keepCurrent:true});
            assert.equal(projected[0].content,view);
            assert.equal(projected[1].content[0].text,view);
            assert.equal(projected[1].content[1],messages[1].content[1]);
            assert.equal(authority.canRefresh(block),true);
            assert.equal(authority.canRefresh(view),false);
            assert.equal(JSON.stringify(messages),before);
        }
    });
    await execution.runCoreTurn({workId:'B',coreNativeAuthority:{blocks:new Set()}},async()=>{
        assert.equal(authority.stripOldBlocks(messages,{keepCurrent:true})[0].content,'');
    });
    assert.equal(authority.stripOldBlocks(messages,{keepCurrent:true}),messages);
});
