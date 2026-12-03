'use strict';

const { createHash } = require('node:crypto');

function approvalDetails(target, event) {
    const { toolName, args } = target;
    const command = typeof args?.command === 'string' ? args.command.slice(0, 80) : null;
    if (event && (event.requestId !== target.requestId || event.toolName !== toolName || event.command !== command ||
        createHash('sha256').update(JSON.stringify([toolName, args])).digest('hex') !== event.targetDigest)) {
        throw Object.assign(Error('Approval target changed'), { code: 'TRUSTED_APPROVAL_TARGET_INVALID' });
    }
    const parameters = JSON.stringify(args, null, 2);
    if (!parameters || parameters.length > 2500) {
        throw Object.assign(Error('Approval parameters cannot be displayed in full'),
            { code: 'TRUSTED_APPROVAL_TARGET_INVALID' });
    }
    return (event ? 'Work · ' + event.workId + '\n' : '') +
        '审批 · ' + target.requestId + '\n工具 · ' + toolName + '\n\n' + parameters;
}

function createTrustedApprovalDelivery({ isForeground, canOpen, prepare, notify, open, onError, now = Date.now }) {
    const pending = new Map();
    let draining = false;

    function remove(item) {
        if (pending.get(item.requestId) !== item) return;
        pending.delete(item.requestId);
        clearTimeout(item.timer);
        item.notification?.close();
    }

    function isCurrent(item) {
        return pending.get(item.requestId) === item && item.expiresAt > now();
    }

    function present(item) {
        item.state = 'queued';
        if (isForeground()) { void drain(); return; }
        item.state = 'notified';
        item.notification = notify(() => {
            if (!isCurrent(item) || item.state !== 'notified') return false;
            item.state = 'queued';
            return true;
        });
        if (!item.notification) item.state = 'queued';
    }

    async function drain() {
        if (draining || !canOpen()) return;
        const item = [...pending.values()].find(value => value.state === 'queued');
        if (!item) return;
        if (!isCurrent(item)) { remove(item); return drain(); }
        draining = true;
        item.state = 'presented';
        item.notification?.close();
        item.notification = null;
        try {
            if (await open(item, item.review, () => isCurrent(item)) === false && isCurrent(item)) present(item);
        } catch (error) {
            onError(error);
        } finally {
            if (item.state === 'presented') item.review = null;
            draining = false;
            void drain();
        }
    }

    async function deliver(item) {
        try {
            const review = await prepare(item);
            if (!isCurrent(item) || !review || item.state !== 'preparing') return;
            item.review = review;
            present(item);
        } catch (error) {
            item.review = null;
            onError(error);
        }
    }

    function onEvent(type, event, origin, workspace) {
        const requestId = event?.hostApprovalRequestId;
        const item = pending.get(requestId);
        if (type === 'approval_settled') {
            if (item?.workId === event.workId && item.origin === origin && item.workspace === workspace) remove(item);
            return;
        }
        if (item || type !== 'approval_requested' || event?.requiresTrustedHumanAuthorization !== true ||
            !/^approve-[A-Za-z0-9-]{1,128}$/.test(requestId || '') ||
            !/^[A-Za-z0-9_-]{1,128}$/.test(event.workId || '') ||
            !/^[0-9a-f]{64}$/.test(event.targetDigest || '') ||
            !Number.isSafeInteger(event.expiresAt) || event.expiresAt <= now()) return;
        const value = { ...event, requestId, origin, workspace, state: 'preparing' };
        pending.set(requestId, value);
        value.timer = setTimeout(() => remove(value), Math.min(event.expiresAt - now(), 2147483647));
        value.timer.unref?.();
        void deliver(value);
    }

    return {
        onEvent, foreground: drain,
        takeForManualReview(requestId, { origin, workspace }) {
            const item = pending.get(requestId);
            if (!item || !isCurrent(item) || item.origin !== origin || item.workspace !== workspace) return;
            item.state = 'presented';
            item.notification?.close();
            item.notification = null;
            item.review = null;
            return item;
        },
        clear() { for (const item of pending.values()) remove(item); }
    };
}

module.exports = { approvalDetails, createTrustedApprovalDelivery };
