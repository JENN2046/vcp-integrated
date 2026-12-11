'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Readable, Writable } = require('node:stream');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const { BOX, host, wait } = require('./fixtures/coreSingleHarness.cjs');
const { CoreService } = require(BOX + '/core/service');
const { localTopicKey } = require(BOX + '/core/localWorkspace');
const { startServerCoreHost } = require(BOX + '/core/host');
const express = require(require.resolve('express', { paths: [BOX] }));

const robot = { corpId: 'synthetic-corp', robotCode: 'synthetic-robot', chatbotUserId: 'robot-user' };
const a = { senderStaffId: 'staff-a', senderId: 'sender-a', conversationId: 'private-a' };
const b = { senderStaffId: 'staff-b', senderId: 'sender-b', conversationId: 'private-b' };
const owner = 'fixture-dingtalk-board';
const seed = localTopicKey('agent', owner, 'seed');
const date = '2026-10-12';
const resources = { [a.senderStaffId]: 'JSO-DT-A', [b.senderStaffId]: 'JSO-DT-B' };

test.after(() => {
    require(BOX + '/Plugin').toolApprovalManager.shutdown();
    require(BOX + '/modules/toolCallRecordStore').shutdown();
});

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

async function fixture(t, { stream, timeoutMs, providerGate } = {}) {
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
        const content = latest === '那明天呢' ? `明天开放时间从 ${facts.tomorrow.windows[0].start} 开始`
            : latest === '接着看可用时段' ? `时段 ${facts.date} / ${facts.windows} / 承接 ${previous}`
            : `看板 ${facts.resource} / ${facts.sessions} / ${latest}`;
        return { choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] };
    };
    // Keep the native node-fetch request/response path and replace its socket boundary.
    t.mock.method(http, 'request', url => {
        const chunks = [];
        const request = new Writable({
            write(chunk, _encoding, done) { chunks.push(chunk); done(); },
            final(done) {
                (async () => {
                    await providerGate?.();
                    const response = Readable.from([JSON.stringify(providerReply(url, JSON.parse(Buffer.concat(chunks))))]);
                    const headers = { 'content-type': 'application/json' };
                    Object.assign(response, { statusCode: 200, statusMessage: 'OK', headers, rawHeaders: Object.entries(headers).flat() });
                    request.emit('response', response);
                    done();
                })().catch(done);
            }
        });
        request.setTimeout = () => request;
        request.abort = () => request.destroy();
        return request;
    });
    const manager = require(BOX + '/modules/agentManager');
    manager.setAgentDir(resolve(__dirname, '../../docs/examples'));
    manager.agentMap.set('JSOBoard', 'JSOBoardDingTalk.txt');
    const setup = { owner, seed, ...robot, members: [a, b], timeoutMs,
        readPlanner: async destination => {
            if (readFailed) throw Error('fixture planner unavailable');
            await plannerGate?.(destination);
            return reads(destination);
        },
        ...(stream ? { stream } : { sendPrivate: async (destination, reply) => {
            sends.push({ destination, ...reply });
            if (outbound) return outbound(destination, reply);
            return { state: 'accepted', receiptId: 'synthetic-send-' + reply.workId };
        } })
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
    return { get core() { return core; }, directory, allWorks, providerCalls, receive, sends, acks, factsSeen, preprocessorCalls,
        async reopen(enabled) { await core.close(); core = open(enabled); },
        async startHost(env, dependencies, state = directory) {
            await core?.close();
            core = null;
            core = await startServerCoreHost({ app: express(), chat, listenHost: '127.0.0.1', serverKey: 'fixture',
                env: { VCP_CORE_DATA_DIR: state, ...env } }, dependencies);
            return core;
        },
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

test('ACKed slow Work sends once even after the callback deadline', async t => {
    const { setTimeout: sleep } = require('node:timers/promises');
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const f = await fixture(t, { timeoutMs: 200, providerGate: () => gate });
    const event = frame(a, 'after-deadline', '慢查询');
    try {
        const [result] = await Promise.all([f.receive(event), sleep(250)]);
        assert.equal(result.state, 'pending');
        assert.equal(f.acks.length, 1);
        assert.equal(f.sends.length, 0);
        release();
        await wait(() => f.allWorks()[0]?.external_delivery_json?.includes('"accepted"'), 'late Work delivery accepted');
        assert.deepEqual(await f.receive(event), { state: 'accepted', workId: result.workId });
        assert.equal(f.allWorks().length, 1);
        assert.equal(f.sends.length, 1);
        assert.equal(f.sends[0].workId, result.workId);
    } finally { release(); }
});

test('server Core startup requires an explicit opt-in, valid configuration and a connected Stream', async t => {
    const f = await fixture(t);
    const plannerToken = 'synthetic-planner-' + 'x'.repeat(32);
    const env = {
        VCP_JSO_DINGTALK_ENABLED: '1',
        VCP_JSO_DINGTALK_OWNER: owner, VCP_JSO_DINGTALK_SEED: seed,
        VCP_JSO_DINGTALK_CORP_ID: robot.corpId, VCP_JSO_DINGTALK_ROBOT_CODE: robot.robotCode,
        VCP_JSO_DINGTALK_CHATBOT_USER_ID: robot.chatbotUserId,
        VCP_JSO_DINGTALK_CLIENT_ID: 'fixture-app', VCP_JSO_DINGTALK_CLIENT_SECRET: 'fixture-placeholder',
        VCP_JSO_DINGTALK_PLANNER_URL: 'http://127.0.0.1:1/api/v2/agent/tools',
        VCP_JSO_DINGTALK_MEMBERS: JSON.stringify([{ ...a, resourceId: resources[a.senderStaffId], plannerToken }])
    };
    const clients = [], calls = [], acknowledgements = [], sends = [];
    let open = false, mode = 'planner';
    class MockStream {
        constructor() { clients.push(this); }
        registerCallbackListener(topic, listener) { this.topic = topic; this.receive = listener; }
        async connect() { this.connected = open; }
        disconnect() { this.disconnected = true; this.connected = false; }
        socketCallBackResponse(id) {
            assert.ok(f.allWorks().some(work => f.core.receipt({ key: work.conversation_id }, work.principal, work.request_id)));
            acknowledgements.push(id);
        }
    }
    const resourceId = resources[a.senderStaffId];
    const session = (scheduleItemId, plannedStart, plannedEnd, bufferAfterMinutes = 0) => ({
        scheduleItemId, resourceId, status: 'confirmed', lockStatus: 'unlocked', plannedStart, plannedEnd, bufferAfterMinutes
    });
    const sessions = [
        ...Array.from({ length: 100 }, (_, i) => session('past-' + i, '2026-01-01T01:00Z', '2026-01-01T02:00Z')),
        session('ends-at-midnight', '2026-10-11T15:00Z', '2026-10-11T15:40Z', 20),
        session('buffer-overlap', '2026-10-11T15:00Z', '2026-10-11T15:41Z', 20),
        session('unknown-buffer', '2026-10-11T15:00Z', '2026-10-11T15:41Z', null),
        session('cross-midnight', '2026-10-11T15:55Z', '2026-10-11T16:30Z'),
        { ...session('today', '2026-10-12T01:00Z', '2026-10-12T02:00Z'), privateNote: 'not projected' },
        { ...session('cancelled', '2026-10-12T01:00Z', '2026-10-12T02:00Z'), status: 'cancelled' },
        session('tomorrow', '2026-10-13T15:59Z', '2026-10-13T16:30Z'),
        session('later', '2026-10-13T16:00Z', '2026-10-13T17:00Z')
    ];
    assert.ok(Buffer.byteLength(JSON.stringify(sessions)) > 12000);
    const deps = {
        clock: () => new Date('2026-10-11T16:30:00Z'), // October 12 in the resource's time zone
        sdk: { DWClient: MockStream, TOPIC_ROBOT: '/v1.0/im/bot/messages/get' },
        async plannerFetch(url, { signal, headers, body, redirect }) {
            signal.throwIfAborted();
            assert.equal(url, env.VCP_JSO_DINGTALK_PLANNER_URL);
            assert.equal(redirect, 'error');
            assert.equal(headers.authorization, 'Bearer ' + plannerToken);
            const { command, payload_json } = JSON.parse(body);
            const args = JSON.parse(payload_json);
            calls.push(command);
            const businessTimeZone = 'Asia/Shanghai';
            const result = command === 'read_state'
                ? { resources: [{ resourceId }], sessions, activeConfig: { businessTimeZone } }
                : { resourceId, businessTimeZone, days: [date, '2026-10-13'].map(day => ({ date: day,
                    windows: [{ start: day + 'T01:00:00Z', end: day + 'T04:00:00Z' }] })) };
            if (command === 'read_state') assert.deepEqual(args, { resourceScope: [resourceId] });
            else {
                assert.equal(command, 'preview_calendar');
                assert.deepEqual(args, { resourceId, startDate: date, endDate: '2026-10-13' });
            }
            return Response.json({ ok: true, agent: { mode, action: command }, ...result });
        },
        async streamFetch(url, options) {
            if (url.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'fixture-token' });
            assert.equal(url, 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend');
            sends.push(JSON.parse(options.body));
            return Response.json({ processQueryKey: 'fixture-accepted' });
        }
    };

    assert.equal((await f.startHost({ ...env, VCP_JSO_DINGTALK_ENABLED: undefined }, deps)).jsoDingTalk, undefined);
    assert.equal((await f.startHost({ ...env, VCP_JSO_DINGTALK_ENABLED: '0' }, deps)).jsoDingTalk, undefined);
    for (const override of [
        { VCP_CORE_DATA_DIR: '' }, { VCP_CORE_MODE: 'remote' }, { VCP_JSO_DINGTALK_CLIENT_SECRET: '' },
        { VCP_JSO_DINGTALK_MEMBERS: '[invalid' }, { VCP_JSO_DINGTALK_PLANNER_URL: 'http://example.invalid/api/v2/agent/tools' }
    ]) {
        await assert.rejects(f.startHost({ ...env, ...override }, deps), { code: 'JSO_DINGTALK_STARTUP_CONFIG_INVALID' });
    }
    assert.equal(clients.length, 0);
    await assert.rejects(f.startHost(env, deps, join(f.directory, 'empty')), { code: 'CORE_TOPIC_NOT_FOUND' });
    assert.equal(clients.at(-1).receive, undefined);
    await assert.rejects(f.startHost(env, deps), { code: 'JSO_DINGTALK_STREAM_CONNECT_FAILED' });
    assert.equal(clients.at(-1).disconnected, true);
    assert.deepEqual(calls, []);

    open = true;
    await f.startHost(env, deps);
    const client = clients.at(-1);
    assert.equal(client.connected, true);
    assert.equal(client.topic, deps.sdk.TOPIC_ROBOT);
    assert.deepEqual(await client.receive(frame(b, 'not-bound', 'wrong member')), { state: 'ignored' });
    assert.equal(f.allWorks().length, 0);

    mode = 'executor';
    assert.equal((await client.receive(frame(a, 'forbidden-planner', 'blocked'))).state, 'failed');
    assert.deepEqual(calls, ['read_state']);
    assert.equal(f.providerCalls.length, 0);
    assert.equal(sends.length, 0);
    mode = 'planner';
    const accepted = await client.receive(frame(a, 'host-startup', 'bound member'));
    assert.equal(accepted.state, 'accepted');
    assert.deepEqual(calls, ['read_state', 'read_state', 'preview_calendar']);
    assert.deepEqual(acknowledgements, ['envelope-forbidden-planner', 'envelope-host-startup']);
    assert.deepEqual(sends.map(send => send.userIds), [[a.senderStaffId]]);
    assert.deepEqual(JSON.parse(f.core.store.work(accepted.workId).external_delivery_json),
        { state: 'accepted', receiptId: 'fixture-accepted' });
    const facts = f.factsSeen[0];
    assert.ok(Buffer.byteLength(JSON.stringify(facts)) <= 12000);
    assert.equal(facts.windows[0].start, '2026-10-12T09:00:00+08:00');
    assert.deepEqual(facts.sessions.map(item => item.scheduleItemId),
        ['buffer-overlap', 'unknown-buffer', 'cross-midnight', 'today', 'tomorrow']);
    assert.equal(facts.sessions[1].bufferAfterMinutes, null);
    assert.equal(Object.hasOwn(facts.sessions[3], 'privateNote'), false);
    assert.equal((await client.receive(frame(a, 'host-follow-up', '那明天呢'))).state, 'accepted');
    assert.equal(JSON.parse(sends[1].msgParam).content, '明天开放时间从 2026-10-13T09:00:00+08:00 开始');
    assert.deepEqual(sends[1].userIds, [a.senderStaffId]);
    // Scope is checked even on rows outside the date window. Never trim a crowded day to fit.
    sessions[0].resourceId = resources[b.senderStaffId];
    assert.equal((await client.receive(frame(a, 'foreign-history', 'check scope'))).state, 'failed');
    sessions[0].resourceId = resourceId;
    for (let i = 0; i < 100; i++) sessions.push(session('busy-' + i, '2026-10-12T01:00Z', '2026-10-12T02:00Z'));
    assert.equal((await client.receive(frame(a, 'too-large', 'check budget'))).state, 'failed');
    assert.equal(f.providerCalls.length, 2);
    assert.equal(sends.length, 2);
    f.core.beginDrain();
    assert.equal(client.disconnected, true);
    assert.equal(client.receive(frame(a, 'after-drain', 'ignored')), undefined);
});

test('opt-in Stream ACKs the committed Work, and HTTP sends only to the bound staff ID', async t => {
    const clients = [], requests = [], acks = [];
    let inspectAck, sendOutcome, onConnect;
    class FakeClient {
        constructor(options) { this.options = options; clients.push(this); }
        registerCallbackListener(topic, listener) { this.topic = topic; this.receive = listener; }
        async connect() { await onConnect?.(); this.connected = true; }
        disconnect() { this.connected = false; }
        socketCallBackResponse(id, result) { inspectAck(id); acks.push({ id, result }); }
    }
    const stream = {
        clientId: 'fixture-app', clientSecret: 'fixture-placeholder',
        sdk: { DWClient: FakeClient, TOPIC_ROBOT: '/v1.0/im/bot/messages/get' },
        async fetch(url, options) {
            assert.ok(options.signal instanceof AbortSignal);
            options.signal.throwIfAborted();
            assert.equal(options.method, 'POST');
            assert.equal(options.redirect, 'error');
            assert.equal(options.headers['content-type'], 'application/json');
            requests.push({ url, headers: options.headers, body: JSON.parse(options.body) });
            if (url === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') {
                return Response.json({ accessToken: 'fixture-token' });
            }
            assert.equal(url, 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend');
            if (sendOutcome) return sendOutcome(options.signal);
            return Response.json({ processQueryKey: 'platform-accepted-1' });
        }
    };
    const f = await fixture(t, { stream });
    const [client] = clients;
    assert.equal(client.receive, undefined, 'injection alone leaves Stream disabled');
    assert.equal(requests.length, 0);
    await f.core.jsoDingTalk.startStream();
    assert.equal(client.topic, stream.sdk.TOPIC_ROBOT);
    assert.equal(client.options.autoReconnect, false);
    assert.equal(client.options.debug, false);
    assert.deepEqual(client.options.subscriptions, []);

    const initial = frame(a, 'business-a', '查 A 的排程', { sessionWebhook: 'https://ignored.invalid/' }, 'wire-a');
    const bad = frame(a, 'forged', '走另一位成员', { senderStaffId: b.senderStaffId }, 'wire-bad');
    await client.receive(bad);
    assert.equal(f.allWorks().length, 0);
    assert.equal(acks.length, 0);
    assert.equal(requests.length, 0);

    const reader = new DatabaseSync(join(f.directory, 'core.sqlite'), { readOnly: true });
    try {
        inspectAck = id => {
            assert.equal(id, 'wire-a');
            const rows = reader.prepare('SELECT id, request_id FROM works').all();
            assert.equal(rows.length, 1, 'a separate SQLite connection can read the committed Work before ACK');
            assert.match(rows[0].request_id, /^dt_/);
            assert.equal(requests.length, 0, 'ACK precedes private send');
        };
        assert.equal((await client.receive(initial))?.state, 'accepted');
    } finally { reader.close(); }
    assert.deepEqual(acks, [{ id: 'wire-a', result: { success: true } }]);
    const original = f.allWorks()[0];
    assert.deepEqual(JSON.parse(original.external_delivery_json), { state: 'accepted', receiptId: 'platform-accepted-1' });
    const reply = f.core.store.db.prepare('SELECT content FROM messages WHERE id=?').get(original.reply_message_id);
    assert.deepEqual(requests.map(row => row.body), [
        { appKey: 'fixture-app', appSecret: 'fixture-placeholder' },
        { robotCode: robot.robotCode, userIds: [a.senderStaffId], msgKey: 'sampleText', msgParam: JSON.stringify(reply) }
    ]);
    assert.equal(requests[1].headers['x-acs-dingtalk-access-token'], 'fixture-token');

    sendOutcome = () => { throw Error('fixture response lost after POST'); };
    inspectAck = () => {};
    assert.equal((await client.receive(frame(b, 'business-b', '查 B 的排程', {}, 'wire-b')))?.state, 'unknown');
    const ambiguous = f.allWorks()[1];
    assert.deepEqual(JSON.parse(ambiguous.external_delivery_json), { state: 'unknown' });
    assert.deepEqual(requests.at(-1).body.userIds, [b.senderStaffId]);

    await f.reopen();
    assert.equal(client.connected, false);
    assert.equal(client.receive(initial), undefined, 'closed client cannot submit callbacks');
    await f.core.jsoDingTalk.startStream();
    const next = clients.at(-1);
    const repeat = (member, businessId, text, wireId) => next.receive(frame(member, businessId, text, {}, wireId));
    assert.deepEqual(await repeat(a, 'business-a', '查 A 的排程', 'wire-a-2'), { state: 'accepted', workId: original.id });
    assert.deepEqual(await repeat(b, 'business-b', '查 B 的排程', 'wire-b-2'), { state: 'unknown', workId: ambiguous.id });
    assert.deepEqual(acks.map(ack => ack.id), ['wire-a', 'wire-b', 'wire-a-2', 'wire-b-2']);
    assert.equal(requests.length, 4);
    assert.equal(f.providerCalls.length, 2);
    assert.equal(f.allWorks().length, 2);

    sendOutcome = () => Response.json({ processQueryKey: 'batch-key', flowControlledStaffIdList: [b.senderStaffId] });
    assert.equal((await repeat(b, 'limited', '再查一次', 'wire-limited'))?.state, 'unknown');
    assert.equal(requests.length, 6);

    await f.reopen();
    let finishConnect;
    onConnect = () => new Promise(resolve => { finishConnect = resolve; });
    const opening = f.core.jsoDingTalk.startStream();
    await Promise.resolve();
    f.core.beginDrain();
    finishConnect();
    await assert.rejects(opening, { name: 'AbortError' });
    assert.equal(clients.at(-1).connected, false, 'a startup finishing after drain is disconnected');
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
