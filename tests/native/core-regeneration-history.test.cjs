'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { CoreStore } = require('../../apps/server/core/store');

const topic = { workspace: 'personal', key: 'topic', ownerId: 'agent', ownerType: 'agent', actor: {kind:'desktop'} };
const principal = 'device';
const ids = store => store.compactionHistory(topic.key).map(row => row.id);

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-redo-store-'));
    const file = path.join(root, 'core.sqlite');
    let store = new CoreStore(file);
    t.after(() => { store.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

    function saveFinal(workId) {
        store.db.prepare("UPDATE works SET status='running',dispatched=1 WHERE id=?").run(workId);
        store.saveFinal(store.work(workId), 'synthetic final');
    }
    function finish(workId) {
        saveFinal(workId);
        return store.transaction(() => store.finish(workId));
    }

    const original = ['source-turn-1', 'source-turn-2'].map(requestId => {
        const turn = store.admit(topic, principal, requestId, { text: requestId }, () => ({ config: {} }));
        return [turn.messageId, finish(turn.workId).replyId];
    }).flat();
    function redo(target, requestId = 'regenerate-1') {
        return store.admit(topic, principal, requestId, { regenerateReply: target },
            () => ({ config: { regenerateReply: target } }));
    }
    function earlierTarget() {
        return { id: original[1], revision: 1, expectedTail: original.slice(2).map(id => ({ id, revision: 1 })) };
    }
    return { get store() { return store; }, original, redo, earlierTarget, finish, saveFinal,
        reopen() { store.db.close(); store = new CoreStore(file); } };
}

test('last reply remains intact before replacement, and a repeated request uses the original Work', t => {
    const f = fixture(t);
    const target = { id: f.original[3], revision: 1 };
    const first = f.redo(target);
    assert.deepEqual(f.redo(target), first);
    assert.deepEqual(ids(f.store), f.original);
    const final = f.finish(first.workId);
    assert.deepEqual(ids(f.store), [...f.original.slice(0, 3), final.replyId]);
});

test('a confirmed older reply truncates exactly the confirmed suffix at recovered final commit', t => {
    const f = fixture(t);
    const pending = f.redo(f.earlierTarget());
    f.saveFinal(pending.workId);
    assert.deepEqual(ids(f.store), f.original);
    f.reopen();
    f.store.recover(() => true);
    const work = f.store.work(pending.workId);
    assert.equal(work.status, 'completed');
    assert.deepEqual(ids(f.store), [f.original[0], work.reply_message_id]);
    const deletions = f.store.db.prepare("SELECT message_id FROM change_log WHERE action='delete' ORDER BY seq").all();
    assert.deepEqual(deletions.map(row => row.message_id), f.original.slice(1));
});

test('failed or cancelled regeneration leaves the original history intact', t => {
    const f = fixture(t);
    const failed = f.redo(f.earlierTarget());
    f.store.setState(failed.workId, 'failed', 'UPSTREAM_FAILURE');
    const cancelled = f.redo(f.earlierTarget(), 'regenerate-2');
    f.store.control(topic.key, principal, 'cancel-redo-2', cancelled.workId, 'cancel');
    f.reopen();
    assert.equal(f.store.work(cancelled.workId).status, 'cancelled');
    assert.deepEqual(ids(f.store), f.original);
});

test('stale target revision and stale confirmation are rejected before admission', t => {
    const f = fixture(t);
    const target = f.earlierTarget();
    assert.throws(() => f.redo({ ...target, revision: 2 }), { code: 'MESSAGE_REVISION_CONFLICT' });
    f.store.mutateMessage(topic.key, principal, 'edit-tail-1', f.original[3], { revision: 1, delete: false, text: 'edit' });
    assert.throws(() => f.redo(target), { code: 'CORE_REGENERATION_HISTORY_CHANGED' });
    assert.deepEqual(ids(f.store), f.original);
});

test('history edits after admission fence finalization without deleting any messages', t => {
    const f = fixture(t);
    const pending = f.redo(f.earlierTarget());
    f.store.mutateMessage(topic.key, principal, 'edit-tail-2', f.original[3], { revision: 1, delete: false, text: 'edit after admission' });
    f.saveFinal(pending.workId);
    f.reopen();
    f.store.recover(() => true);
    const work = f.store.work(pending.workId);
    assert.equal(work.status, 'failed');
    assert.equal(work.error_code, 'CORE_REGENERATION_HISTORY_CHANGED');
    assert.equal(work.pending_final_json, null);
    assert.deepEqual(ids(f.store), f.original);
});

test('a confirmed suffix cannot cross a context checkpoint', t => {
    const f = fixture(t);
    f.store.insertMessage({ id: 'checkpoint', key: topic.key, role: 'assistant', content: 'checkpoint', checkpoint: {} });
    const target = f.earlierTarget();
    target.expectedTail.push({ id: 'checkpoint', revision: 1 });
    assert.throws(() => f.redo(target), { code: 'CORE_CHECKPOINT_IMMUTABLE' });
    assert.deepEqual(ids(f.store), [...f.original, 'checkpoint']);
});
const testSource = fs.readFileSync(path.join(__dirname, '../../apps/server/core/service.js'), 'utf8');
const packetStart = testSource.indexOf('    async buildPacket(');
const packetEnd = testSource.indexOf('    async send(', packetStart);

test('an older-redo Work supplies only the prefix to the native request builder', async t => {
    const { runInNewContext } = require('node:vm');
    const f = fixture(t);
    const target = f.earlierTarget();
    const { workId } = f.redo(target);
    const work = f.store.work(workId);
    const service = runInNewContext('({' + testSource.slice(packetStart, packetEnd) + '})', {
        require: require('node:module').createRequire(require.resolve('../../apps/server/core/service.js')),
        native: require('../../apps/server/modules/requestExecutionContext'),
        failure: code => Object.assign(Error(code), { code }),
        effectiveRequest: async (history, _config, anchor) => {
            assert.equal(anchor, f.original[0]);
            return history.map(m => m.id);
        },
        sanitize: value => value,
        assertPortableContext() {},
        nativePacket: value => value
    });
    Object.assign(service, { store: f.store, desktopContext: { async prompt() {} },
        runner: { chat:{config:{}}, agentAssistant: { expandResults() {} } } });
    const config = JSON.parse(work.frozen_config_json);
    assert.deepEqual(await service.buildPacket(topic, work, config), [f.original[0]]);
    f.store.mutateMessage(topic.key, principal, 'edit-race-one', f.original[3],
        { revision: 1, delete: false, text: 'Concurrent edit' });
    await assert.rejects(service.buildPacket(topic, work, config), { code: 'CORE_REGENERATION_HISTORY_CHANGED' });
});

for (const variant of ['last', 'older']) {
    test(`${variant} redo rejects steering before any history or receipt changes and can finish`, t => {
        const f = fixture(t);
        const target = variant === 'older' ? f.earlierTarget() : { id: f.original[3], revision: 1 };
        const pending = f.redo(target);
        f.store.setState(pending.workId, 'running');
        const seq = f.store.head(topic.key);
        const rejectedId = 'steer-during-' + variant;
        assert.throws(() => f.store.steer(topic.key, principal, rejectedId, pending.workId, 'do not append'),
            { code: 'CORE_REGENERATION_STEERING_FORBIDDEN', status: 409 });
        assert.equal(f.store.head(topic.key), seq);
        assert.equal(f.store.work(pending.workId).steering_count, 0);
        assert.equal(f.store.steeringReceipt(topic.key, principal, rejectedId, pending.workId), null);
        assert.deepEqual(ids(f.store), f.original);
        const result = f.finish(pending.workId);
        assert.equal(result.status, 'completed');
        assert.deepEqual(ids(f.store), [...f.original.slice(0, variant === 'older' ? 1 : 3), result.replyId]);
    });
}

test('ordinary steering keeps its receipt and accepted deliveries replay even when new steering is disabled', t => {
    const f = fixture(t);
    const pending = f.store.admit(topic, principal, 'ordinary-work', { text: 'start' }, () => ({ config: {} }));
    f.store.setState(pending.workId, 'running');
    const requestId = 'accepted-steering';
    const accepted = f.store.steer(topic.key, principal, requestId, pending.workId, 'ordinary follow-up');
    assert.equal(f.store.work(pending.workId).steering_count, 1);
    assert.deepEqual(f.store.steeringReceipt(topic.key, principal, requestId, pending.workId), { ...accepted, requestId });
    // Simulate a pre-upgrade receipt on a regeneration Work without resubmitting it.
    f.store.db.prepare('UPDATE works SET frozen_config_json=? WHERE id=?')
        .run(JSON.stringify({ regenerateReply: { id: f.original[3], revision: 1 } }), pending.workId);
    f.reopen();
    const seq = f.store.head(topic.key);
    assert.deepEqual(f.store.steer(topic.key, principal, requestId, pending.workId, 'ordinary follow-up'), accepted);
    assert.deepEqual(f.store.steeringReceipt(topic.key, principal, requestId, pending.workId), { ...accepted, requestId });
    assert.throws(() => f.store.steer(topic.key, principal, 'another-steering', pending.workId, 'new follow-up'),
        { code: 'CORE_REGENERATION_STEERING_FORBIDDEN' });
    assert.equal(f.store.head(topic.key), seq);
    assert.equal(f.store.work(pending.workId).steering_count, 1);
});

function regenerationService(store, prepare = async () => ({ assertCurrent() {}, config: {} })) {
    const { runInNewContext } = require('node:vm');
    const start = testSource.indexOf('    async regenerate(');
    const end = testSource.indexOf('    async invite(', start);
    const receiptStart = testSource.indexOf('    receipt(topic, principal, requestId)');
    const receiptEnd = testSource.indexOf('    compactionSource(', receiptStart);
    assert.ok(start >= 0 && end > start && receiptStart >= 0 && receiptEnd > receiptStart);
    const Fixture = runInNewContext('(class Fixture {' + testSource.slice(start, end) +
        testSource.slice(receiptStart, receiptEnd) + '})', {
        failure: (code, status = 409) => Object.assign(Error(code), { code, status })
    });
    return Object.assign(new Fixture(), { store, runner: { wake() {} }, prepareAdmissionConfiguration: prepare });
}

test('settlement wins against an in-flight redo and prevents its admission after restart', async t => {
    const f = fixture(t);
    const old = f.earlierTarget();
    const actor = { kind: 'desktop', principal };
    const requestId = 'late-regeneration';
    const counts = () => f.store.db.prepare('SELECT count(*) AS count FROM works').get().count;
    const before = counts();
    const started = Promise.withResolvers();
    const continueAdmission = Promise.withResolvers();
    const service = regenerationService(f.store, async () => {
        started.resolve();
        await continueAdmission.promise;
        return { assertCurrent() {}, config: {} };
    });

    const delayed = service.regenerate(topic, actor, requestId, old, () => {});
    await started.promise;
    // This edit makes the original confirmed tail stale without touching the target.
    f.store.mutateMessage(topic.key, principal, 'change-confirmed-tail', old.expectedTail[0].id,
        { revision: 1, text: 'new tail', delete: false });
    assert.equal(service.receipt(topic, principal, requestId), null);
    assert.equal(service.settleRegeneration(topic, actor, requestId, old).state, 'settled');
    continueAdmission.resolve();
    await assert.rejects(delayed, { code: 'CORE_REGENERATION_REQUEST_SETTLED' });
    assert.equal(counts(), before);
    assert.deepEqual(ids(f.store), f.original);

    f.reopen();
    const restarted = regenerationService(f.store);
    assert.equal(restarted.settleRegeneration(topic, actor, requestId, old).state, 'settled');
    await assert.rejects(restarted.regenerate(topic, actor, requestId, old, () => {}),
        { code: 'CORE_REGENERATION_REQUEST_SETTLED' });
    assert.equal(counts(), before);
    const confirmedAfterEdit = structuredClone(old);
    confirmedAfterEdit.expectedTail[0].revision = 2;
    await assert.rejects(restarted.regenerate(topic, actor, requestId, confirmedAfterEdit, () => {}),
        { code: 'REQUEST_ID_REUSED' });
    const next = await restarted.regenerate(topic, actor, 'confirmed-again', confirmedAfterEdit, () => {});
    assert.ok(next.workId);
    assert.equal(counts(), before + 1);
});

test('settlement of an already accepted redo returns its original Work before and after restart', async t => {
    const f = fixture(t);
    const actor = { kind: 'desktop', principal };
    const old = f.earlierTarget();
    const requestId = 'accepted-regeneration';
    const service = regenerationService(f.store);
    const work = await service.regenerate(topic, actor, requestId, old, () => {});
    const first = service.settleRegeneration(topic, actor, requestId, old);
    assert.equal(first.state, 'accepted');
    assert.equal(first.receipt.id, work.workId);
    assert.equal(first.receipt.requestId, requestId);
    f.reopen();
    const restarted = regenerationService(f.store);
    const second = restarted.settleRegeneration(topic, actor, requestId, old);
    assert.equal(second.state, 'accepted');
    assert.equal(second.receipt.id, work.workId);
    assert.equal((await restarted.regenerate(topic, actor, requestId, old, () => {})).workId, work.workId);
    assert.equal(f.store.db.prepare('SELECT count(*) AS count FROM works WHERE request_id=?').get(requestId).count, 1);
});

test('settlement is bound to the authenticated principal, topic and exact redo payload', async t => {
    const f = fixture(t);
    const service = regenerationService(f.store);
    const actor = { kind: 'desktop', principal };
    const old = f.earlierTarget();
    const requestId = 'scoped-regeneration';
    assert.equal(service.settleRegeneration(topic, { kind: 'desktop', principal: 'other-device' }, requestId, old).state, 'settled');
    const accepted = await service.regenerate(topic, actor, requestId, old, () => {});
    const otherTopic = { ...topic, key: 'another-topic' };
    assert.throws(() => service.settleRegeneration(otherTopic, actor, requestId, old), { code: 'REQUEST_ID_REUSED' });
    assert.throws(() => service.settleRegeneration(topic, actor, requestId, { ...old, revision: 2 }), { code: 'REQUEST_ID_REUSED' });
    assert.equal(service.settleRegeneration(topic, actor, requestId, old).receipt.id, accepted.workId);
});
