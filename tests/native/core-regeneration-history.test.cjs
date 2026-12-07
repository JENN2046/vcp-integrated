'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { CoreStore } = require('../../apps/server/core/store');

const topic = { workspace: 'personal', key: 'topic', ownerId: 'agent', ownerType: 'agent' };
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
        runner: { agentAssistant: { expandResults() {} } } });
    const config = JSON.parse(work.frozen_config_json);
    assert.deepEqual(await service.buildPacket(topic, work, config), [f.original[0]]);
    f.store.mutateMessage(topic.key, principal, 'edit-race-one', f.original[3],
        { revision: 1, delete: false, text: 'Concurrent edit' });
    await assert.rejects(service.buildPacket(topic, work, config), { code: 'CORE_REGENERATION_HISTORY_CHANGED' });
});
