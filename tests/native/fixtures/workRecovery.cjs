'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { coreFixture, localProvider, host, wait, BOX } = require('./coreSingleHarness.cjs');
const execution = require(BOX + '/modules/requestExecutionContext');

async function recoveryFixture(t, shortLived = false, options = {}) {
    const provider = options.provider || await localProvider(t);
    if (options.reply) provider.setReply(options.reply);
    const { chat, events } = host(provider);
    const normal = chat.executeTurn.bind(chat);
    let attempts = 0;
    chat.executeTurn = async (...args) => {
        if (attempts) return normal(...args);
        execution.assertDispatch();
        await execution.runToolInvocation({ pluginName: 'FixturePlanner' }, async () => 'fixture');
        const missing = new Error('Synthetic lost tool receipt');
        return execution.runToolInvocation({ pluginName: 'FixtureBrowser', recordId: options.recordId, unconfirmedError: missing }, async () => {
            attempts++;
            throw missing;
        });
    };
    const f = await coreFixture(t, chat, { recoveryAdvice: options.advice });
    const { descriptor, key } = await f.define({config:options.config});
    const other = await f.desktop('other');
    if (shortLived) f.core.remote.sessions.sessionSeconds = 3;
    const owner = await f.desktop('owner');
    const send = (from, text) => from.runtime.prepareSharedSend({ descriptor, serverSession: true,
        message: { id: randomUUID(), role: 'user', content: text } });
    const first = await send(owner, 'one isolated command');
    const workId = first.serverSession.executionId;
    await wait(() => f.core.store.work(workId).status === 'review_required', 'unconfirmed tool');
    const original = f.core.store.work(workId);
    assert.equal(original.error_code, 'TOOL_EXECUTION_UNCONFIRMED');
    const db = f.core.store.db;
    const calls = () => db.prepare('SELECT id,plugin_name,status FROM work_invocations WHERE work_id=? ORDER BY rowid').all(workId);
    const evidence = calls();
    assert.deepEqual(evidence.map(c => c.status), ['returned', 'unknown']);
    const verify = () => {
        assert.equal(attempts, 1);
        assert.deepEqual(calls(), evidence);
        const after = f.core.store.work(workId);
        assert.equal(after.status, 'review_released');
        assert.equal(after.reply_message_id, null);
        assert.equal(after.principal, original.principal);
        assert.equal(after.request_id, original.request_id);
        assert.equal(after.user_message_id, original.user_message_id);
        assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE id=?').get(original.user_message_id).n,1);
    };
    return { f, db, provider, events, owner, other, descriptor, workId, key, original, send, verify, attempts: () => attempts };
}

module.exports = { recoveryFixture };
