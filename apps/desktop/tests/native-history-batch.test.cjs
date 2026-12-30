const test = require('node:test');
const assert = require('node:assert/strict');

for (const mode of ['renderMessageBatch','renderHistoryLegacy','renderOlderMessagesInBatches']) {
    for (const scenario of ['main','B','revoked-before-mount','revoked-during-process','user']) {
        test(mode + ' historical mount: ' + scenario, async () => {
            const {createRendererFixture, disposeFixture} = await import('./message-renderer-fixture.mjs');
            let invalidates = 0, proposes = 0, presented = 0;
            const fixture = await createRendererFixture('start', null, undefined, {}, {
                proposeNativeConversation: async () => { proposes++; throw Error('unexpected proposal'); },
                presentNativeConversation: async () => { presented++; throw Error('unexpected ACK'); },
                invalidateNativeConversation: async () => { invalidates++; return { ok: true }; }
            });
            const {renderer, dom, historyRef} = fixture;
            const win = dom.window;
            const root = win.document.querySelector('#chat');
            root.id = scenario === 'B' ? 'panelB' : 'chatMessages';
            win.marked = require('../vendor/marked.min.js');
            win.__nativeConversationContext = {conversationId:'A:T'};
            try {
                renderer.clearChat();
                const message = {id:'M', role:scenario === 'user' ? 'user' : 'assistant',
                    content: '```vcp-tool-proposal\n{"tool":"Example","payload":{}}\n```', timestamp:1};
                historyRef.set([message]);
                let revoked = false;
                const revoke = () => { revoked = true; renderer.clearChat(); };
                if (scenario === 'revoked-during-process') {
                    const insert = root.insertBefore.bind(root);
                    root.insertBefore = (...args) => {
                        const result = insert(...args);
                        if (root.querySelector('[data-message-id="M"]')) queueMicrotask(revoke);
                        return result;
                    };
                }
                const pending = mode === 'renderMessageBatch'
                    ? renderer.renderMessageBatch([message])
                    : mode === 'renderHistoryLegacy'
                        ? renderer.renderHistoryLegacy([message])
                        : renderer.renderHistory([message,{id:'new',role:'user',content:'tail',timestamp:2}],{initialBatch:1});
                if (scenario === 'revoked-before-mount') revoke();
                await pending;
                assert.equal(revoked, scenario.startsWith('revoked'));
                assert.equal(proposes, 0);
                assert.equal(presented, 0);
                assert.equal(root.querySelectorAll('[data-native-plan-id]').length, 0);
                if (scenario === 'main') {
                    assert.equal(invalidates, 1);
                    assert.match(root.textContent, /历史方案已失效/);
                    assert.doesNotMatch(root.textContent, /"tool"/);
                } else {
                    assert.equal(invalidates, 0);
                    assert.doesNotMatch(root.textContent, /历史方案已失效/);
                }
            } finally { await disposeFixture(fixture); }
        });
    }
}
