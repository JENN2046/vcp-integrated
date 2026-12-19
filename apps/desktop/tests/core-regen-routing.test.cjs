'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const source = fs.readFileSync(process.env.VCP_REGENERATE_RENDERER_SOURCE ||
    path.join(__dirname, '../modules/chatManager.js'), 'utf8');
const start = source.indexOf('    async function regenerateSharedReply(');
const end = source.indexOf('    async function handleSendMessage(', start);
assert.ok(start >= 0 && end > start);
const descriptor = { itemType: 'agent', itemId: 'test-agent', topicId: 'test-topic' };
const target = { id: 'test-reply', revision: 1, role: 'assistant' };

function fixture(authority, error, { history = [target], confirmed = false } = {}) {
    const calls = [];
    const confirmations = [];
    const regenerate = vm.runInNewContext('(' + source.slice(start, end) + ')', {
        structuredClone,
        itemSelectionGeneration: 0,
        topicSelectionGeneration: 0,
        disposed: false,
        currentSelectedItemRef: { get: () => ({ type: 'agent', id: descriptor.itemId }) },
        currentTopicIdRef: { get: () => descriptor.topicId },
        regenerationKey: value => JSON.stringify(value),
        sharedRegenerations: new Map(),
        executionAuthority: async () => authority.core ? { ...authority, redoAuthorityStamp: 'bound-fixture' } : authority,
        currentChatHistoryRef: { get: () => history },
        messagePreconditionValue: JSON.stringify,
        effectiveContextHistory: messages => messages,
        isContextCompacting: () => false,
        globalSettingsRef: { get: () => ({ vcpServerUrl: '' }) },
        electronAPI: { async prepareSharedSend(input) {
            calls.push(input);
            return error ? { success: false, error } : { handled: true, coreRegenerated: true, workId: 'work-1' };
        } },
        window: {},
        crypto: require('node:crypto'),
        uiHelper: { showToastNotification() {}, async showConfirmDialog(prompt) { confirmations.push(prompt); return confirmed; } },
        notifySendStateChanged() {}
    });
    return { run: (selected=target) => regenerate(descriptor, selected), calls, confirmations };
}

test('Core redo uses the topic authority and works without a legacy VCP URL', async () => {
    const probe = fixture({ kind: 'shared', core: true });
    const result = await probe.run();
    assert.equal(result.handled, true);
    assert.equal(probe.calls.length, 1);
    assert.equal(probe.calls[0].targetMessage.revision, 1);
    assert.equal(probe.calls[0].kind, 'regenerate');
    assert.equal(probe.calls[0].redoAuthorityStamp, 'bound-fixture');
});

test('a non-Core shared route still requires its VCP URL', async () => {
    const probe = fixture({ kind: 'shared', core: false });
    await assert.rejects(probe.run(), { code: 'VCP_SERVER_URL_REQUIRED' });
    assert.equal(probe.calls.length, 0);
});

test('a native local topic still falls back to the existing local handler', async () => {
    const probe = fixture({ kind: 'local' });
    assert.equal((await probe.run()).handled, false);
    assert.equal(probe.calls.length, 0);
});

test('Core admission errors retain their actual error code', async () => {
    const probe = fixture({ kind: 'shared', core: true }, 'MESSAGE_REVISION_CONFLICT');
    await assert.rejects(probe.run(), { code: 'MESSAGE_REVISION_CONFLICT' });
    assert.equal(probe.calls.length, 1);
});

test('an older Core reply sends the exact confirmed suffix, and cancellation sends nothing', async () => {
    const history = [target, { id: 'later-user', revision: 2, role: 'user' }, { id: 'later-assistant', revision: 1, role: 'assistant' }];
    const authority = { kind: 'shared', core: true };
    const cancelled = fixture(authority, undefined, { history });
    await cancelled.run();
    assert.match(cancelled.confirmations[0], /2 条/);
    assert.equal(cancelled.calls.length, 0);

    const accepted = fixture(authority, undefined, { history, confirmed: true });
    await accepted.run();
    assert.equal(JSON.stringify(accepted.calls[0].expectedTail), JSON.stringify([
        { id: 'later-user', revision: 2 }, { id: 'later-assistant', revision: 1 }
    ]));
});

test('only an unanswered user question with an all-notice tail can be re-answered',async()=>{
    const q={id:'question',role:'user',revision:1};
    const notice={id:'notice',role:'assistant',revision:1,missingReplyNotice:true};
    const core={kind:'shared',core:true};
    const history=[q,notice];
    const cancelled=fixture(core,null,{history});
    await cancelled.run(q);
    assert.equal(cancelled.calls.length,0);
    const ok=fixture(core,null,{history,confirmed:true});
    await assert.rejects(ok.run(notice),{code:'SHARED_REGENERATION_TARGET_UNAVAILABLE'});
    await ok.run(q);
    assert.equal(ok.calls.length,1);
    assert.equal(ok.calls[0].targetId,q.id);
    assert.equal(ok.calls[0].expectedTail[0].id,notice.id);
    assert.doesNotMatch(ok.confirmations[0],/删除/);
    const stale=fixture(core,null,{history:[...history,target],confirmed:true});
    await assert.rejects(stale.run(q),{code:'CORE_REGENERATION_HISTORY_CHANGED'});
    assert.equal(stale.calls.length,0);
});
