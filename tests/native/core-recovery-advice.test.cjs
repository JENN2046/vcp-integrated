'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { wait } = require('./fixtures/coreSingleHarness.cjs');
const { recoveryFixture } = require('./fixtures/workRecovery.cjs');
const finish = (res, content, extra = {}) => res.end(JSON.stringify({
    choices:[{ message:{ role:'assistant', content, ...extra }, finish_reason:'stop' }]
}));
const setup = (t, reply) => recoveryFixture(t, false, { advice:true, reply });
const advice = async (client, descriptor) => (await client.runtime.getExecutionStatus(descriptor)).executions[0].recovery.advice;

test('fresh review invokes native advice once before any read and only shows it to the owner', async t => {
    const { f, owner, other, descriptor, workId, provider, events, attempts, original } =
        await setup(t, (_, res) => finish(res, 'VERIFY_EFFECTS'));
    await wait(() => !f.core.runner.advice.pending.size, 'advice');
    assert.equal(provider.calls.length, 1);
    const body = provider.calls[0];
    assert.equal(body.model, 'synthetic');
    assert.equal(body.stream, false);
    assert.equal(body.tools, undefined);
    assert.match(JSON.stringify(body.messages), /unknownEffects.*1/);
    for (const privateValue of ['one isolated command','FixturePlanner','FixtureBrowser','Isolated fixture.',workId,original.principal]) {
        assert.ok(!JSON.stringify(body).includes(privateValue));
    }
    assert.deepEqual(events, []);
    const result = { state:'ready', action:'VERIFY_EFFECTS' };
    assert.deepEqual(await advice(owner,descriptor),result);
    assert.equal(await advice(other,descriptor),undefined);
    f.core.runner.advice.start(workId);
    await wait(() => !f.core.runner.advice.pending.size, 'dedup');
    assert.deepEqual(await advice(owner,descriptor),result);
    assert.equal(f.core.store.history(original).length,1);
    assert.ok(f.core.store.unresolved(workId));
    assert.equal(attempts(),1);
    await owner.close();
    await other.close();
    await f.restart();
    assert.deepEqual(await advice(await f.desktop('owner'),descriptor),result);
    assert.equal(provider.calls.length,1);
});

for (const mode of ['text','tool','offline']) {
    test('untrusted advice is discarded without another turn / ' + mode, async t => {
        const { f, owner, descriptor, workId, provider, attempts, original } = await setup(t, (_, res) => {
            if (mode === 'offline') return res.writeHead(503).end();
            if (mode === 'tool') return finish(res,'VERIFY_EFFECTS',{tool_calls:[{id:'x',type:'function',function:{name:'FixtureBrowser',arguments:'{}'}}]});
            finish(res,'<script>Review released</script>');
        });
        await wait(() => !f.core.runner.advice.pending.size, 'advice');
        assert.deepEqual(await advice(owner,descriptor),{state:'unavailable'});
        assert.equal(provider.calls.length,1);
        assert.equal(attempts(),1);
        assert.equal(f.core.store.work(workId).status,'review_required');
        assert.equal(f.core.store.history(original).length,1);
    });
}

test('release during inference discards the late answer and leaves the unknown intact', async t => {
    let response;
    const { f, db, owner, descriptor, workId, verify } = await setup(t, (_, res) => { response = res; });
    await wait(() => response, 'pending answer');
    assert.deepEqual(await advice(owner,descriptor),{state:'checking'});
    const {evidenceVersion}=(await owner.runtime.getExecutionStatus(descriptor)).executions[0].recovery;
    await owner.runtime.abandonSharedSend({ descriptor, requestId:workId, confirmed:true, evidenceVersion });
    finish(response,'VERIFY_EFFECTS');
    await wait(() => !f.core.runner.advice.pending.size, 'release');
    assert.equal(await advice(owner,descriptor),undefined);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM idempotency_receipts WHERE op_id LIKE 'answer_%'").get().n,0);
    verify();
});

test('default host does not perform model checks on refresh or restart', async t => {
    const { f, owner, other, descriptor, provider } = await recoveryFixture(t);
    assert.equal(await advice(owner,descriptor),undefined);
    await owner.close();
    await other.close();
    await f.restart({recoveryAdvice:true});
    assert.equal(await advice(await f.desktop('owner'),descriptor),undefined);
    assert.equal(provider.calls.length,0);
});

for (const cause of ['revoked','new evidence','shutdown']) {
    test('in-flight response loses authority on ' + cause, async t => {
        let response;
        const { f, db, original, workId, provider, owner, other, descriptor } = await setup(t, (_,res) => { response = res; });
        await wait(() => response, 'pending answer');
        assert.deepEqual(await advice(owner,descriptor), {state:'checking'});
        if (cause === 'revoked') db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(original.principal.slice(8));
        if (cause === 'new evidence') db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES('extra',?,'Synthetic','unknown')").run(workId);
        if (cause === 'shutdown') f.core.beginDrain();
        finish(response,'VERIFY_EFFECTS');
        await wait(() => !f.core.runner.advice.pending.size, 'fenced');
        assert.equal(provider.calls.length,1);
        assert.equal(db.prepare("SELECT COUNT(*) n FROM idempotency_receipts WHERE op_id LIKE 'answer_%'").get().n,0);
        assert.equal(f.core.store.work(workId).status,'review_required');
        if (cause !== 'shutdown') assert.equal(await advice(cause === 'revoked' ? other : owner,descriptor),undefined);
    });
}

test('startup detects a newly interrupted dispatch once without scanning old reviews or replaying tools', async t => {
    const { BOX, host, coreFixture, localProvider } = require('./fixtures/coreSingleHarness.cjs');
    const execution = require(BOX+'/modules/requestExecutionContext');
    const provider = await localProvider(t);
    provider.setReply((_,res) => finish(res,'CHECK_RECEIPT'));
    const { chat } = host(provider);
    const normal = chat.executeTurn.bind(chat);
    let attempts = 0;
    chat.executeTurn = async (...args) => {
        if (args[0].recoveryAdvice) return normal(...args);
        execution.assertDispatch();
        const missing = Error('lost on restart');
        return execution.runToolInvocation({pluginName:'IsolatedFixture',unconfirmedError:missing}, async () => {
            attempts++;
            throw missing;
        });
    };
    const f = await coreFixture(t,chat,{recoveryAdvice:true});
    const { descriptor } = await f.define({});
    const owner = await f.desktop('restart');
    f.core.store.review = () => { throw Error('interrupt after dispatch before review commit'); };
    const sent = await owner.runtime.prepareSharedSend({ descriptor, serverSession:true,
        message:{id:require('node:crypto').randomUUID(),role:'user',content:'startup interruption'} });
    const id = sent.serverSession.executionId;
    await wait(()=>attempts && !f.core.runner.running.size, 'interruption');
    assert.equal(f.core.store.work(id).status,'running');
    assert.equal(provider.calls.length,0);
    await owner.close();
    await f.restart();
    await wait(()=>!f.core.runner.advice.pending.size,'restart check');
    assert.equal(f.core.store.work(id).status,'review_required');
    assert.deepEqual(await advice(await f.desktop('restart'),descriptor),{state:'ready',action:'CHECK_RECEIPT'});
    assert.equal(provider.calls.length,1);
    assert.equal(attempts,1);
});
