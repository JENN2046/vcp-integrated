'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Readable, Writable } = require('node:stream');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { BOX, host, wait } = require('./fixtures/coreSingleHarness.cjs');
const { CoreService } = require(BOX + '/core/service');
const { localTopicKey } = require(BOX + '/core/localWorkspace');

const robot = { corpId: 'synthetic-corp', robotCode: 'synthetic-robot', chatbotUserId: 'robot-user' };
const a = { senderStaffId: 'staff-a', senderId: 'sender-a', conversationId: 'private-a' };
const b = { senderStaffId: 'staff-b', senderId: 'sender-b', conversationId: 'private-b' };
const owner = 'fixture-dingtalk-board';
const seed = localTopicKey('agent', owner, 'seed');
const date = '2026-10-12';
const resources = { [a.senderStaffId]: 'JSO-DT-A', [b.senderStaffId]: 'JSO-DT-B' };

function frame(member, msgId, content, patch, ackId = 'envelope-' + msgId) {
    return { type: 'CALLBACK', headers: { messageId: ackId, topic: '/v1.0/im/bot/messages/get' },
        data: JSON.stringify({ conversationType: '1', msgtype: 'text', senderCorpId: robot.corpId,
            chatbotCorpId: robot.corpId, robotCode: robot.robotCode, chatbotUserId: robot.chatbotUserId,
            ...member, msgId, text: { content }, ...patch }) };
}

async function plannerFixture(t) {
    const peer = process.env.JSO_TEST_ROOT;
    if (!peer) {
        return async ({ userId }) => ({ resource: resources[userId], date, sessions: 2, windows: 2 });
    }
    const load = relative => import(pathToFileURL(resolve(peer, relative)).href);
    const { launch, scheduleOrders } = await load('tests/support/first-launch-v3-fixture.mjs');
    const { databaseFacts } = await load('tests/support/studio-day-fixture.mjs');
    const { createJsoAgentBoundary } = await load('src/jso-agent-host-v1.mjs');
    const { createWriteAdmissionControl } = await load('src/write-admission-v1.mjs');
    const fixtures = [];
    t.after(() => fixtures.reverse().forEach(fixture => fixture.close()));
    const readers = new Map();
    for (const [userId, resourceId] of Object.entries(resources)) {
        const fixture = await launch({ resourceId });
        fixtures.push(fixture);
        await scheduleOrders(fixture);
        const { db } = fixture.server.store;
        const token = `synthetic-dingtalk-planner-${userId}`.padEnd(48, 'x');
        const writeAdmissionControl = createWriteAdmissionControl({ initialMode: 'disabled' });
        const { application } = createJsoAgentBoundary({ store: { db, writeAdmissionControl },
            identities: [{ token, subjectId: userId, mode: 'planner', resourceIds: [resourceId] }],
            clock: () => new Date(date + 'T02:00:00Z') });
        db.exec('PRAGMA query_only=ON');
        const before = databaseFacts(db);
        const call = (command, payload) => application.call({ authorization: 'Bearer ' + token,
            arguments: { command, payload_json: JSON.stringify(payload) } });
        const other = Object.values(resources).find(id => id !== resourceId);
        assert.equal((await call('read_state', { resourceScope: [other] })).code, 'FORBIDDEN');
        assert.equal((await call('preview_calendar', { resourceId: other, startDate: date, endDate: date })).code, 'FORBIDDEN');
        assert.equal((await call('reschedule', {})).code, 'AGENT_SUGGEST_ONLY');
        readers.set(userId, async () => {
            const state = await call('read_state', { resourceScope: [resourceId] });
            const calendar = await call('preview_calendar', { resourceId, startDate: date, endDate: date });
            assert.equal(state.ok, true);
            assert.equal(state.writeAdmission, 'disabled');
            assert.equal(state.agent.mode, 'planner');
            assert.deepEqual(state.resources.map(row => row.resourceId), [resourceId]);
            assert.equal(state.sessions.length, 2);
            assert.equal(calendar.ok, true);
            assert.equal(calendar.agent.mode, 'planner');
            assert.equal(calendar.resourceId, resourceId);
            assert.equal(calendar.days[0].date, date);
            assert.ok(calendar.days[0].windows.length > 0);
            assert.equal(databaseFacts(db), before);
            return { resource: resourceId, date, sessions: state.sessions.length, windows: calendar.days[0].windows.length };
        });
    }
    return ({ userId }) => readers.get(userId)();
}

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), 'jso-dingtalk-core-'));
    const providerUrl = 'http://127.0.0.1:1';
    const { chat, pluginManager } = host({ url: providerUrl });
    const reads = await plannerFixture(t);
    const sends = [], acks = [], factsSeen = [], preprocessorCalls = [], providerCalls = [];
    let plannerGate, readFailed = false, outbound, core;
    t.mock.method(pluginManager, 'executeMessagePreprocessor', (...args) => preprocessorCalls.push(args));
    const providerReply = (url, body) => {
        assert.equal(url, providerUrl + '/v1/chat/completions');
        providerCalls.push(body);
        const facts = JSON.parse(body.messages.at(-2).content).latestAuthorizedJsoFacts;
        factsSeen.push(facts);
        const latest = body.messages.at(-1).content;
        const previous = body.messages.filter(message => message.role === 'assistant').at(-1)?.content;
        const content = latest === '接着看可用时段' ? `时段 ${facts.date} / ${facts.windows} / 承接 ${previous}`
            : `看板 ${facts.resource} / ${facts.sessions} / ${latest}`;
        return { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] };
    };
    // Keep the native node-fetch request/response path and replace its socket boundary.
    t.mock.method(http, 'request', url => {
        const chunks = [];
        const request = new Writable({
            write(chunk, _encoding, done) { chunks.push(chunk); done(); },
            final(done) {
                try {
                    const response = Readable.from([JSON.stringify(providerReply(url, JSON.parse(Buffer.concat(chunks))))]);
                    const headers = { 'content-type': 'application/json' };
                    Object.assign(response, { statusCode: 200, statusMessage: 'OK', headers, rawHeaders: Object.entries(headers).flat() });
                    request.emit('response', response);
                    done();
                } catch (error) { done(error); }
            }
        });
        request.setTimeout = () => request;
        request.abort = () => request.destroy();
        return request;
    });
    const manager = require(BOX + '/modules/agentManager');
    manager.setAgentDir(resolve(__dirname, '../../docs/examples'));
    manager.agentMap.set('JSOBoard', 'JSOBoard.txt');
    const setup = { owner, seed, ...robot, members: [a, b],
        readPlanner: async destination => {
            if (readFailed) throw Error('fixture planner unavailable');
            await plannerGate?.(destination);
            return reads(destination);
        },
        sendPrivate: async (destination, reply) => {
            sends.push({ destination, ...reply });
            if (outbound) return outbound(destination, reply);
            return { state: 'accepted', receiptId: 'synthetic-send-' + reply.workId };
        }
    };
    const open = (enabled = true) => new CoreService({ directory, workspace: 'personal', chat, agentManager: manager,
        jevService: null, cdsBinary: null, ...(enabled && { jsoDingTalk: setup }) });
    t.after(async () => {
        await core?.close();
        await rm(directory, { recursive: true, force: true });
    });
    core = open();
    const config = { name: 'Fixture board', model: 'synthetic', systemPrompt: '{{agent:JSOBoard}}' };
    await core.local.defineAgent(owner, { version: 0, config }, () => {});
    await core.local.define(seed, { ownerId: owner, ownerType: 'agent', topicId: 'seed', name: 'Dedicated empty seed', config });
    const allWorks = () => core.store.db.prepare('SELECT * FROM works ORDER BY admitted_seq').all();
    const receive = (event, onAck, signal) => core.jsoDingTalk.receiveVerifiedCallback(event, {
        signal,
        ack: async envelopeId => {
            assert.equal(envelopeId, event.headers.messageId);
            const work = allWorks().find(w => core.receipt(
                { key: w.conversation_id }, w.principal, w.request_id)?.message?.content === JSON.parse(event.data).text.content);
            assert.ok(work, 'Core user message and receipt exist before the Stream ACK');
            assert.ok(work.request_id.startsWith('dt_'));
            acks.push(envelopeId);
            await onAck?.();
        }
    });
    return { get core() { return core; }, allWorks, providerCalls, receive, sends, acks, factsSeen, preprocessorCalls,
        async reopen(enabled) { await core.close(); core = open(enabled); },
        setOutbound(fn) { outbound = fn; },
        setPlannerGate(fn) { plannerGate = fn; },
        failPlanner() { readFailed = true; } };
}

test('private Stream redelivery uses persisted Core receipt, same-member context and the exact Work reply', async t => {
    const f = await fixture(t);
    const first = frame(a, 'first', '先看 A 的排程');
    const second = frame(a, 'second', '接着看可用时段');
    const other = frame(b, 'other', '看 B 的排程');
    await assert.rejects(f.receive(first, () => { throw Error('synthetic wire disconnected before ACK'); }), /disconnected/);
    await wait(() => ['completed', 'failed', 'review_required'].includes(f.allWorks()[0]?.status), 'first Work settles');
    assert.equal(f.allWorks()[0].status, 'completed', f.allWorks()[0].error_code);
    assert.equal(f.sends.length, 0);
    const [original] = f.allWorks();
    const storageId = f.core.store.storageId;

    await f.reopen();
    assert.equal(f.core.store.storageId, storageId);
    const connection = new AbortController();
    const disconnected = new Promise(resolve => connection.signal.addEventListener('abort', resolve, { once: true }));
    f.setPlannerGate(destination => destination.userId === a.senderStaffId ? disconnected : undefined);
    const [followUp, separate] = await Promise.all([
        f.receive(second, () => { setImmediate(() => connection.abort()); }, connection.signal), f.receive(other)
    ]);
    assert.equal(connection.signal.aborted, true);
    assert.equal(followUp.state, 'accepted');
    assert.equal(separate.state, 'accepted');
    const aFacts = f.factsSeen.find(facts => facts.resource === 'JSO-DT-A');
    assert.equal(f.sends.find(reply => reply.workId === followUp.workId).text,
        `时段 ${date} / ${aFacts.windows} / 承接 看板 JSO-DT-A / ${aFacts.sessions} / 先看 A 的排程`);
    assert.doesNotMatch(f.sends.find(reply => reply.workId === separate.workId).text, /JSO-DT-A|先看 A/);
    const redelivery = frame(a, 'first', '先看 A 的排程',
        { senderNick: 'changed display name', sessionWebhook: 'https://ignored.invalid/' }, 'new-stream-envelope');
    assert.deepEqual(await f.receive(redelivery), { state: 'accepted', workId: original.id });
    assert.deepEqual(await f.receive(redelivery), { state: 'accepted', workId: original.id });
    assert.deepEqual(f.acks.filter(id => id === 'new-stream-envelope'), ['new-stream-envelope', 'new-stream-envelope']);
    assert.equal(f.sends.length, 3);
    const replies = f.core.store.db.prepare('SELECT id, content, source_work_id FROM messages WHERE role=\'assistant\'').all();
    for (const work of f.allWorks()) {
        const sent = f.sends.find(reply => reply.workId === work.id);
        assert.equal(sent.requestId, work.request_id);
        assert.equal(replies.find(reply => reply.id === work.reply_message_id && reply.source_work_id === work.id).content, sent.text);
        const recipient = sent.destination.userId === a.senderStaffId ? a : b;
        assert.deepEqual(sent.destination, { corpId: robot.corpId, robotCode: robot.robotCode,
            userId: recipient.senderStaffId, conversationId: recipient.conversationId });
        assert.equal(JSON.parse(work.external_delivery_json).state, 'accepted');
    }
    const followWork = f.core.store.work(followUp.workId), otherWork = f.core.store.work(separate.workId);
    assert.equal(followWork.conversation_id, original.conversation_id);
    assert.notEqual(otherWork.conversation_id, original.conversation_id);
    const actorA = f.core.liveActor(original.principal);
    assert.throws(() => f.core.topic(actorA, 'personal', otherWork.conversation_id, 'read'), { code: 'CORE_TOPIC_NOT_FOUND' });
    assert.throws(() => f.core.topic(actorA, 'personal', seed, 'read'), { code: 'CORE_TOPIC_NOT_FOUND' });
    assert.throws(() => f.core.topic(f.core.local.actor, 'personal', original.conversation_id, 'read'), { code: 'CORE_TOPIC_NOT_FOUND' });
    assert.deepEqual(f.core.local.allTopicRows().map(row => row.id), [seed]);
    assert.equal(f.providerCalls.length, 3);
    const requestB = f.providerCalls.find(body => body.messages.at(-1).content === '看 B 的排程');
    assert.doesNotMatch(JSON.stringify(requestB), /JSO-DT-A|先看 A 的排程/);
    assert.deepEqual(f.factsSeen.map(row => row.resource).sort(), ['JSO-DT-A', 'JSO-DT-A', 'JSO-DT-B']);
    assert.equal(f.preprocessorCalls.length, 0);
    assert.equal(f.core.store.db.prepare('SELECT count(*) AS n FROM work_invocations').get().n, 0);

    await f.reopen(false);
    assert.equal(f.core.jsoDingTalk, undefined);
    assert.equal(f.allWorks().length, 3);
    assert.deepEqual(f.core.local.allTopicRows().map(row => row.id), [seed]);
    assert.throws(() => f.core.topic(f.core.local.actor, 'personal', original.conversation_id, 'read'), { code: 'CORE_TOPIC_NOT_FOUND' });
});

test('wrong SDK identity, reused event and group fail closed, while an ambiguous send persists across reconnect', async t => {
    const f = await fixture(t);
    const invalid = [
        { conversationType: '2' }, { conversationType: 1 }, { senderStaffId: 12 }, { senderStaffId: 'unlisted' },
        { senderId: b.senderId }, { conversationId: b.conversationId }, { senderCorpId: 'other-org' },
        { chatbotCorpId: 'other-org' }, { robotCode: 'other-bot' }, { chatbotUserId: 'other-user' },
        { msgId: '' }, { msgtype: 'richText' }
    ];
    for (const patch of invalid) assert.deepEqual(await f.receive(frame(a, 'wrong', 'invalid', patch)), { state: 'ignored' });
    const badTopic = frame(a, 'wrong-topic', 'invalid');
    badTopic.headers.topic = '/other';
    assert.deepEqual(await f.receive(badTopic), { state: 'ignored' });
    assert.equal(f.allWorks().length, 0);
    assert.equal(f.acks.length, 0);
    assert.deepEqual(f.core.local.allTopicRows().map(row => row.id), [seed]);

    let release;
    f.setOutbound(() => new Promise((_resolve, reject) => {
        release = () => reject(Error('opaque connection failure after dispatch'));
    }));
    const input = frame(a, 'ambiguous', '给我排程');
    const inflight = f.receive(input);
    await wait(() => release || ['failed', 'review_required'].includes(f.allWorks()[0]?.status), 'first outbound attempt');
    assert.ok(release, f.allWorks()[0].error_code);
    assert.equal(JSON.parse(f.allWorks()[0].external_delivery_json).state, 'unknown');
    const concurrent = await f.receive(input);
    assert.equal(concurrent.state, 'unknown');
    release();
    assert.deepEqual(await inflight, concurrent);
    assert.equal(f.sends.length, 1);

    await f.reopen();
    assert.deepEqual(await f.receive(frame(a, 'ambiguous', '给我排程', {}, 'new-connection')), concurrent);
    await assert.rejects(f.receive(frame(a, 'ambiguous', 'changed')), { code: 'JSO_DINGTALK_EVENT_MISMATCH' });
    await assert.rejects(f.receive(frame(b, 'ambiguous', '给我排程')), { code: 'JSO_DINGTALK_EVENT_MISMATCH' });
    assert.equal(f.acks.length, 3);
    assert.equal(f.sends.length, 1);
    assert.equal(f.providerCalls.length, 1);
    assert.equal(f.allWorks().length, 1);

    f.failPlanner();
    const failed = await f.receive(frame(b, 'planner-down', '给我 B 的排程'));
    assert.equal(failed.state, 'failed');
    assert.equal(f.core.store.work(failed.workId).reply_message_id, null);
    assert.equal(f.core.store.work(failed.workId).external_delivery_json, null);
    assert.equal(f.providerCalls.length, 1);
    assert.equal(f.sends.length, 1);
});
