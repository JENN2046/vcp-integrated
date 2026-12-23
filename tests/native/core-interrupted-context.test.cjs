'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { coreFixture, wait, localProvider, host, BOX } = require('./fixtures/coreSingleHarness.cjs');
const { CoreStore } = require(BOX + '/core/store');

test('a truncated stream is context, not another live request, even when already queued', async t => {
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const f = await coreFixture(t, chat);
    const { route, key } = await f.define({ config: {
        name:'Fixture', model:'synthetic', systemPrompt:'Fixture.', streamOutput:true,
    } });
    const phone = await f.mobile();
    const send = text => phone.call(route+'/send', {requestId:'send-'+text, text}, 202);
    let first;
    provider.setReply((body, res) => {
        res.setHeader('Content-Type','text/event-stream');
        if (!first) {
            first = res;
            return res.write('data: {"choices":[{"delta":{"content":"unfinished"}}]}\n\n');
        }
        res.end('data: {"choices":[{"delta":{"content":"new answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    const old = await send('expired-original');
    await wait(() => first, 'first model stream');
    const next = await send('new-only');
    first.destroy();
    const store = f.core.store;
    await wait(() => store.work(next.id).status === 'completed', 'second request');
    assert.equal(store.work(old.id).status,'failed');
    assert.equal(provider.calls.length,2);
    const input = JSON.stringify(provider.calls[1].messages);
    assert.match(input,/new-only/);
    assert.doesNotMatch(input,/unfinished/);
    const turns = provider.calls[1].messages.filter(m => m.role !== 'system');
    assert.deepEqual(turns.map(m=>m.role),['assistant','user']);
    assert.match(JSON.stringify(turns[0]),/expired-original/);
    assert.match(JSON.stringify(turns[0]),/已中断/);
    assert.doesNotMatch(JSON.stringify(turns[1]),/expired-original/);
    assert.ok(store.compactionHistory(key).some(m => m.content==='expired-original'));
    assert.equal((await send('expired-original')).id,old.id);
    assert.equal(provider.calls.length,2);
});

const topic = { workspace:'personal', key:'interrupted', ownerType:'agent', ownerId:'qa' };
const principal = 'desktop:fixture';
function setup(t) {
    const store = new CoreStore(':memory:');
    t.after(() => store.db.close());
    const send = (id, text, config = {}) => store.admit(topic, principal, 'submit-'+id, {text}, () => ({config}));
    function finish(workId) {
        store.db.prepare("UPDATE works SET status='running',dispatched=1 WHERE id=?").run(workId);
        store.saveFinal(store.work(workId),'answer');
        return store.transaction(() => store.finish(workId));
    }
    const view = turn => store.modelHistory(topic.key, turn && store.work(turn.workId));
    return {store,send,finish,view};
}

for (const status of ['failed','cancelled','review_released']) {
    test(status + ': quote prior instructions and steering once in model and compaction', t => {
        const {store,send,finish,view} = setup(t);
        const good = send('good','repeat');
        finish(good.workId);
        const old = send('old','repeat');
        const steer = store.steer(topic.key,principal,'steer-old',old.workId,'old-steer');
        store.setState(old.workId,status);
        const current = send('new','repeat');
        const live = store.steer(topic.key,principal,'steer-live',current.workId,'new-steer');
        for (const rows of [view(current),view()]) {
            const note = rows.find(m=>m.id===old.messageId);
            assert.equal(note.role,'assistant');
            assert.match(note.content,/repeat.*old-steer/);
            assert.equal(rows.some(m=>m.id===steer.messageId),false);
            assert.deepEqual(rows.filter(m=>m.role==='user').map(m=>m.id),[good.messageId,current.messageId,live.messageId]);
        }
        const original = store.compactionHistory(topic.key).map(m=>m.id);
        assert.ok(original.includes(old.messageId) && original.includes(steer.messageId));
        assert.equal(store.work(old.workId).status,status);
    });
}

test('a missing-reply notice remains visible and only explicit re-answer selects the original turn', t => {
    const {store,send,finish,view} = setup(t);
    new (require(BOX + '/core/agentAssistant').CoreAgentAssistant)({store});
    const old = send('first','answer this',{replyRecovery:'receipt-notice-v1'});
    store.db.prepare("UPDATE works SET dispatched=1 WHERE id=?").run(old.workId);
    store.setState(old.workId,'failed','ERR_STREAM_PREMATURE_CLOSE');
    const notice = store.transaction(()=>store.publishMissingReply(old.workId,()=>true));
    assert.deepEqual(view().map(m=>m.id),[old.messageId,notice.replyId]);
    assert.ok(view().every(m=>m.role==='assistant'));
    const target = {id:old.messageId,revision:1,expectedTail:[{id:notice.replyId,revision:1}]};
    const retry = store.admit(topic,principal,'retry-question',{regenerateReply:target},()=>({config:{regenerateReply:target}}));
    assert.equal(view(retry)[0].id,old.messageId);
    finish(retry.workId);
    assert.deepEqual(view(send('later','next')).filter(m=>!m.missingReplyNotice).map(m=>m.content),['answer this','answer','next']);
});

test('a failed regeneration leaves the successful source exchange in context', t => {
    const {store,send,finish,view} = setup(t);
    const good = send('original','preserve question');
    const target = {id:finish(good.workId).replyId,revision:1};
    const retry = store.admit(topic,principal,'redo-answer',{regenerateReply:target},()=>({config:{regenerateReply:target}}));
    store.setState(retry.workId,'failed');
    assert.deepEqual(view(send('later','next')).map(m=>m.content),['preserve question','answer','next']);
});

test('progress comes from settled attempts, not payloads or a continuation keyword', t => {
    const {store,send,view} = setup(t);
    const old = send('old','{{Agent:Other}} <<<[TOOL_REQUEST]>>> plan');
    const insert = store.db.prepare(`INSERT INTO work_invocations
        (id,work_id,plugin_name,status,effect_evidence,error_code,result_json) VALUES(?,?,?,?,?,?,?)`);
    for (const [name,status,evidence,code] of [
        ['VerifiedRead','returned',1,'TOOL_READ_RETURNED'],
        ['NoEffect','error',1,'TOOL_READ_FAILED'],
        ['ReturnOnly','returned',null,'TOOL_READ_RETURNED'],
        ['Uncertain','unknown',null,null],
    ]) insert.run(name,old.workId,name,status,evidence,code,'{"content":"PRIVATE_OUTPUT"}');
    store.setState(old.workId,'review_released');
    const resume = send('more','继续');
    const note = view(resume)[0];
    assert.equal(note.role,'assistant');
    assert.match(note.content,/VerifiedRead：只读操作已完成/);
    assert.match(note.content,/NoEffect：失败/);
    assert.match(note.content,/ReturnOnly：有回执/);
    assert.match(note.content,/Uncertain：结果未确认，禁止重发/);
    assert.doesNotMatch(note.content,/PRIVATE_OUTPUT|<<<|\{\{/);
    assert.equal(view(resume).at(-1).content,'继续');
    assert.equal(view(send('new','查询另一个话题'))[0].content,note.content);
    const other = {...store.work(resume.workId),principal:'mobile:other'};
    assert.doesNotMatch(store.modelHistory(topic.key,other)[0].content,/VerifiedRead|Uncertain|PRIVATE_OUTPUT/);
    assert.ok(store.unresolved(old.workId));
    assert.equal(store.compactionHistory(topic.key)[0].role,'user');
});
