'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { copyFile, mkdir, mkdtemp, readFile, realpath, stat, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { basename, dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const { names: providerNames, providerPreflight } = require('./jsoAgentProvider.cjs');
const { followup, snapshotFirstTurn, requestId, receipt } = require('./cofferResume.cjs');

const checkout = resolve(__dirname, '../../..');
const box = join(checkout, 'apps/server');
const wireId = value => typeof value === 'string' && /^[!-~]{1,256}$/.test(value);
const token = () => randomBytes(32).toString('hex');
const routeKeys = ['senderStaffId', 'senderId', 'conversationId'];
const appKeys = ['CORP_ID', 'ROBOT_CODE', 'CHATBOT_USER_ID', 'CLIENT_ID', 'CLIENT_SECRET'];
const reply = '[Coffer 测试] 已读取隔离 JSO 工单和日历。此回复由合成 Provider 生成。';

function configuration(dry, env) {
    const prefix = 'VCP_JSO_DINGTALK_';
    if (!dry) assert.equal(env[prefix + 'ENABLED'], '1');
    const route = dry ? Object.fromEntries(routeKeys.map(key => [key, `synthetic-${key}`])) : JSON.parse(env[prefix + 'ROUTE']);
    assert.ok(route && Object.keys(route).length === routeKeys.length && routeKeys.every(key => wireId(route[key])));
    const app = Object.fromEntries(appKeys.map(key => [prefix + key, dry ? `synthetic-${key}` : env[prefix + key]]));
    assert.ok(Object.values(app).every(wireId));
    return { route, app };
}

async function heldRun(manifest, resume) {
    const root = dirname(manifest);
    const runs = join(await realpath(checkout), '.runs');
    assert.ok(dirname(root) === runs && /^jso-dingtalk-planner-[A-Za-z0-9]+$/.test(basename(root)) &&
        basename(manifest) === 'hold.json' && await realpath(manifest) === manifest);
    const hold = JSON.parse(await readFile(manifest, 'utf8'));
    const { core, jso } = hold;
    assert.ok(hold.state === 'held-offline' && core.directory === 'core' && core.streamEnabled === false &&
        core.workspace === 'personal' && core.model === 'synthetic' && core.agentAlias === 'JSOBoard' &&
        core.owner === 'jso-coffer-synthetic' && /^local_[a-f0-9]{64}$/.test(core.seed) &&
        jso.database === 'synthetic.sqlite' && jso.uploadRoot === 'uploads' && jso.resourceId === 'JSO-DT-TEST-ORDER' &&
        [core.storageId, jso.orderId, jso.sessionId].every(wireId));
    const files = [join(root, 'core/core.sqlite'), join(root, jso.database)];
    for (const file of files) {
        assert.equal(await realpath(file), file);
        const wal = await stat(file + '-wal').catch(error => {
            if (error.code !== 'ENOENT') throw error;
        });
        assert.ok(!wal || wal.size === 0, 'Held databases must be closed and checkpointed');
    }
    const run = await mkdtemp(join(runs, 'coffer-reply-'));
    const directory = join(run, 'core');
    await mkdir(directory);
    const ledger = join(directory, 'core.sqlite');
    const filename = join(run, jso.database);
    const fixture = { core, jso, run, directory, filename, ledger, root, heldLedger: files[0], heldJso: files[1] };
    if (resume) return fixture;
    await copyFile(files[0], ledger);
    await copyFile(files[1], filename);
    using db = new DatabaseSync(ledger, { readOnly: true });
    assert.equal(db.prepare("SELECT value FROM core_metadata WHERE key='storage_id'").get().value, core.storageId);
    assert.deepEqual(db.prepare('SELECT id, owner_id FROM core_topics').all().map(row => [row.id, row.owner_id]),
        [[core.seed, core.owner]]);
    assert.equal(db.prepare('SELECT (SELECT count(*) FROM works) + (SELECT count(*) FROM messages) AS n').get().n, 0);
    return fixture;
}

async function openPlanner(fixture, plannerToken, defer, clock) {
    const load = file => import(pathToFileURL(resolve(checkout, '../jso-fixture/src', file)).href);
    const [{ ScheduleStore }, { createJsoAgentBoundary }, { JSO_AGENT_PATH }] = await Promise.all([
        load('store.mjs'), load('jso-agent-host-v1.mjs'), load('jso-agent-api-v1.mjs')
    ]);
    const { jso, run, filename } = fixture;
    const store = new ScheduleStore({ filename, uploadRoot: join(run, jso.uploadRoot), clock, readOnly: true, writeAdmissionMode: 'disabled' });
    defer(() => store.close());
    assert.equal(store.readOnly, true);
    assert.equal(store.writeAdmissionControl.isDisabled(), true);
    assert.deepEqual(store.db.prepare('SELECT id FROM requests_v2').all().map(row => row.id), [jso.orderId]);
    const { handler } = createJsoAgentBoundary({ store, clock, identities: [{ token: plannerToken,
        subjectId: 'coffer-acceptance', mode: 'planner', resourceIds: [jso.resourceId] }] });
    const server = createServer(handler).listen(0, '127.0.0.1');
    defer(() => new Promise((done, fail) => {
        server.close(error => error ? fail(error) : done());
        server.closeAllConnections();
    }));
    await once(server, 'listening');
    const url = `http://127.0.0.1:${server.address().port}${JSO_AGENT_PATH}`;
    const read = async resourceScope => {
        const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
            headers: { authorization: `Bearer ${plannerToken}`, 'content-type': 'application/json' },
            body: JSON.stringify({ command: 'read_state', payload_json: JSON.stringify({ resourceScope }) }) });
        assert.equal(response.status, 200);
        return response.json();
    };
    const allowed = await read([jso.resourceId]);
    assert.equal(allowed.ok, true);
    assert.equal(allowed.writeAdmission, 'disabled');
    assert.deepEqual(allowed.orders.map(row => row.id), [jso.orderId]);
    assert.deepEqual(allowed.sessions.map(row => [row.scheduleItemId, row.resourceId]), [[jso.sessionId, jso.resourceId]]);
    assert.equal((await read(['JSO-DT-TEST-OTHER'])).code, 'FORBIDDEN');
    return url;
}

function replySdk(sdk, messages, config, acked, settled, received, resume) {
    const businessIds = [];
    let client, next = resume ? 1 : 0;
    let armed = false, consumed = false;
    const DWClient = class extends sdk.DWClient {
        constructor(options) {
            super(options);
            client = this;
        }
        registerCallbackListener(topic, receive) {
            return super.registerCallbackListener(topic, frame => {
                let event;
                try { event = typeof frame.data === 'string' ? JSON.parse(frame.data) : frame.data; }
                catch { received('unreadable'); return; }
                const turn = messages.indexOf(event?.text?.content);
                if (resume && (!armed || consumed || turn !== 1)) return;
                if (turn < 0 || turn > next) { received('not-the-test-phrase'); return; }
                const priorId = businessIds[turn];
                if (!wireId(event.msgId) || (priorId ? priorId !== event.msgId : businessIds.includes(event.msgId))) {
                    received('not-the-test-event');
                    return;
                }
                const { route, app } = config;
                if (frame.type !== 'CALLBACK' || frame.headers?.topic !== sdk.TOPIC_ROBOT ||
                    !wireId(frame.headers.messageId) || typeof frame.data !== 'string' ||
                    event.conversationType !== '1' || event.msgtype !== 'text' ||
                    routeKeys.some(key => event[key] !== route[key]) ||
                    event.robotCode !== app.VCP_JSO_DINGTALK_ROBOT_CODE || event.chatbotUserId !== app.VCP_JSO_DINGTALK_CHATBOT_USER_ID ||
                    [event.senderCorpId, event.chatbotCorpId].some(id => id !== app.VCP_JSO_DINGTALK_CORP_ID)) {
                    if (!resume) return receive(frame);
                    return;
                }
                if (resume) {
                    if (Buffer.byteLength(frame.data) > 16384 || requestId(config, event.msgId) === resume.work.request_id) return;
                    // Consume before forwarding. A failed or ambiguous admission never reopens this window.
                    consumed = true;
                }
                received('matched-test-phrase');
                businessIds[turn] = event.msgId;
                return receive(frame)?.then(receipt => {
                    if (receipt?.workId) {
                        if (!priorId && receipt.state === 'accepted' && turn === next) next++;
                        settled(receipt, turn, !priorId);
                    }
                    else received('not-admitted');
                    return receipt;
                });
            });
        }
        socketCallBackResponse(id, result) {
            super.socketCallBackResponse(id, result);
            acked();
        }
    };
    return { sdk: { DWClient, TOPIC_ROBOT: sdk.TOPIC_ROBOT }, client: () => client, arm: () => { armed = true; } };
}

function dryTransport(fixture, { app, route }, messages, replies, unknown, resume) {
    const topic = '/v1.0/im/bot/messages/get';
    let acks = 0, sends = 0;
    class DWClient {
        registerCallbackListener(key, receive) { assert.equal(key, topic); this.receive = receive; }
        async connect() {
            this.connected = this.registered = true;
            if (resume) assert.equal(this.receive(frame('before-ready', {
                msgId: 'second-business-id', text: { content: messages[1] }
            })), undefined);
        }
        disconnect() { this.connected = this.registered = false; }
        socketCallBackResponse(_id, ack) {
            using db = new DatabaseSync(fixture.ledger, { readOnly: true });
            assert.equal(db.prepare('SELECT count(*) AS n FROM works').get().n, resume || acks >= 2 ? 2 : 1);
            assert.deepEqual(ack, { success: true });
            if (++acks === 1) assert.equal(sends, 0);
        }
    }
    const frame = (id, patch) => ({ type: 'CALLBACK', headers: { messageId: id, topic }, data: JSON.stringify({
        ...route, senderCorpId: app.VCP_JSO_DINGTALK_CORP_ID, chatbotCorpId: app.VCP_JSO_DINGTALK_CORP_ID,
        robotCode: app.VCP_JSO_DINGTALK_ROBOT_CODE, chatbotUserId: app.VCP_JSO_DINGTALK_CHATBOT_USER_ID,
        conversationType: '1', msgtype: 'text', msgId: 'synthetic-business-id', text: { content: messages[0] }, ...patch
    }) });
    return { sdk: { DWClient, TOPIC_ROBOT: topic }, async streamFetch(url, options) {
        assert.equal(options.redirect, 'error');
        options.signal.throwIfAborted();
        if (url.endsWith('/oauth2/accessToken')) return Response.json({ accessToken: 'synthetic-token' });
        assert.equal(url, 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend');
        assert.deepEqual(JSON.parse(options.body), { robotCode: app.VCP_JSO_DINGTALK_ROBOT_CODE, userIds: [route.senderStaffId],
            msgKey: 'sampleText', msgParam: JSON.stringify({ content: replies[resume ? 1 : sends] }) });
        sends++;
        if (unknown && (resume || sends === 2)) return Response.json({});
        return Response.json({ processQueryKey: resume ? 'synthetic-resume-acceptance' : 'synthetic-acceptance' });
    }, async exercise(client) {
        assert.equal(client.receive(frame('unrelated', { text: { content: 'unrelated' } })), undefined);
        if (resume) {
            const second = { msgId: 'second-business-id', text: { content: messages[1] } };
            assert.equal(client.receive(frame('original-redelivery')), undefined);
            assert.equal(client.receive(frame('original-id', { ...second, msgId: 'synthetic-business-id' })), undefined);
            assert.equal(client.receive(frame('bare-followup', { ...second, text: { content: followup } })), undefined);
            for (const key of routeKeys) {
                assert.equal(client.receive(frame('wrong-route', { ...second, [key]: 'wrong' })), undefined);
            }
            const result = client.receive(frame('followup', second));
            assert.equal(client.receive(frame('concurrent-redelivery', second)), undefined);
            assert.equal(client.receive(frame('concurrent-extra', { ...second, msgId: 'third-business-id' })), undefined);
            assert.equal((await result)?.state, unknown ? 'unknown' : 'accepted');
            assert.equal(client.receive(frame('post-settlement-redelivery', second)), undefined);
            assert.deepEqual([acks, sends], [1, 1]);
            return;
        }
        for (const key of routeKeys) {
            assert.deepEqual(await client.receive(frame('wrong-route', { [key]: 'wrong', msgId: 'wrong' })), { state: 'ignored' });
        }
        const second = { msgId: 'second-business-id', text: { content: messages[1] } };
        if (messages.length === 2) assert.equal(client.receive(frame('early', second)), undefined);
        const first = await client.receive(frame('first'));
        assert.equal(first?.state, 'accepted');
        assert.deepEqual(await client.receive(frame('redelivery')), first);
        assert.equal(client.receive(frame('second', { msgId: 'second-business-id' })), undefined);
        if (messages.length === 2) {
            const followup = await client.receive(frame('followup', second));
            assert.equal(followup?.state, unknown ? 'unknown' : 'accepted');
            assert.deepEqual(await client.receive(frame('followup-redelivery', second)), followup);
            assert.equal(client.receive(frame('extra', { ...second, msgId: 'third-business-id' })), undefined);
        }
        assert.deepEqual([acks, sends], [2 * messages.length, messages.length]);
    } };
}

function scheduleReply(facts, turn) {
    const format = new Intl.DateTimeFormat('zh-CN', { timeZone: facts.businessTimeZone, timeStyle: 'short' });
    const interval = (start, end) => `${format.format(new Date(start))}–${format.format(new Date(end))}`;
    if (turn === 0) {
        const { plannedStart, plannedEnd } = facts.sessions[0];
        return `今天（${facts.date}）有一场已排定的拍摄，时间是 ${interval(plannedStart, plannedEnd)}。`;
    }
    const { date, windows } = facts.tomorrow;
    const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: facts.businessTimeZone });
    assert.equal(facts.sessions.filter(session => localDate.format(new Date(session.plannedStart)) === date).length, 0);
    return `明天（${date}）没有已排场次，工作日历开放时段是 ${windows.map(({ start, end }) => interval(start, end)).join('、')}。`;
}

async function run(mode, manifest, target, signal, emit) {
    const agent = mode.startsWith('--agent-');
    const resumeMode = mode.startsWith('--agent-resume-');
    const check = mode === '--agent-resume-check';
    const firstOnly = mode === '--agent-dry-run-first';
    const unknown = mode.endsWith('-unknown');
    const dry = mode === '--dry-run' || mode.includes('-dry-run');
    const liveAgent = mode === '--agent-live' || mode === '--agent-resume-live';
    const cleanups = [];
    const defer = cleanup => cleanups.push(cleanup);
    let stage = 'configuration', fixture, core, connection, jsoBytes, resume, ackCount = 0, failed = false;
    try {
        assert.ok(dry || mode === '--live' || liveAgent || check);
        if (dry || check) require('../../integration/restrict-network.cjs').restrictNodeNetwork();
        const config = check ? null : configuration(dry, process.env);
        const model = agent ? (dry ? 'jso-board-offline-fixture' : process.env[providerNames.model]) : 'synthetic';
        if (liveAgent) {
            stage = 'provider-runtime';
            assert.ok(providerPreflight(process.env).ready);
            assert.ok(wireId(process.env[providerNames.apiKey]));
        }
        stage = 'held-fixture';
        fixture = await heldRun(manifest, resumeMode);
        emit({ event: 'run-copy', directory: fixture.run });
        if (resumeMode) {
            stage = 'first-turn-snapshot';
            resume = await snapshotFirstTurn(fixture, target, !dry);
            emit({ event: 'original-receipt', ...resume.receipt });
            if (check) return 0;
            assert.equal(model, resume.model);
        }
        signal.throwIfAborted();
        const date = fixture.jso.scheduledDate;
        const anchor = Date.parse(date + 'T00:00:00Z');
        if (agent) assert.equal(new Date(anchor).toISOString().slice(0, 10), date);
        const clock = agent ? () => new Date(anchor) : undefined;
        const tomorrow = agent ? new Date(anchor + 86400000).toISOString().slice(0, 10) : undefined;
        if (agent) jsoBytes = await readFile(fixture.filename);
        stage = 'scoped-planner';
        const plannerToken = token();
        const plannerUrl = await openPlanner(fixture, plannerToken, defer, clock);
        signal.throwIfAborted();

        stage = 'native-core';
        const { localProvider, host } = require('./coreSingleHarness.cjs');
        const provider = liveAgent ? { url: process.env[providerNames.url] } : await localProvider({ after: defer });
        const apiKey = liveAgent ? process.env[providerNames.apiKey] : 'fixture';
        if (agent) assert.ok(providerPreflight({ [providerNames.url]: provider.url, [providerNames.model]: model }).ready);
        process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH = join(fixture.run, 'tool-records.json');
        process.env.VCP_TOOL_CALL_RECORDS_DB_PATH = join(fixture.run, 'tool-records.sqlite');
        await writeFile(process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH, '{"enabled":false}\n');
        const { chat, pluginManager } = host(provider, { apiKey });
        defer(() => pluginManager.toolApprovalManager.shutdown());
        defer(() => require(join(box, 'modules/toolCallRecordStore')).shutdown());
        const agents = require(join(box, 'modules/agentManager'));
        agents.setAgentDir(join(checkout, 'docs/examples'));
        agents.agentMap.set('JSOBoard', 'JSOBoardDingTalk.txt');
        const marker = 'JSO'+String.fromCharCode(22238,21253)+'-'+randomBytes(5).toString('hex');
        const firstQuestion = `按隔离演练日期 ${date} 算作今天，今天有什么安排？【${marker}】`;
        const messages = resume ? [resume.history[0].content, `${followup}【${randomBytes(8).toString('hex')}】`] :
            agent ? (firstOnly ? [firstQuestion] : [firstQuestion, followup]) : [marker];
        const replies = agent ? [] : [reply];
        const bridgeEnv = { ...config.app, VCP_CORE_MODE: 'local', VCP_CORE_DATA_DIR: fixture.directory,
            VCP_CORE_WORKSPACE: fixture.core.workspace, VCP_JSO_DINGTALK_OWNER: fixture.core.owner,
            VCP_JSO_DINGTALK_SEED: fixture.core.seed, VCP_JSO_DINGTALK_PLANNER_URL: plannerUrl,
            VCP_JSO_DINGTALK_MEMBERS: JSON.stringify([{ ...config.route, resourceId: fixture.jso.resourceId, plannerToken }]) };
        const transport = dry ? dryTransport(fixture, config, messages, replies, unknown, resume) : {};
        const sdk = transport.sdk ?? require(require.resolve('dingtalk-stream/dist/index.cjs', { paths: [box] }));
        let finished = false, followUpReady = false;
        const observed = replySdk(sdk, messages, config, () => emit({ event: 'ack-attempted', count: ++ackCount }), (receipt, turn, firstDelivery) => {
            if (!dry) emit({ event: 'callback-result', workId: receipt.workId, state: receipt.state, ...(agent && { turn: turn + 1 }) });
            if (!firstDelivery) return;
            if (agent && (receipt.state !== 'accepted' || turn === 1)) finished = true;
            if (liveAgent && !finished && !followUpReady) {
                followUpReady = true;
                emit({ event: 'follow-up-ready', phrase: messages[1] });
            }
        }, status => { if (!dry) emit({ event: 'callback-observed', status }); }, resume);
        const { jsoDingTalkStartupConfig } = require(join(box, 'modules/jsoDingTalkStartup'));
        const plannerReads = [];
        const bridge = jsoDingTalkStartupConfig(bridgeEnv, { ...transport, sdk: observed.sdk, includeTomorrow: agent, clock,
            ...(agent && dry && { async plannerFetch(url, options) {
                const response = await fetch(url, options);
                const { command, payload_json } = JSON.parse(options.body);
                plannerReads.push({ command, args: JSON.parse(payload_json), result: await response.clone().json() });
                return response;
            } }) });
        stage = 'planner-calendar';
        const facts = await bridge.readPlanner({ userId: config.route.senderStaffId }, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
        assert.deepEqual(facts.sessions.map(row => row.scheduleItemId), [fixture.jso.sessionId]);
        if (agent) {
            assert.deepEqual([facts.date, facts.tomorrow.date, facts.businessTimeZone], [date, tomorrow, 'Asia/Shanghai']);
            const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: facts.businessTimeZone });
            assert.equal(localDate.format(new Date(facts.sessions[0].plannedStart)), date);
            if (dry) replies.push(...messages.map((_message, turn) => scheduleReply(facts, turn)));
            if (dry && resume) assert.equal(resume.history[1].content, replies[0]);
        }
        plannerReads.length = 0;
        let validTurns = 0;
        if (!liveAgent) provider.setReply((body, res, req) => {
            const prompt = body.messages.find(message => message.role === 'system')?.content;
            const turn = provider.calls.length - 1 + (resume ? 1 : 0);
            try {
                const provided = JSON.parse(body.messages.at(-2)?.content).latestAuthorizedJsoFacts;
                assert.ok(prompt?.includes('latestAuthorizedJsoFacts'));
                assert.equal(body.model, model);
                assert.equal(req.url, '/v1/chat/completions');
                assert.equal(req.headers.authorization, 'Bearer ' + apiKey);
                assert.equal(provided.resource.resourceId, fixture.jso.resourceId);
                assert.deepEqual(provided.sessions.map(row => row.scheduleItemId), [fixture.jso.sessionId]);
                assert.ok(Array.isArray(provided.windows));
                assert.equal(body.messages.at(-1)?.content, messages[turn]);
                if (agent) {
                    const currentTurn = provider.calls.length - 1;
                    const [state, calendar] = plannerReads.slice(currentTurn * 2);
                    assert.equal(plannerReads.length, (currentTurn + 1) * 2);
                    assert.equal(state.command, 'read_state');
                    assert.deepEqual(state.args, { resourceScope: [fixture.jso.resourceId] });
                    assert.equal(state.result.writeAdmission, 'disabled');
                    assert.deepEqual(state.result.orders.map(row => row.id), [fixture.jso.orderId]);
                    assert.equal(calendar.command, 'preview_calendar');
                    assert.deepEqual(calendar.args, { resourceId: fixture.jso.resourceId, startDate: date, endDate: tomorrow });
                    assert.deepEqual(calendar.result.days.map(day => [day.date, day.windows.length]), [[date, 2], [tomorrow, 2]]);
                    const shanghai = instant => new Date(Date.parse(instant) + 8 * 3600000)
                        .toISOString().replace('.000Z', '+08:00');
                    const localWindows = day => day.windows.map(window => ({
                        ...window, start: shanghai(window.start), end: shanghai(window.end)
                    }));
                    assert.deepEqual(provided, { resource: state.result.resources[0],
                        sessions: state.result.sessions.map(row => ({
                            ...row, plannedStart: shanghai(row.plannedStart), plannedEnd: shanghai(row.plannedEnd)
                        })),
                        date, windows: localWindows(calendar.result.days[0]), businessTimeZone: 'Asia/Shanghai',
                        tomorrow: { date: tomorrow, windows: localWindows(calendar.result.days[1]) } });
                    assert.equal(provided.sessions[0].plannedStart, `${date}T09:00:00+08:00`);
                    assert.deepEqual(body.messages.filter(row => row.role !== 'system').slice(0, -2).map(row => [row.role, row.content]),
                        turn === 0 ? [] : [['user', messages[0]], ['assistant', replies[0]]]);
                    assert.equal(scheduleReply(provided, turn), replies[turn]);
                }
                validTurns++;
                res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: replies[turn] }, finish_reason: 'stop' }] }));
            } catch { res.writeHead(400).end(); }
        });
        signal.throwIfAborted();
        stage = 'stream-registration';
        const express = require(require.resolve('express', { paths: [box] }));
        const { startCoreHost } = require(join(box, 'core/host'));
        // The normal host and adapter run in process. Core has no listening socket in this run.
        core = startCoreHost({ app: express(), chat, listenHost: '127.0.0.1', serverKey: token(), env: bridgeEnv }, bridge);
        if (resume) {
            stage = 'verified-member';
            const actor = core.jsoDingTalk.actor(resume.work.principal);
            assert.equal(actor?.topicKey, resume.work.conversation_id);
            const topic = core.jsoDingTalk.topic(actor, actor.topicKey, 'execute');
            assert.equal(topic.key, resume.work.conversation_id);
            assert.equal(core.local.configuration(topic).model, resume.model);
        } else if (agent) {
            const owner = core.local.ownerRecord('agent', fixture.core.owner);
            await core.local.defineAgent(fixture.core.owner, { version: owner.version,
                config: { name: 'JSOBoard', model, systemPrompt: '{{agent:JSOBoard}}' } }, () => signal.throwIfAborted());
            assert.equal(JSON.parse(core.local.ownerRecord('agent', fixture.core.owner).configuration).model, model);
        }
        if (resume) {
            stage = 'resume-run-claim';
            signal.throwIfAborted();
            const claim = dry ? `jso-agent-resume-${target.run}.json` : 'jso-agent-resume.json';
            await writeFile(join(fixture.root, claim),
                JSON.stringify({ run: fixture.run, originalWorkId: resume.work.id }) + '\n', { flag: 'wx', flush: true });
        } else if (liveAgent) {
            stage = 'live-run-claim';
            // Never start a second live window from this hold after a possible send.
            await writeFile(join(fixture.root, 'jso-agent-live.json'), JSON.stringify({ run: fixture.run }) + '\n', { flag: 'wx' });
        }
        stage = 'stream-registration';
        connection = core.jsoDingTalk.startStream();
        await Promise.race([connection, once(signal, 'abort')]);
        signal.throwIfAborted();
        const client = observed.client();
        const { setTimeout: sleep } = require('node:timers/promises');
        // The live robot gateway can deliver CALLBACK without a REGISTERED system frame.
        assert.ok(client.connected);
        signal.throwIfAborted();
        emit({ event: 'ready', mode: dry ? 'offline' : 'live', provider: agent ? (dry ? 'offline-mock' : 'approved-isolated') : 'synthetic',
            ...(agent && { date, tomorrow }), ...(dry || resume ? {} : { phrase: messages[0] }) });
        if (resume) {
            observed.arm();
            if (!dry) emit({ event: 'follow-up-ready', phrase: messages[1] });
        }
        stage = 'private-reply';
        if (dry) {
            await transport.exercise(client);
            assert.equal(provider.calls.length, resume ? 1 : messages.length);
            assert.equal(validTurns, resume ? 1 : messages.length);
            if (agent) emit({ event: 'verified-turns', turns: validTurns, plannerReads: plannerReads.length });
        } else {
            while (client.connected && !finished) await sleep(250, undefined, { signal });
        }
        if (agent) {
            const works = core.store.db.prepare('SELECT conversation_id, principal FROM works').all();
            if (works.length) assert.throws(() => core.topic(core.local.actor, fixture.core.workspace,
                works[0].conversation_id, 'read'), { code: 'CORE_TOPIC_NOT_FOUND' });
        }
    } catch {
        if (!signal.aborted) {
            failed = true;
            emit({ event: 'failed', stage });
        }
    } finally {
        for (const cleanup of [() => core?.close(), ...cleanups.reverse()]) {
            try { await cleanup(); }
            catch { failed = true; emit({ event: 'failed', stage: 'shutdown' }); }
        }
        try {
            await connection?.catch(() => {});
            if (core) {
                using db = new DatabaseSync(fixture.ledger, { readOnly: true });
                const works = db.prepare('SELECT * FROM works ORDER BY admitted_seq').all();
                const turns = works.map(work => receipt(db, work));
                if (resume) emit({ event: 'second-receipt', ...(turns[1]
                    ? { ...turns[1], replyMessageId: works[1].reply_message_id }
                    : { workId: null, committed: false, delivery: 'missing' }) });
                if (agent && !firstOnly) {
                    const samePrivateTopic = works.length === 2 && works.every(work =>
                        work.conversation_id === works[0].conversation_id && work.conversation_id !== fixture.core.seed &&
                        work.principal === works[0].principal && work.principal.startsWith('jso-dingtalk:'));
                    const history = db.prepare('SELECT conversation_id, role FROM messages ORDER BY created_seq').all();
                    const continuousHistory = samePrivateTopic &&
                        history.map(row => row.role).join(',') === 'user,assistant,user,assistant' &&
                        history.every(row => row.conversation_id === works[0].conversation_id);
                    const invocations = db.prepare('SELECT count(*) AS n FROM work_invocations').get().n;
                    const jsoUnchanged = jsoBytes.equals(await readFile(fixture.filename));
                    emit({ event: 'ledger', works: works.length, ...(resume ? {} : { turns }),
                        samePrivateTopic, continuousHistory, invocations, jsoUnchanged, ackAttempts: ackCount });
                    failed ||= !continuousHistory || invocations !== 0 || !jsoUnchanged;
                    if (resume) failed ||= JSON.stringify(works[0]) !== JSON.stringify(resume.work) ||
                        JSON.stringify(db.prepare('SELECT * FROM messages ORDER BY created_seq LIMIT 2').all()) !== JSON.stringify(resume.history);
                } else {
                    emit({ event: 'ledger', works: works.length,
                        ...(turns[0] ?? { committed: false, delivery: 'missing' }), ackAttempts: ackCount });
                }
                failed ||= works.length !== (agent && !firstOnly ? 2 : 1) || ackCount < (resume ? 1 : works.length) || turns.some((turn, i) =>
                    turn.work !== 'completed' || !turn.committed || turn.delivery !== (unknown && i === 1 ? 'unknown' : 'accepted'));
            }
            failed ||= check ? !resume : !core;
            emit({ event: 'closed', ok: !failed });
        } catch {
            emit({ event: 'failed', stage: 'shutdown' });
            failed = true;
        }
    }
    return failed ? 1 : 0;
}

if (require.main === module && process.send) {
    const stop = new AbortController();
    const emit = receipt => { if (process.connected) process.send(receipt, () => {}); };
    const requestStop = () => {
        if (stop.signal.aborted) return;
        emit({ event: 'stop-requested' });
        stop.abort();
    };
    process.on('SIGINT', requestStop);
    process.on('SIGTERM', requestStop);
    process.on('message', message => { if (message === 'stop') requestStop(); });
    process.once('disconnect', () => {
        stop.abort();
        setTimeout(() => process.exit(1), 9000).unref();
    });
    const [mode, manifest, runName, workId] = process.argv.slice(2);
    run(mode, manifest, { run: runName, workId }, stop.signal, emit)
        .then(code => { process.exitCode = code; if (process.connected) process.disconnect(); });
}
