const assert = require('node:assert/strict');
const test = require('node:test');
const { JSDOM } = require('jsdom');

async function fixture(t, initial, { activeId, local = false } = {}) {
    const dom = new JSDOM('<main><div id="chatMessages"><p id="topicTimestampBubble"></p></div></main>',
        { pretendToBeVisual: true });
    global.window = dom.window;
    global.document = window.document;
    const root = document.getElementById('chatMessages');
    const { chatManager } = await import('../modules/chatManager.js?' + encodeURIComponent(t.name));
    const { createChatRepository } = await import('../modules/chat/chatRepository.js');
    let history = initial;
    let snapshot;
    const api = {
        getNativeHistorySnapshot: async () => local ? { syncEnabled: false } : {
            syncEnabled: true, core: true, seq: 42, history: await snapshot,
        },
        getChatHistory: async () => snapshot,
        saveChatHistory: t.mock.fn(),
    };
    const mount = message => {
        const node = document.createElement('article');
        node.className = 'message-item';
        node.dataset.messageId = message.id;
        root.append(node);
        return node;
    };
    initial.forEach(mount);
    const messageRenderer = {
        renderMessage: t.mock.fn(async message => mount(message)),
        removeMessageById: id => root.querySelector('[data-message-id="' + id + '"]')?.remove(),
        refreshMessageAttachments: t.mock.fn(),
    };
    chatManager.init({
        chatRepository: createChatRepository(api), electronAPI: api,
        modules: { messageRenderer, streamManager: { getActiveStreamingMessageId: () => activeId } },
        refs: {
            currentSelectedItemRef: { get: () => ({ id: 'owner', type: 'agent' }) },
            currentTopicIdRef: { get: () => 'topic' },
            currentChatHistoryRef: { get: () => history, set: value => { history = value; } },
        },
        elements: { chatMessagesDiv: root },
    });
    t.after(async () => {
        await chatManager.dispose();
        dom.window.close();
        delete global.document;
        delete global.window;
        assert.equal(api.saveChatHistory.mock.callCount(), 0);
    });
    return {
        root, messageRenderer,
        history: () => history,
        appendVisible(row) { history = [...history,row]; mount(row); },
        mountedIds: () => [...root.querySelectorAll(':scope > .message-item[data-message-id]')].map(n => n.dataset.messageId),
        refresh(next) {
            snapshot = next;
            return chatManager.syncHistoryFromFile('owner', 'agent', 'topic');
        },
    };
}

test('Core floors survive clock skew, middle insertion and repeated refresh beside a live preview', async t => {
    const first = { id: 'first', role: 'user', ordinal: 1, timestamp: 28800000 };
    const last = { id: 'last', role: 'user', ordinal: 3, timestamp: 1 };
    const f = await fixture(t, [last, first]);
    const { root } = f;
    const [, lastNode, firstNode] = root.children;
    const { createSharedSessionView } = await import('../modules/services/nativeSync/sharedSessionView.mjs');
    const view = createSharedSessionView(root.parentElement, () => () => {});
    const topic = { ownerType: 'agent', ownerId: 'owner', topicId: 'topic' };
    view.select(topic);
    view.update({ topic, serverSession: { executionId: 'live', native: { kind: 'shared_session' }, text: 'preview' } });
    const live = root.querySelector('.native-sync-live-message');
    assert.ok(live && !live.dataset.messageId);
    const durable = [first, { id: 'middle', role: 'assistant', ordinal: 2, timestamp: 30000000 }, last];
    await f.refresh(durable);
    await f.refresh(durable);
    assert.deepEqual(f.history(), durable);
    assert.deepEqual(f.mountedIds(), ['first', 'middle', 'last']);
    assert.equal(root.firstElementChild.id, 'topicTimestampBubble');
    assert.equal(root.children[1], firstNode);
    assert.equal(root.children[3], lastNode);
    assert.equal(root.lastElementChild, live);
    assert.equal(f.messageRenderer.renderMessage.mock.callCount(), 1);
    await f.refresh([...durable, { id: 'reply_live', role: 'assistant', ordinal: 4, timestamp: 2 }]);
    assert.equal(live.isConnected, false);
    assert.deepEqual(f.mountedIds(), ['first', 'middle', 'last', 'reply_live']);
    view.dispose();
});

test('native array order keeps an inserted checkpoint and reuses only mounted top-level bubbles', async t => {
    const old = { id: 'old', timestamp: 7 };
    const recent = { id: 'recent', timestamp: 2 };
    const f = await fixture(t, [old, recent], { local: true });
    const [, offscreen, row] = f.root.children;
    offscreen.remove();
    row.append(offscreen);
    const durable = [old, { id: 'checkpoint', timestamp: 9 }, recent];
    await f.refresh(durable);
    assert.deepEqual(f.history(), durable);
    assert.deepEqual(f.mountedIds(), ['checkpoint', 'recent']);
    assert.equal(offscreen.parentNode, row);
    assert.equal(f.messageRenderer.renderMessage.mock.callCount(), 1);
});

test('a protected stream keeps its local body but takes its committed floor once present', async t => {
    const stream = { id: 'stream', role: 'assistant', content: 'still painting', timestamp: 0 };
    const thinking = { id: 'thinking', isThinking: true, admissionToken: 'held', timestamp: 1 };
    const f = await fixture(t, [stream, thinking], { activeId: stream.id });
    const user = { id: 'queued', role: 'user', timestamp: 20 };
    await f.refresh([user]);
    assert.deepEqual(f.history(), [user, thinking, stream]);
    assert.deepEqual(f.mountedIds(), ['queued', 'thinking', 'stream']);
    await f.refresh([{ ...stream, content: 'final' }, user]);
    assert.deepEqual(f.history(), [stream, user, thinking]);
    assert.deepEqual(f.mountedIds(), ['stream', 'queued', 'thinking']);
});

test('a stale read cannot reorder a newer snapshot, and editing defers the next refresh', async t => {
    const a = { id: 'a', timestamp: 1 }, b = { id: 'b', timestamp: 2 };
    const f = await fixture(t, [a, b]);
    const gate = Promise.withResolvers();
    const stale = f.refresh(gate.promise);
    await f.refresh([b, a]);
    gate.resolve([a, b]);
    await stale;
    assert.deepEqual(f.history(), [b, a]);
    const editor = f.root.lastElementChild;
    editor.classList.add('message-item-editing');
    await f.refresh([a, b]);
    assert.deepEqual(f.mountedIds(), ['b', 'a']);
    editor.classList.remove('message-item-editing');
    f.root.dispatchEvent(new window.Event('vcp:message-edit-ended'));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.mountedIds(), ['a', 'b']);
});

test('a later attachment refresh owns the order and leaves an unadmitted send outside history', async t => {
    const row = { id: 'row', revision: 1, attachments: [{ name: 'a' }, { name: 'b' }] };
    const f = await fixture(t, [row]);
    const pending = document.createElement('article');
    pending.className = 'message-item';
    pending.dataset.messageId = 'sending';
    pending.dataset.pendingSend = 'true';
    f.root.append(pending);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    f.messageRenderer.refreshMessageAttachments.mock.mockImplementationOnce(() => {
        started.resolve();
        return release.promise;
    });
    const stale = f.refresh([row]);
    await started.promise;
    const latest = [{ id: 'insert' }, { ...row, revision: 2, attachments: [...row.attachments].reverse() }];
    await f.refresh(latest);
    release.resolve();
    await stale;
    assert.deepEqual(f.history(), latest);
    assert.deepEqual(f.mountedIds(), ['insert', 'row', 'sending']);
    assert.equal(f.root.lastElementChild, pending);
    assert.equal(f.messageRenderer.refreshMessageAttachments.mock.calls[1].arguments[0], latest[1]);
});

test('a snapshot deleting a just-mounted message can retract its bubble', async t => {
    const f = await fixture(t, []);
    const render = f.messageRenderer.renderMessage;
    const mounted = Promise.withResolvers();
    f.messageRenderer.renderMessage = async message => {
        const node = render(message);
        mounted.resolve();
        return node;
    };
    const first = f.refresh([{ id: 'withdrawn' }]);
    await mounted.promise;
    const next = f.refresh([]);
    await Promise.all([first, next]);
    assert.deepEqual(f.history(), []);
    assert.deepEqual(f.mountedIds(), []);
});

for (const local of [true,false]) test('late read cannot retract a newly projected message, local='+local, async t=>{
    const first={id:'a',role:'user',ordinal:1}, next={id:'b',role:'assistant',ordinal:2};
    const f=await fixture(t,[first],{local});
    const gate=Promise.withResolvers();
    const old=f.refresh(gate.promise);
    await new Promise(resolve=>setImmediate(resolve));
    f.appendVisible(next);
    gate.resolve([first]);
    await old;
    assert.deepEqual(f.mountedIds(),['a','b']);
    assert.deepEqual(f.history(),[first,next]);
    await f.refresh([first]);
    assert.deepEqual(f.mountedIds(),['a']);
});
