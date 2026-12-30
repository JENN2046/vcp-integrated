import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createChatSurface } from '../modules/chat/chatSurface.js';
import { createSurfaceConversation } from '../modules/chat/surfaceConversation.js';
import sideChatPreload from '../preloads/api/sideChat.js';
import { HistoryAuthority } from '../modules/services/historyAuthority.js';
import { sideChatQueue } from './helpers/side-chat-history.mjs';
import senderFixture from './helpers/trusted-main-sender.cjs';
import { initialize } from '../modules/ipc/sideChatHandlers.js';
import { createSideChatDescriptor } from '../modules/chat/sideChatSessionService.js';
import { createSideChatWiring } from '../modules/renderer/sideChatWiring.js';

async function setup(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-side-restore-'));
    const queue = await sideChatQueue(t, dir);
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await fs.mkdir(queue.ownerDirectories.group);
    const authority = new HistoryAuthority({ queue, noChildConfirmed: true });
    await authority.refresh();
    const trusted = senderFixture.createTrustedMainSender();
    const handlers = new Map();
    initialize({
        USER_DATA_DIR: dir, historyMutationQueue: queue, mainWindow: trusted.mainWindow,
        ipcMain: { handle: (name, fn) => handlers.set(name, fn), removeHandler() {} },
    });
    const call = (name, ...args) => handlers.get('side-chat:' + name)(trusted.event, ...args);
    const parent = { itemId: 'agent', topicId: 'parent', itemType: 'agent' };
    const create = async (fork = null, open = true) => {
        const result = await call('create-child', 'agent');
        assert.equal(result.success, true);
        const descriptor = createSideChatDescriptor({
            parent, childTopicId: result.topicId, open,
            forkFromTopicId: fork?.child.topicId, rootTopicId: fork?.rootTopicId,
        });
        assert.equal((await call('save-metadata', descriptor)).success, true);
        return descriptor;
    };
    const dom = new JSDOM('', { url: 'https://side.test/' });
    const api = {
        listSideChatMetadata: (...args) => call('list-metadata', ...args),
        deleteSideChatChild: sideChatPreload.api.deleteSideChatChild.build({
            ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)(trusted.event, ...args) },
        }),
        getChatHistory: (itemId, topicId) => queue.read({ itemId, topicId, itemType: 'agent' }),
    };
    const tabs = [];
    const controller = { getSnapshot: () => ({ parent, tabs }), restoreTabs: rows => tabs.push(...rows) };
    const confirm = t.mock.fn(async () => false);
    const wiring = createSideChatWiring({
        selectedItemRef: { get: () => ({ id: 'agent', config: { model: 'fixture' } }) },
        chatRepository: { getHistory: async () => { throw new Error('load failed'); } },
        uiHelper: { showConfirmDialog: confirm }, chatManager: {},
        createRenderer: () => ({
            renderer: { renderHistory: async () => {} },
            conversation: { historyRef: { get: () => [] } },
            dispose() {},
        }),
        doc: dom.window.document, win: dom.window, chatAPI: api, getController: () => controller,
    });
    t.after(async () => {
        wiring.dispose();
        dom.window.close();
    });
    const ids = async () => (await call('list-metadata', 'agent', 'parent')).items.map(row => row.child.topicId).sort();
    return { queue, create, api, wiring, tabs, ids, dom, confirm, call };
}

test('restore and tab close keep an empty root and forks, including a closed descendant with history', async t => {
    const { queue, create, wiring, tabs, ids } = await setup(t);
    const root = await create();
    const child = await create(root);
    const leaf = await create(child, false);
    await queue.replace(leaf.child, [{ id: 'saved', role: 'user', content: 'kept', timestamp: 100 }]);
    await create(); // The ordinary isolated empty chat is still cleaned up.
    await wiring.restoreSessions('agent', 'parent');
    const expected = [root, child, leaf].map(d => d.child.topicId).sort();
    assert.deepEqual(await ids(), expected);
    assert.deepEqual(tabs.map(t => t.descriptor.child.topicId).sort(), [root.child.topicId, child.child.topicId].sort());
    tabs.length = 0;
    await wiring.onTabClosed(root);
    await wiring.onTabClosed(child);
    assert.deepEqual(await ids(), expected);
    assert.equal((await queue.read(leaf.child))[0].id, 'saved');
});

test('closing a root after a closed branch was added does not cascade through it', async t => {
    const { create, wiring, ids } = await setup(t);
    const root = await create();
    const leaf = await create(root, false);
    await wiring.onTabClosed(root);
    assert.deepEqual(await ids(), [root.child.topicId, leaf.child.topicId].sort());
});

test('unreadable history or topology is never treated as an empty disposable chat', async t => {
    const { create, wiring, tabs, ids, api } = await setup(t);
    const root = await create();
    const read = api.getChatHistory;
    api.getChatHistory = async () => { throw new Error('read interrupted'); };
    await wiring.restoreSessions('agent', 'parent');
    assert.equal(tabs[0]?.descriptor.child.topicId, root.child.topicId);
    tabs.length = 0;
    api.getChatHistory = async () => ({ error: 'read failed' });
    await wiring.onTabClosed(root);
    assert.deepEqual(await ids(), [root.child.topicId]);
    api.getChatHistory = read;
    api.listSideChatMetadata = async () => ({ success: false });
    await wiring.onTabClosed(root);
    assert.deepEqual(await ids(), [root.child.topicId]);
});

test('a mounted tab with a failed load asks before closing an unseen saved conversation', async t => {
    const { queue, create, wiring, dom, confirm } = await setup(t);
    const root = await create();
    await queue.replace(root.child, [{ id: 'saved', role: 'user', content: 'kept', timestamp: 100 }]);
    const handle = await wiring.provider.mountTab(root, dom.window.document.body);
    try {
        assert.deepEqual(await handle.requestClose(), { closed: false, reason: 'USER_CANCELED' });
        assert.equal(confirm.mock.callCount(), 1);
        assert.equal((await queue.read(root.child))[0].id, 'saved');
    } finally {
        await handle.dispose();
    }
});

test('a fork created while empty-history detection is pending protects the whole tree', async t => {
    const { create, wiring, ids, api } = await setup(t);
    const root = await create();
    let leaf;
    api.getChatHistory = async () => {
        leaf ??= await create(root, false);
        return [];
    };
    await wiring.restoreSessions('agent', 'parent');
    assert.deepEqual(await ids(), [root.child.topicId, leaf.child.topicId].sort());
});

test('a failed history DTO does not replace the current conversation with an empty array', async () => {
    const dom = new JSDOM('<main></main>');
    const conversation = createSurfaceConversation({ history: [{ id: 'saved' }] });
    const surface = createChatSurface({
        root: dom.window.document.querySelector('main'),
        renderer: { renderHistory: () => assert.fail('a failed read must not render') },
        repository: { getHistory: async () => ({ error: 'HISTORY_READ_FAILED' }) },
        conversation,
    });
    try {
        await assert.rejects(surface.loadHistory('agent', 'agent', 'child'), /HISTORY_READ_FAILED/);
        assert.deepEqual(conversation.historyRef.get(), [{ id: 'saved' }]);
    } finally {
        await surface.dispose();
        conversation.dispose();
        dom.window.close();
    }
});

test('a branch created after the last renderer check survives cleanup and only explicit deletion cascades', async t => {
    const { create, wiring, ids, api, tabs } = await setup(t);
    const root = await create();
    const remove = api.deleteSideChatChild;
    let leaf;
    api.deleteSideChatChild = async (...args) => {
        leaf = await create(root, false);
        return remove(...args);
    };
    await wiring.restoreSessions('agent', 'parent');
    assert.deepEqual(await ids(), [root.child.topicId, leaf.child.topicId].sort());
    assert.equal(tabs[0]?.descriptor.child.topicId, root.child.topicId);
    assert.deepEqual(await remove('agent', root.child.topicId, 'close'), { success: true, removed: false });
    assert.deepEqual(await remove('agent', leaf.child.topicId, 'empty'), { success: true, removed: false });
    assert.deepEqual(await remove('agent', root.child.topicId), { success: true, removed: true, cascaded: 1 });
    assert.deepEqual(await ids(), []);
});

test('empty cleanup drains an accepted write and skips without leaving a deletion fence', async t => {
    const { create, wiring, ids, api, queue, tabs } = await setup(t);
    const root = await create();
    const remove = api.deleteSideChatChild;
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const row = { id: 'accepted', role: 'user', content: 'keep', timestamp: 12 };
    api.deleteSideChatChild = async (...args) => {
        const write = queue.mutate(root.child, async () => {
            started.resolve();
            await release.promise;
            return [row];
        });
        await started.promise;
        const cleanup = remove(...args);
        release.resolve();
        await write;
        return cleanup;
    };
    await wiring.restoreSessions('agent', 'parent');
    assert.deepEqual(await ids(), [root.child.topicId]);
    assert.deepEqual(await queue.read(root.child), [row]);
    assert.equal(tabs[0]?.descriptor.child.topicId, root.child.topicId);
    await queue.replace(root.child, [{ ...row, content: 'still writable' }]);
    assert.equal(queue.diagnostics().fencedTargets, 0);
});

test('creation rollback removes only an empty uncommitted child, never a successfully saved chat', async t => {
    const { call, create, api, ids } = await setup(t);
    const provisional = await call('create-child', 'agent');
    const saved = await create();
    assert.deepEqual(await api.deleteSideChatChild('agent', provisional.topicId, 'rollback'),
        { success: true, removed: true });
    assert.deepEqual(await api.deleteSideChatChild('agent', saved.child.topicId, 'rollback'),
        { success: true, removed: false });
    assert.deepEqual(await ids(), [saved.child.topicId]);
});
