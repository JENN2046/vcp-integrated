'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

const box = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const StreamHandler = require(box + '/modules/handlers/streamHandler');
const ToolCallParser = require(box + '/modules/vcpLoop/toolCallParser');
const { coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

for (const streaming of [false, true]) {
    for (const showReasoning of [false, true]) {
        test('formal Work commits the reply once after ' + (streaming ? 'SSE' : 'JSON') +
            ' termination with reasoning display ' + showReasoning, async t => {
            const provider = await localProvider(t);
            const { chat } = host(provider);
            chat.config.reasoningToContentEnabled = showReasoning;
            chat.config.reasoningToContentModels = ['synthetic'];
            const fixture = await coreFixture(t, chat);
            const {route, key} = await fixture.define({ config: {
                name: 'Final output fixture', model: 'synthetic', streamOutput: streaming, systemPrompt: 'Isolated.'
            } });
            const output = 'Formal reply.';
            const reasoning = 'Synthetic display detail';
            provider.setReply((_request, res) => {
                if (!streaming) {
                    return res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: output,
                        reasoning_content: reasoning }, finish_reason: 'stop' }] }));
                }
                const packet = (delta, finish_reason = null) => 'data: ' +
                    JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.end(packet({ reasoning_content: reasoning }) + packet({ content: output }) +
                    packet({}, 'stop') + 'data: [DONE]\n\n');
            });
            const phone = await fixture.mobile();
            const accepted = await phone.call(route + '/send', {requestId: 'final-output', text: 'Finish once.'}, 202);
            await wait(() => fixture.core.store.work(accepted.id)?.status === 'completed', 'formal final is committed');
            const work = fixture.core.store.work(accepted.id);
            const replies = fixture.core.store.snapshot(key, Number.MAX_SAFE_INTEGER, 20).filter(row => row.role === 'assistant');
            assert.equal(replies.length, 1);
            assert.equal(replies[0].id, work.reply_message_id);
            assert.equal(replies[0].content, output);
            assert.equal(provider.calls.length, 1);
        });
    }
}

test('Core delta frames separate provider text, reasoning, and display markup', async t => {
    const { CoreTurnSink } = require(box + '/core/turnSink');
    const { signal } = new AbortController();
    const events = [];
    const sink = new CoreTurnSink({ signal, observe: (type, value) => events.push({ type, ...value }) });
    const frames = [];
    const onDelta = sink.onDelta.bind(sink);
    t.mock.method(sink, 'onDelta', frame => { frames.push(frame); onDelta(frame); });
    const stream = new StreamHandler({
        originalBody: { requestId: 'delta-contract', model: 'synthetic', messages: [] },
        ToolCallParser, abortController: { signal }, reasoningToContentEnabled: true, reasoningToContentModels: ['synthetic'],
    });
    const packet = delta => 'data: ' + JSON.stringify({ choices: [{ delta }] }) + '\n\n';
    const body = Readable.from([
        packet({ reasoning_content: 'First thought.', content: 'Reply.' }),
        packet({ reasoning_content: 'Last thought.' }),
        'data: [DONE]\n\n',
    ].map(part => Buffer.from(part)));
    const outcome = await stream.execute(sink, { ok: true, body });
    const emitted = events.filter(event => event.type === 'delta');
    assert.ok(outcome.completed);
    assert.equal(outcome.content, 'Reply.');
    assert.equal(frames.map(frame => frame.textDelta).join(''), 'Reply.');
    assert.equal(frames.map(frame => frame.reasoningDelta).join(''), 'First thought.Last thought.');
    assert.equal(emitted.map(event => event.textDelta).join(''), 'Reply.');
    assert.equal(emitted.map(event => event.displayDelta).join(''), '<think>\nFirst thought.\n</think>\nReply.<think>\nLast thought.\n</think>\n');
    assert.ok(emitted.every(event => event.text === event.displayDelta));
    const closing = frames.find(frame => frame.displayDelta === '\n</think>\n');
    assert.deepEqual([closing.textDelta, closing.reasoningDelta], ['', '']);
});


test('Core observes a pure reasoning delta without changing the display text', () => {
    const { CoreTurnSink } = require(box + '/core/turnSink');
    const events = [];
    const sink = new CoreTurnSink({ signal: new AbortController().signal, observe: (_type, value) => events.push(value) });
    sink.onDelta({ reasoningDelta: 'Synthetic reasoning' });
    assert.deepEqual(events, [{ text: '', textDelta: '', displayDelta: '', reasoningDelta: 'Synthetic reasoning' }]);
});
