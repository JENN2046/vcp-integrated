'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const blocked = 'CORE_REGENERATION_STEERING_FORBIDDEN';

test('mobile retains the text after a definite redo steering refusal and never automatically resends', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../../apps/mobile/src/App.vue'), 'utf8');
    const start = source.indexOf('async function rejectSteering(');
    const end = source.indexOf('function canQuoteMessage(', start);
    assert.ok(start >= 0 && end > start);
    const scope = 'fixture/topic';
    const quote = { id: 'work-fixture' };
    const draft = { text: 'keep this text', revision: 1, taskQuote: quote, ordinaryEditId: 'edit-fixture' };
    const pending = new Map();
    const stored = { text: draft.text, quote };
    const calls = [];
    const context = { draftScope: scope, recovery: {} };
    const funcs = vm.runInNewContext(source.slice(start, end) + '\n({ sendCoreSteering, reconcileSteering })', {
        navigator: { locks: { request: async (_key, run) => run() } },
        localStorage: { removeItem: key => pending.delete(key) },
        steeringStoragePrefix: 'steering:',
        drafts: new Map([[scope, draft]]),
        currentTopic: { value: {} },
        composerDraft: { value: draft },
        busy: { value: false },
        notice: { value: '' },
        steeringStorageError: { value: '' },
        newSubmissionContext: () => context,
        sameView: () => true,
        syncSteeringDraft() {},
        readOrdinaryText: () => stored,
        rememberOrdinaryText: () => true,
        originalSteeringDraft: () => draft,
        sameSteering: (a, b) => a.requestId === b.requestId && a.workId === b.workId,
        writeSteeringDraft: (key, record) => pending.set('steering:' + key, { intent: record.coreSteering }),
        readSteeringDraft: key => pending.get('steering:' + key),
        steeringPath: (_topic, id) => '/works/' + id,
        crypto: require('node:crypto'),
        async api(url) {
            calls.push(url);
            throw Object.assign(Error(blocked), { code: blocked, status: 409 });
        },
        recoveryMessage: error => { throw error; },
        refresh() {}
    });
    await funcs.sendCoreSteering(quote);
    assert.equal(draft.text, 'keep this text');
    assert.equal(stored.text, 'keep this text');
    assert.equal(draft.taskQuote.rejected, true);
    assert.equal(draft.coreSteering, undefined);
    assert.equal(pending.size, 0);
    assert.match(draft.steeringDelivery, /草稿已保留.*重新回复结束后.*再发送/);
    await funcs.reconcileSteering({}, () => assert.fail('The refused intent must not be polled or resubmitted'), context);
    assert.deepEqual(calls, ['/works/work-fixture/steer']);
});

test('desktop preserves the draft and explains when to retry the refused steering request', async () => {
    const { createControlledWorkView } = await import('../../apps/desktop/modules/renderer/controlledWorkView.mjs');
    const nodes = [];
    const doc = { createElement(tag) {
        const node = { tag, children: [], style: {}, value: '', attrs: {},
            append(...children) { this.children.push(...children); },
            setAttribute(key, value) { this.attrs[key] = value; },
            addEventListener(_key, handler) { this.click = handler; },
            remove() {}
        };
        nodes.push(node);
        return node;
    } };
    const submitted = [];
    const view = createControlledWorkView({
        container: { ownerDocument: doc, before() {} }, execute() {},
        api: { async submitSharedSteering(input) { submitted.push(input); return { success: false, error: blocked }; } },
        refresh: () => assert.fail('Definite desktop refusal does not retry')
    });
    try {
        const scope = { ownerType: 'agent', ownerId: 'fixture', topicId: 'topic' };
        view.update({ enabled: true, readOnly: false, topic: scope, controlledTextAvailable: true,
            executions: [{ id: 'work-fixture', controlMode: 'text-only-v1' }] }, scope);
        const field = nodes.find(node => node.tag === 'textarea');
        field.value = 'keep this desktop text';
        await nodes.find(node => node.textContent === '补充到此任务').click();
        assert.equal(submitted.length, 1);
        assert.equal(field.value, 'keep this desktop text');
        assert.match(nodes.find(node => node.attrs.role === 'status').textContent, /输入已保留.*重新回复结束后再发送/);
    } finally {
        view.dispose();
    }
});
