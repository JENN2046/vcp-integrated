'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { actualNamedFunction } = require('./helpers/ipc-source-fixture.cjs');

test('native desktop topic timestamp bubble renders real local time or explicit unknown', async t => {
    const dom = new JSDOM('<div class="chat-messages-container"><div id="messages"></div></div>');
    t.after(() => dom.window.close());
    const document = dom.window.document;
    let topic = { id: 'topic-fixture' };
    const display = actualNamedFunction(path.join(__dirname, '../modules/chatManager.js'), 'displayTopicTimestampBubble', {
        document, elements: { chatMessagesDiv: document.getElementById('messages') },
        electronAPI: {
            getAgentConfig: async () => ({ topics: [topic] }),
            getAgentGroupConfig: async () => ({ topics: [topic] })
        },
        console: { warn() {}, error() {} }
    });
    const known = Date.UTC(2025, 5, 12, 8, 30);
    const date = new Date(known), pad = n => String(n).padStart(2, '0');
    const expected = '话题创建于 '+date.getFullYear()+'-'+pad(date.getMonth()+1)+'-'+pad(date.getDate())+' '+pad(date.getHours())+':'+pad(date.getMinutes());
    const bubble = () => document.getElementById('topicTimestampBubble');
    for (const type of ['agent','group']) {
        topic = { id: 'topic-fixture', createdAt: known };
        await display('Owner', type, topic.id);
        assert.equal(bubble().textContent, expected);
        assert.equal(bubble().style.display, 'block');
        for (const createdAt of [null, undefined, 0, 1, 1760000000, 'invalid']) {
            topic = { id: 'topic-fixture', createdAt };
            await display('Owner', type, topic.id);
            assert.equal(bubble().textContent, '话题创建时间未知');
            assert.equal(bubble().style.display, 'block');
        }
    }
    await display('Owner', 'agent', 'absent-topic');
    assert.equal(bubble().style.display, 'none');
});
