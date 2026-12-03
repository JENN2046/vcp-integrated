'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { setImmediate: tick } = require('node:timers/promises');
const { test } = require('node:test');
const { CoreSingleClient } = require('../modules/services/nativeSync/coreSingleClient');
const { approvalDetails, createTrustedApprovalDelivery } =
    require('../modules/services/trustedConversation/trustedApprovalDelivery.cjs');

const origin = 'https://core.example';
const workspace = 'personal';
const target = { requestId: 'approve-test-01', toolName: 'DailyNote',
    args: { command: 'update', fileName: 'qa/2026-test.txt', newString: '精确内容\n换行' } };
const request = {
    workId: 'work-test-01', hostApprovalRequestId: target.requestId, toolName: target.toolName, command: 'update',
    targetDigest: createHash('sha256').update(JSON.stringify([target.toolName, target.args])).digest('hex'),
    expiresAt: 6000, requiresTrustedHumanAuthorization: true
};

function fixture(t, { focus = true, review = async event => approvalDetails(target, event) } = {}) {
    let foreground = focus;
    let now = 1000;
    const opened = [], notified = [], errors = [];
    const delivery = createTrustedApprovalDelivery({
        canOpen: () => foreground, isForeground: () => foreground, now: () => now,
        prepare: review, onError: error => errors.push(error),
        async open(_item, details, isCurrent) { opened.push({ details, isCurrent }); },
        notify(activate) {
            const notification = { closed: false, close() { this.closed = true; },
                async click() {
                    if (!activate()) return;
                    foreground = true;
                    await delivery.foreground();
                }
            };
            notified.push(notification);
            return notification;
        }
    });
    t.after(() => delivery.clear());
    const client = {
        runtime: { notifyTrustedApproval: (type, event) => delivery.onEvent(type, event, origin, workspace),
            notifyExecutionStatus() {} },
        topic: () => ({ ownerId: 'qa', topicId: 'test' }), previews: new Map()
    };
    return { opened, notified, errors, advance: time => { now = time; },
        async event(type = 'approval_requested', value = request) {
            CoreSingleClient.prototype.onEvent.call(client, { sharedId: 'qa' }, value, type);
            await tick();
        }
    };
}

test('an authenticated topic event opens one foreground review with the exact Work, request, file, and parameters', async t => {
    const f = fixture(t);
    await f.event();
    await f.event();
    assert.equal(f.notified.length, 0);
    assert.equal(f.opened.length, 1);
    assert.match(f.opened[0].details, /Work · work-test-01/);
    assert.match(f.opened[0].details, /approve-test-01/);
    assert.match(f.opened[0].details, /DailyNote/);
    assert.deepEqual(JSON.parse(f.opened[0].details.split('\n\n')[1]), target.args);
    await f.event('approval_settled');
    assert.equal(f.opened[0].isCurrent(), false);
});

test('a background notification opens the exact review only on click', async t => {
    const f = fixture(t, { focus: false });
    await f.event();
    assert.equal(f.opened.length, 0);
    assert.equal(f.notified.length, 1);
    await f.notified[0].click();
    await f.notified[0].click();
    assert.equal(f.opened.length, 1);
    assert.equal(f.notified[0].closed, true);
});

test('settled or expired requests cannot reopen from a notification', async t => {
    const settled = fixture(t, { focus: false });
    await settled.event();
    await settled.event('approval_settled');
    assert.equal(settled.notified[0].closed, true);
    await settled.notified[0].click();
    assert.equal(settled.opened.length, 0);
    const expired = fixture(t, { focus: false });
    await expired.event();
    expired.advance(request.expiresAt);
    await expired.notified[0].click();
    assert.equal(expired.opened.length, 0);
});

test('ordinary, unadmitted, and mismatched requests do not open or notify', async t => {
    const ordinary = fixture(t);
    await ordinary.event('approval_requested', { ...request, requiresTrustedHumanAuthorization: false });
    assert.equal(ordinary.opened.length, 0);
    const unadmitted = fixture(t, { focus: false, review: async () => null });
    await unadmitted.event();
    assert.equal(unadmitted.notified.length, 0);
    const mismatch = fixture(t, { focus: false });
    await mismatch.event('approval_requested', { ...request, targetDigest: '0'.repeat(64) });
    assert.equal(mismatch.notified.length, 0);
    assert.equal(mismatch.errors[0]?.code, 'TRUSTED_APPROVAL_TARGET_INVALID');
});
