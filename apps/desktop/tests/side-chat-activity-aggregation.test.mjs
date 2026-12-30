import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sideChatQueue } from './helpers/side-chat-history.mjs';
import fsExtra from 'fs-extra';
import trustedSenderFixture from './helpers/trusted-main-sender.cjs';
import sideChatHandlers from '../modules/ipc/sideChatHandlers.js';

async function setupSideChatWithQueue(t, agentId) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-sidechat-activity-'));
    const events = [];
    const queue = await sideChatQueue(t, root, { [agentId]: ['topic-parent', 'empty', 'deleted'] });
    queue.onActivity = event => events.push(event);
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const trusted = trustedSenderFixture.createTrustedMainSender();
    const handlers = new Map();
    sideChatHandlers.initialize({
        USER_DATA_DIR: root,
        historyMutationQueue: queue,
        getMainWindow: () => trusted.mainWindow,
        ipcMain: { handle: (c, h) => handlers.set(c, h), removeHandler() {} },
    });
    const call = (channel, ...args) => handlers.get(channel)(trusted.event, ...args);
    return { root, queue, events, call };
}

async function bindSideChat(call, { agentId, parentTopicId, childTopicId, forkFromTopicId = null, rootTopicId = childTopicId, depth = 0 }) {
    const res = await call('side-chat:save-metadata', {
        parent: { itemType: 'agent', itemId: agentId, topicId: parentTopicId },
        child: { itemType: 'agent', itemId: agentId, topicId: childTopicId },
        title: `branch-${childTopicId}`,
        contextMode: 'parent-snapshot',
        rootTopicId,
        forkFromTopicId,
        depth,
    });
    assert.equal(res.success, true);
}

test('deleting an active side chat rolls back parent topic activity and keeps exact IPC return shape', async t => {
    const agentId = 'agent-del';
    const { queue, events, call } = await setupSideChatWithQueue(t, agentId);
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1000 },
    ]);

    const sideA = await call('side-chat:create-child', agentId);
    const sideB = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: sideA.topicId });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: sideB.topicId });

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: sideA.topicId }, [
        { role: 'assistant', timestamp: 5000 },
    ]);
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: sideB.topicId }, [
        { role: 'assistant', timestamp: 3000 },
    ]);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 5000 });

    // 删除最活跃的 sideA：严格保持返回值结构，并准确回退到 sideB 的 3000
    events.length = 0;
    const delA = await call('side-chat:delete-child', agentId, sideA.topicId);
    assert.deepEqual(delA, { success: true, removed: true });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 3000 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 3000]]);

    // 再删 sideB：准确回退到主话题自己的 1000
    events.length = 0;
    const delB = await call('side-chat:delete-child', agentId, sideB.topicId);
    assert.deepEqual(delB, { success: true, removed: true });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 1000 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 1000]]);
});

test('cascading delete rolls back parent activity even when deepest fractal branch was newest', async t => {
    const agentId = 'agent-cascade';
    const { queue, events, call } = await setupSideChatWithQueue(t, agentId);
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1500 },
    ]);

    const rootSide = await call('side-chat:create-child', agentId);
    const midSide = await call('side-chat:create-child', agentId);
    const leafSide = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: rootSide.topicId, depth: 0 });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: midSide.topicId, rootTopicId: rootSide.topicId, forkFromTopicId: rootSide.topicId, depth: 1 });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: leafSide.topicId, rootTopicId: rootSide.topicId, forkFromTopicId: midSide.topicId, depth: 2 });

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: leafSide.topicId }, [
        { role: 'user', timestamp: 9000 },
    ]);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 9000 });

    events.length = 0;
    const res = await call('side-chat:delete-child', agentId, rootSide.topicId);
    assert.deepEqual(res, { success: true, removed: true, cascaded: 2 });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 1500 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 1500]]);
});

test('CASCADE_PARTIAL_FAILED after removing a hotter descendant still invalidates cache and refreshes parent activity', async t => {
    const agentId = 'agent-partial';
    const { root, queue, events, call } = await setupSideChatWithQueue(t, agentId);
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1000 },
    ]);

    const rootSide = await call('side-chat:create-child', agentId);
    const midSide = await call('side-chat:create-child', agentId);
    const leafSide = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: rootSide.topicId, depth: 0 });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: midSide.topicId, rootTopicId: rootSide.topicId, forkFromTopicId: rootSide.topicId, depth: 1 });
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: leafSide.topicId, rootTopicId: rootSide.topicId, forkFromTopicId: midSide.topicId, depth: 2 });

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: midSide.topicId }, [
        { role: 'user', timestamp: 4000 },
    ]);
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: leafSide.topicId }, [
        { role: 'user', timestamp: 9500 },
    ]);
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 9500]]);

    // 后序删除先删 leafSide（9500），再删 midSide 时注入失败
    const midDir = path.join(root, agentId, 'topics', midSide.topicId);
    const originalRm = fsExtra.promises.rm;
    let failedOnMid = false;
    fsExtra.promises.rm = async (target, options) => {
        if (!failedOnMid && path.dirname(String(target)) === midDir) {
            failedOnMid = true;
            throw new Error('INJECTED_MID_FAIL');
        }
        return originalRm(target, options);
    };

    events.length = 0;
    let partialRes;
    try {
        partialRes = await call('side-chat:delete-child', agentId, rootSide.topicId);
    } finally {
        fsExtra.promises.rm = originalRm;
    }

    assert.equal(failedOnMid, true);
    assert.equal(partialRes.success, false);
    assert.equal(partialRes.error, 'CASCADE_PARTIAL_FAILED');
    assert.equal(partialRes.cascaded, 1);
    assert.equal(partialRes.failed[0].topicId, midSide.topicId);
    // Integrated 在删除磁盘内容前先持久标记 historyDeleting，半删的 midSide 不能参与排序。
    assert.equal((await fsExtra.readJson(path.join(midDir, 'sidechat-child.json'))).historyDeleting, true);
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 1000 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 1000]]);
});

test('refreshTopicActivity failure never breaks side-chat:delete-child IPC response', async t => {
    const agentId = 'agent-refresh-err';
    const { queue, call } = await setupSideChatWithQueue(t, agentId);
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [{ role: 'user', timestamp: 1000 }]);
    const side = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parentId, childTopicId: side.topicId });

    queue.refreshTopicActivity = async () => {
        throw new Error('REFRESH_BOOM');
    };
    const res = await call('side-chat:delete-child', agentId, side.topicId);
    assert.deepEqual(res, { success: true, removed: true });
});

test('missing marker.parentTopicId falls back to sidechat-metadata.json in both delete-child and removeSideChatChildrenOfParent', async t => {
    const agentId = 'agent-meta-fallback';
    const { root, queue, events, call } = await setupSideChatWithQueue(t, agentId);
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [{ role: 'user', timestamp: 1000 }]);

    const createFallbackChild = async (topicId, timestamp) => {
        const dir = path.join(root, agentId, 'topics', topicId);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'sidechat-child.json'), JSON.stringify({
            schemaVersion: 1,
            ephemeral: true,
            agentId,
            topicId,
            parentTopicId: null,
            createdAt: Date.now(),
        }));
        await fs.writeFile(path.join(dir, 'sidechat-metadata.json'), JSON.stringify({
            schemaVersion: 1,
            parent: { itemType: 'agent', itemId: agentId, topicId: parentId },
            child: { itemType: 'agent', itemId: agentId, topicId },
        }));
        await fs.writeFile(path.join(dir, 'history.json'), JSON.stringify([
            { role: 'assistant', timestamp },
        ]));
        return dir;
    };

    const childAId = 'sidechat_1700000000501_fb0001';
    const childBId = 'sidechat_1700000000502_fb0002';
    const childADir = await createFallbackChild(childAId, 8000);
    const childBDir = await createFallbackChild(childBId, 4000);

    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 8000]]);

    // 1. delete-child 通过 metadata 回退识别归属，删除 childA 后准确回退父话题活跃时间到 childB (4000)
    events.length = 0;
    const delA = await call('side-chat:delete-child', agentId, childAId);
    assert.deepEqual(delA, { success: true, removed: true });
    await assert.rejects(fs.stat(childADir), { code: 'ENOENT' });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 4000 });

    // 2. removeSideChatChildrenOfParent 同样通过 metadata 回退清理 childB 并清缓存
    const cacheKeyOf = filePath => {
        const resolved = path.resolve(filePath);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const childBHistoryKey = cacheKeyOf(path.join(childBDir, 'history.json'));
    assert.equal(queue.activityCache.has(childBHistoryKey), true, 'childB history should be cached before removal');
    const removedCount = await sideChatHandlers.removeSideChatChildrenOfParent({
        USER_DATA_DIR: root,
        agentId,
        parentTopicId: parentId,
        historyMutationQueue: queue,
    });
    assert.equal(removedCount, 1);
    await assert.rejects(fs.stat(childBDir), { code: 'ENOENT' });
    assert.equal(queue.activityCache.has(childBHistoryKey), false, 'childB activityCache entry must be cleared after removal');
});

test('root delete-child half-removal error still clears cache and refreshes parent activity after create-snapshot binding', async t => {
    const agentId = 'agent-root-half-rm';
    const { root, queue, events, call } = await setupSideChatWithQueue(t, agentId);
    const parentId = 'topic-parent';
    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: parentId }, [
        { role: 'user', timestamp: 1000 },
    ]);

    const side = await call('side-chat:create-child', agentId);
    assert.equal(side.success, true);

    // 通过 create-snapshot 原子绑定 parentTopicId，验证 marker 已落盘且无临时文件残留
    const snapRes = await call('side-chat:create-snapshot', agentId, parentId, side.topicId);
    assert.equal(snapRes.success, true);
    const sideDir = path.join(root, agentId, 'topics', side.topicId);
    const markerAfterSnap = await fsExtra.readJson(path.join(sideDir, 'sidechat-child.json'));
    assert.equal(markerAfterSnap.parentTopicId, parentId);
    const dirEntries = await fs.readdir(sideDir);
    assert.equal(dirEntries.some(name => name.endsWith('.tmp')), false);

    await queue.replace({ itemId: agentId, itemType: 'agent', topicId: side.topicId }, [
        { role: 'assistant', timestamp: 7000 },
    ]);
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 7000]]);

    const cacheKeyOf = filePath => {
        const resolved = path.resolve(filePath);
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    const sideHistoryKey = cacheKeyOf(path.join(sideDir, 'history.json'));
    assert.equal(queue.activityCache.has(sideHistoryKey), true);

    // 模拟根删除半删失败：history.json 已删，删到 sidechat-child.json 时抛错
    const originalRm = fsExtra.promises.rm;
    let injectedFailure = false;
    fsExtra.promises.rm = async (target, options) => {
        if (!injectedFailure && path.resolve(String(target)) === path.resolve(sideDir, 'sidechat-child.json')) {
            injectedFailure = true;
            throw new Error('INJECTED_ROOT_HALF_REMOVE');
        }
        return originalRm(target, options);
    };

    events.length = 0;
    let delRes;
    try {
        delRes = await call('side-chat:delete-child', agentId, side.topicId);
    } finally {
        fsExtra.promises.rm = originalRm;
    }

    assert.equal(injectedFailure, true);
    assert.deepEqual(delRes, { success: false, error: 'INJECTED_ROOT_HALF_REMOVE' });
    // 内层 finally 已清掉侧聊缓存，外层 finally 已刷新父话题活跃时间回退到主话题 (1000)
    assert.equal(queue.activityCache.has(sideHistoryKey), false);
    assert.deepEqual(await call('side-chat:delete-child', agentId, side.topicId), { success: true, removed: true });
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parentId, time: 1000 });
    assert.deepEqual(await queue.getActivityTimes(agentId, [parentId]), [[parentId, 1000]]);
});

test('Core batch plus local fractal activity survives missing parent directories, excludes deleted parents and ignores shadow files', async t => {
    const agentId = 'agent-core';
    const { root, queue, events, call } = await setupSideChatWithQueue(t, agentId);
    const requests = [];
    queue.coreClient = {
        owns: () => true,
        async getActivityTimes(id, ids, type) {
            requests.push([id, ids, type]);
            return ids.filter(id => id !== 'deleted').map(id => [id, id === 'empty' ? 0 : 900]);
        }
    };
    const parent = 'topic-parent';
    const child = await call('side-chat:create-child', agentId);
    const d = { itemId: agentId, topicId: child.topicId };
    await assert.rejects(queue.assertSideChat(d), /SIDE_CHAT_CHILD_UNVERIFIED/);
    await bindSideChat(call, { agentId, parentTopicId: parent, childTopicId: d.topicId });
    assert.equal((await queue.assertSideChat(d)).parentTopicId, parent);
    await queue.replace(d, [{ role: 'assistant', timestamp: 3000 }]);
    await Promise.all(queue.activityPublishChains.values());
    assert.deepEqual(events.at(-1), { itemId: agentId, itemType: 'agent', topicId: parent, time: 3000 });
    requests.length = 0;
    const ids = [parent, 'empty', 'deleted'];
    await fsExtra.outputJson(queue.getHistoryPath(agentId, 'empty'), [{ role: 'user', timestamp: 99999 }]);
    assert.deepEqual(await queue.getActivityTimes(agentId, ids), [[parent, 3000], ['empty', 0]]);
    assert.deepEqual(requests, [[agentId, ids, 'agent']]);
    await queue.refreshTopicActivity(agentId, parent, { coreTime: 6000 });
    assert.equal(events.at(-1).time, 6000);
    await queue.refreshTopicActivity(agentId, parent, { coreTime: 0 });
    assert.equal(events.at(-1).time, 3000);
    assert.equal(requests.length, 1);
    await queue.refreshTopicActivity(agentId, parent, { itemType: 'group', coreTime: 0 });
    assert.equal(events.at(-1).time, 0);
    await assert.rejects(fs.stat(path.join(root, agentId, 'topics', parent)), { code: 'ENOENT' });
    assert.deepEqual(await call('side-chat:delete-child', agentId, d.topicId), { success: true, removed: true });
    assert.equal(events.at(-1).time, 900);
    await assert.rejects(queue.assertSideChat(d), /HISTORY_DELETION_FENCED/);
});

test('slow, obsolete and failed Core refreshes cannot delay side writes, emit stale activity or poison the next refresh', async t => {
    const agentId = 'agent-delayed', parent = 'topic-parent';
    const { queue, events, call } = await setupSideChatWithQueue(t, agentId);
    const child = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parent, childTopicId: child.topicId });
    const delayed = Promise.withResolvers();
    queue.coreClient = { owns: () => true, getActivityTimes: () => delayed.promise };
    const saved = await queue.replace({ itemId: agentId, topicId: child.topicId }, [{ role: 'user', timestamp: 10 }]);
    assert.equal(saved.success, true);
    const latest = queue.refreshTopicActivity(agentId, parent, { coreTime: 0 });
    delayed.resolve([[parent, 500]]);
    await latest;
    assert.deepEqual(events.map(e => e.time), [10]);
    queue.coreClient.getActivityTimes = async () => { throw new Error('NETWORK_UNAVAILABLE'); };
    await queue.refreshTopicActivity(agentId, parent);
    await queue.refreshTopicActivity(agentId, parent, { coreTime: 20 });
    assert.deepEqual(events.map(e => e.time), [10, 20]);
});

test('exact Core cleanup ignores foreign, linked, malformed, unbound and abandoned directories and retries half-deleted marked children', async t => {
    const agentId = 'agent-exact', parent = 'topic-parent';
    const { root, queue, events, call } = await setupSideChatWithQueue(t, agentId);
    const topics = path.join(root, agentId, 'topics');
    const side = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parent, childTopicId: side.topicId });
    const markerPath = id => path.join(topics, id, 'sidechat-child.json');
    const saved = await fsExtra.readJson(markerPath(side.topicId));
    for (const [topicId, overrides] of [['sidechat_1_a', { agentId: 'foreign' }], ['sidechat_2_b', { parentTopicId: 'other' }],
        ['sidechat_3_c', { parentTopicId: null, createdAt: 1 }], ['sidechat_4_d', { ephemeral: false }]]) {
        await fsExtra.outputJson(markerPath(topicId), { ...saved, topicId, ...overrides });
        await fsExtra.outputJson(queue.getHistoryPath(agentId, topicId), overrides.parentTopicId === null ? [] : [{ role: 'user', timestamp: 50000 }]);
    }
    await fs.mkdir(path.join(topics, 'sidechat_5_e'));
    await fs.mkdir(path.join(topics, 'sidechat_6_f'));
    const outside = path.join(root, 'unrelated.json');
    await fsExtra.outputJson(outside, { ...saved, topicId: 'sidechat_6_f' });
    await fs.link(outside, markerPath('sidechat_6_f'));
    await fsExtra.writeJson(markerPath(side.topicId), { ...saved, historyDeleting: true });
    await fsExtra.writeJson(queue.getHistoryPath(agentId, side.topicId), [{ role: 'user', timestamp: 50000 }]);
    assert.deepEqual(await queue.getActivityTimes(agentId, [parent]), [[parent, 0]]);
    const cleanup = () => sideChatHandlers.removeSideChatChildrenOfParent({
        USER_DATA_DIR: root, agentId, parentTopicId: parent, historyMutationQueue: queue, exactOnly: true
    });
    assert.equal(await cleanup(), 1);
    assert.equal(await cleanup(), 0);
    assert.deepEqual((await fs.readdir(topics)).sort(), ['sidechat_1_a','sidechat_2_b','sidechat_3_c','sidechat_4_d','sidechat_5_e','sidechat_6_f']);
    assert.equal(events.length, 0);
});

test('only persisted conversation activity is cached, a same-size atomic replacement invalidates it', async t => {
    const agentId = 'agent-cache', parent = 'topic-parent';
    const { queue } = await setupSideChatWithQueue(t, agentId);
    const file = queue.getHistoryPath(agentId, parent);
    const read = () => queue.getActivityTimes(agentId, [parent]);
    await fsExtra.outputJson(file, [{ role: 'assistant', timestamp: 20 }]);
    assert.deepEqual(await read(), [[parent, 20]]);
    const before = await fs.stat(file);
    await fsExtra.outputJson(file + '.new', [{ role: 'assistant', timestamp: 40 }]);
    await fs.utimes(file + '.new', before.atime, before.mtime);
    await fs.rename(file + '.new', file);
    assert.deepEqual(await read(), [[parent, 40]]);
    assert.deepEqual(Object.keys([...queue.activityCache.values()][0]).sort(), ['stamp', 'time']);
    await fsExtra.writeJson(file, [{ role: 'user' }, { role: 'tool', timestamp: 1000 }]);
    assert.deepEqual(await read(), [[parent, 1]]);
    queue.invalidateCache({ itemId: agentId });
    assert.equal(queue.activityCache.size, 0);
});

test('Core cleanup discards an earlier in-flight parent activity event', async t => {
    const agentId = 'agent-stale';
    const { root, queue, events } = await setupSideChatWithQueue(t, agentId);
    const delayed = Promise.withResolvers(), read = Promise.withResolvers();
    queue.coreClient = { owns: () => true, getActivityTimes: () => { read.resolve(); return delayed.promise; } };
    const pending = queue.refreshTopicActivity(agentId, 'topic-parent');
    await read.promise;
    await sideChatHandlers.removeSideChatChildrenOfParent({
        USER_DATA_DIR: root, agentId, parentTopicId: 'topic-parent', historyMutationQueue: queue, exactOnly: true
    });
    delayed.resolve([['topic-parent', 9999]]);
    await pending;
    assert.deepEqual(events, []);
});

test('snapshot uses Core for formal topics even with a stray marker and never routes a missing child to Core', async t => {
    const agentId = 'agent-snapshot', parent = 'topic-parent';
    const { queue, call } = await setupSideChatWithQueue(t, agentId);
    const side = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parent, childTopicId: side.topicId });
    const d = { itemId: agentId, topicId: side.topicId };
    await queue.replace(d, [{ role: 'user', content: 'local' }]);
    await fsExtra.outputJson(path.join(path.dirname(queue.getHistoryPath(agentId, parent)), 'sidechat-child.json'), {});
    const calls = [];
    queue.coreClient = {
        owns: () => true,
        history: async target => { calls.push(target.topicId); return { history: [{ role: 'user', content: 'formal' }] }; }
    };
    const snapshot = topicId => call('side-chat:create-snapshot', agentId, topicId);
    assert.equal((await snapshot(parent)).messages[0].content, 'formal');
    assert.equal((await snapshot(side.topicId)).messages[0].content, 'local');
    assert.equal((await snapshot('sidechat_2_ac')).success, false);
    assert.deepEqual(calls, [parent]);
});

test('deleting a parent drains an active child write and prevents late recreation without re-entering the queue', { timeout: 5000 }, async t => {
    const agentId = 'agent-drain', parent = 'topic-parent';
    const { root, queue, call } = await setupSideChatWithQueue(t, agentId);
    const side = await call('side-chat:create-child', agentId);
    await bindSideChat(call, { agentId, parentTopicId: parent, childTopicId: side.topicId });
    const d = { itemId: agentId, topicId: side.topicId };
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), fenced = Promise.withResolvers();
    queue.commitFault = async stage => {
        if (stage === 'before-publish') { entered.resolve(); await release.promise; }
        if (stage === 'deletion-fenced') fenced.resolve();
    };
    const writing = queue.replace(d, [{ role: 'assistant', timestamp: 22 }]);
    await entered.promise;
    const deletion = sideChatHandlers.removeSideChatChildrenOfParent({
        USER_DATA_DIR: root, agentId, parentTopicId: parent, historyMutationQueue: queue, exactOnly: true
    });
    await fenced.promise;
    release.resolve();
    await writing;
    assert.equal(await deletion, 1);
    await assert.rejects(queue.replace(d, [{ role: 'assistant', timestamp: 33 }]), /HISTORY_DELETION_FENCED/);
    await assert.rejects(fs.stat(path.dirname(queue.getHistoryPath(agentId, side.topicId))), { code: 'ENOENT' });
});
