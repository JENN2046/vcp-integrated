'use strict';

const assert = require('node:assert/strict');
const { fork, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');
const test = require('node:test');

const peer = process.env.JSO_TEST_ROOT;
const hold = process.env.JSO_DINGTALK_OFFLINE_ACCEPTANCE === '1';
const resourceId = 'JSO-DT-TEST-ORDER';
const otherResourceId = 'JSO-DT-TEST-OTHER';
const date = '2026-10-12';
const clock = () => new Date(date + 'T00:00:00Z');
const token = () => randomBytes(32).toString('hex');

async function listen(handler) {
    const server = createServer(handler).listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        origin: 'http://127.0.0.1:' + server.address().port,
        close() {
            if (!server.listening) return;
            return new Promise((done, fail) => {
                server.close(error => error ? fail(error) : done());
                server.closeAllConnections();
            });
        }
    };
}

async function request(url, credential, body) {
    const response = await fetch(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
        ...(body && { method: 'POST', body: JSON.stringify(body) })
    });
    return { status: response.status, body: await response.json() };
}

test('native JSO HTTP planner reads exactly one scheduled test order within its resource scope', {
    skip: !peer && !hold && 'Set JSO_TEST_ROOT to the isolated companion JSO checkout', timeout: 30000
}, async t => {
    let parent = tmpdir();
    if (hold) {
        assert.equal(peer, resolve(__dirname, '../../../jso-fixture'));
        assert.equal(process.env.VCP_TEST_SERVER, undefined);
        require('../collaboration/fixtures/loopback.cjs');
        parent = join(await realpath(resolve(__dirname, '../..')), '.runs');
        await mkdir(parent, { recursive: true });
        assert.equal(await realpath(parent), parent, 'The hold parent must be inside this checkout');
    }
    const { jsoDingTalkStartupConfig } = require(resolve(process.env.VCP_TEST_SERVER ||
        join(__dirname, '../../apps/server'), 'modules/jsoDingTalkStartup.js'));
    const load = path => import(pathToFileURL(resolve(peer, path)).href);
    const [{ initializeWritableSchema }, { ScheduleStore }, { createHttpApp },
        { createSchedulingV2Application }, { createBusinessRuntimeAuthV1 },
        { businessInitialResource, businessInitialConfigV3 }, { scheduleOrders },
        { databaseFacts }, { createJsoAgentBoundary }, { JSO_AGENT_PATH }] = await Promise.all([
        load('src/sqlite-schema-v2.mjs'), load('src/store.mjs'), load('src/http-app.mjs'),
        load('src/server.mjs'), load('src/business-runtime-auth-v1.mjs'), load('src/business-defaults-v1.mjs'),
        load('tests/support/first-launch-v3-fixture.mjs'), load('tests/support/studio-day-fixture.mjs'),
        load('src/jso-agent-host-v1.mjs'), load('src/jso-agent-api-v1.mjs')
    ]);

    const root = await mkdtemp(join(parent, 'jso-dingtalk-planner-'));
    let retained = false;
    const cleanups = [() => retained ? undefined : rm(root, { recursive: true, force: true })];
    t.after(async () => {
        for (const cleanup of cleanups.reverse()) await cleanup();
    });
    const filename = join(root, 'synthetic.sqlite');
    const uploadRoot = join(root, 'uploads');

    // Use JSO's application-test bootstrap on a new fixture DB, independent of the maintenance entry point.
    const bootstrap = new DatabaseSync(filename);
    try {
        bootstrap.exec('PRAGMA foreign_keys=ON');
        assert.equal(initializeWritableSchema(bootstrap, { now: clock }).version, 12);
        bootstrap.prepare('INSERT INTO revision_counters VALUES (1,0,0,?)').run(clock().toISOString());
    } finally {
        bootstrap.close();
    }

    const store = new ScheduleStore({ filename, uploadRoot, clock, orphanCleanupMode: 'disabled' });
    let writerClosed = false;
    cleanups.push(() => { if (!writerClosed) store.close(); });
    const admin = token();
    const planner = token();
    const authenticate = createBusinessRuntimeAuthV1({ identities: [{ token: admin, subjectId: 'synthetic-admin',
        role: 'administrator', resourceIds: [resourceId, otherResourceId] }] });
    const scheduling = createSchedulingV2Application({ store, authenticate, clock });
    const business = await listen(createHttpApp({ store, scheduling }));
    cleanups.push(business.close);
    async function ok(path, body) {
        const result = await request(business.origin + path, admin, body);
        assert.equal(result.status, 200, `${path}: ${result.body.code}`);
        return result.body;
    }
    const state = () => ok('/api/v3/business/state');
    const resources = [resourceId, otherResourceId].map(id => ({ ...businessInitialResource(id), v1DisplayPlace: id }));
    for (const resource of resources) {
        const { scheduleRevision, projectionRevision } = (await state()).revisions;
        await ok('/api/v3/business/resources', { operationId: `REGISTER-${resource.resourceId}`, resource,
            expectedScheduleRevision: scheduleRevision, expectedProjectionRevision: projectionRevision });
    }
    const config = businessInitialConfigV3(resources[0], date);
    config.resourceCalendars.push(...businessInitialConfigV3(resources[1], date).resourceCalendars);
    const { projectionRevision } = (await state()).revisions;
    const preview = await ok('/api/v3/business/config/preview', { configJson: config,
        expectedProjectionRevision: projectionRevision, baseConfigDigest: null });
    const configVersion = 'SYNTHETIC-DT-PLANNER';
    await ok('/api/v3/business/config/publish', { operationId: 'DT-TEST-CONFIG', configVersion,
        algorithmVersion: 'deterministic-scheduler-v2', calendarCompilerVersion: 'calendar-compiler-v3',
        estimatePolicyVersion: 'estimate-policy-v1', configJson: preview.configJson, configDigest: preview.configDigest });
    await ok('/api/v3/business/config/activate', { operationId: 'DT-TEST-ACTIVATE', configVersion,
        expectedProjectionRevision: projectionRevision });

    const sessions = await scheduleOrders({ resourceId, state, ok }, 1);
    assert.equal(sessions.length, 1);
    const sessionId = sessions[0].id;
    const orders = store.db.prepare('SELECT id FROM requests_v2').all();
    assert.equal(orders.length, 1);
    const orderId = orders[0].id;
    assert.deepEqual(store.db.prepare('SELECT resource_id FROM scheduling_resources ORDER BY resource_id').all()
        .map(row => row.resource_id), [resourceId, otherResourceId].sort());
    await business.close();
    store.close();
    writerClosed = true;

    const readOnlyStore = new ScheduleStore({ filename, uploadRoot, clock, readOnly: true, writeAdmissionMode: 'disabled' });
    let readerClosed = false;
    cleanups.push(() => { if (!readerClosed) readOnlyStore.close(); });
    assert.equal(readOnlyStore.readOnly, true);
    assert.equal(readOnlyStore.writeAdmissionControl.isDisabled(), true);
    const before = databaseFacts(readOnlyStore.db);
    const { handler } = createJsoAgentBoundary({ store: readOnlyStore, clock, identities: [{ token: planner,
        subjectId: 'synthetic-planner', mode: 'planner', resourceIds: [resourceId] }] });
    const listener = await listen(handler);
    cleanups.push(listener.close);
    const plannerUrl = listener.origin + JSO_AGENT_PATH;
    const call = (command, args, credential = planner) => request(plannerUrl, credential,
        { command, payload_json: JSON.stringify(args) });

    const read = await call('read_state', { resourceScope: [resourceId] });
    assert.equal(read.status, 200);
    assert.equal(read.body.ok, true);
    assert.equal(read.body.agent?.mode, 'planner');
    assert.equal(read.body.writeAdmission, 'disabled');
    assert.deepEqual(read.body.resources.map(row => row.resourceId), [resourceId]);
    assert.deepEqual(read.body.orders.map(row => row.id), [orderId]);
    assert.deepEqual(read.body.sessions.map(row => [row.scheduleItemId, row.resourceId]), [[sessionId, resourceId]]);
    assert.deepEqual(read.body.progress.map(row => [row.scheduleItemId, row.requestIds]), [[sessionId, [orderId]]]);
    assert.equal(read.body.unassignedOrdersIncluded, false);

    const calendarArgs = { resourceId, startDate: date, endDate: date };
    const calendar = await call('preview_calendar', calendarArgs);
    assert.equal(calendar.status, 200);
    assert.equal(calendar.body.ok, true);
    assert.equal(calendar.body.agent?.mode, 'planner');
    assert.equal(calendar.body.resourceId, resourceId);
    assert.deepEqual(calendar.body.days.map(day => day.date), [date]);
    assert.equal(calendar.body.days[0].windows.length, 2);
    for (const scope of [[otherResourceId], [resourceId, otherResourceId]]) {
        assert.deepEqual(await call('read_state', { resourceScope: scope }),
            { status: 200, body: { ok: false, code: 'FORBIDDEN', agent: read.body.agent } });
    }
    assert.deepEqual(await call('preview_calendar', { ...calendarArgs, resourceId: otherResourceId }),
        { status: 200, body: { ok: false, code: 'FORBIDDEN', agent: calendar.body.agent } });
    assert.deepEqual(await call('reschedule', {}), { status: 200, body: { ok: false, code: 'AGENT_SUGGEST_ONLY' } });
    assert.deepEqual(await call('read_state', { resourceScope: [resourceId] }, admin),
        { status: 401, body: { ok: false, code: 'UNAUTHENTICATED' } });

    const member = { senderStaffId: 'test-staff', senderId: 'test-sender', conversationId: 'test-chat' };
    const startupEnvironment={ VCP_CORE_DATA_DIR: root, VCP_JSO_DINGTALK_OWNER: 'test-owner',
        VCP_JSO_DINGTALK_SEED: 'test-seed', VCP_JSO_DINGTALK_CORP_ID: 'test-corp', VCP_JSO_DINGTALK_ROBOT_CODE: 'test-robot',
        VCP_JSO_DINGTALK_CHATBOT_USER_ID: 'test-bot', VCP_JSO_DINGTALK_CLIENT_ID: token(), VCP_JSO_DINGTALK_CLIENT_SECRET: token(),
        VCP_JSO_DINGTALK_PLANNER_URL: plannerUrl,
        VCP_JSO_DINGTALK_MEMBERS: JSON.stringify([{ ...member, resourceId, plannerToken: planner }]) };
    const startup = jsoDingTalkStartupConfig(startupEnvironment, { sdk: {}, clock });
    const adapter = await startup.readPlanner({ userId: member.senderStaffId }, AbortSignal.timeout(5000));
    assert.deepEqual(adapter.resource, read.body.resources[0]);
    assert.equal(adapter.businessTimeZone, 'Asia/Shanghai');
    assert.equal(adapter.shootingApplication, undefined);
    const url = 'https://jso.example.invalid/api/v3/studio-coordination/shooting-entry';
    const statusUrl = new URL('/internal/studio-shooting/status',plannerUrl).href;
    const intakeId='90000000-1111-4222-8333-000000000000', statusToken='s'.repeat(43);
    let lookedUp=0;
    let progress = { state: 'scheduled', delivery: 'delivered' };
    const memberRows=[{...member,resourceId,plannerToken:planner,shootingStatusToken:statusToken}];
    const statusEnv={...startupEnvironment,VCP_JSO_DINGTALK_SHOOTING_STATUS_URL:statusUrl,
        VCP_JSO_DINGTALK_MEMBERS:JSON.stringify(memberRows)};
    const byReceipt=jsoDingTalkStartupConfig(statusEnv,{sdk:{},clock,plannerFetch:async (endpoint,options)=>{
        if(endpoint!==statusUrl)return fetch(endpoint,options);
        lookedUp++;
        assert.equal(options.headers.authorization,'Bearer '+statusToken);
        assert.equal(options.redirect,'error');
        assert.deepEqual(JSON.parse(options.body),{id:intakeId});
        return Response.json({ok:true,id:intakeId,...progress,orderId:'SYNTHETIC-APPROVED',
            path:'INTERNAL_NOT_FOR_PROVIDER'});
    }});
    assert.equal((await byReceipt.readPlanner({userId:member.senderStaffId},AbortSignal.timeout(5000))).shootingStatus,undefined);
    assert.equal(lookedUp,0);
    assert.deepEqual((await byReceipt.readPlanner({userId:member.senderStaffId},AbortSignal.timeout(5000),{intakeId})).shootingStatus,
        {id:intakeId,state:'scheduled',orderId:'SYNTHETIC-APPROVED',delivery:'delivered'});
    assert.equal(lookedUp,1);
    // JSO #109 uses the legacy order_closed state plus an additive completion flag.
    for (const expected of [
        { state: 'order_closed' },
        { state: 'order_closed', shootingCompleted: true },
        { state: 'order_closed', shootingCompleted: true, delivery: 'partially_ready' },
        { state: 'order_closed', shootingCompleted: true, delivery: 'delivered' }
    ]) {
        progress = expected;
        const facts = await byReceipt.readPlanner({ userId: member.senderStaffId }, AbortSignal.timeout(5000), { intakeId });
        assert.deepEqual(facts.shootingStatus, { id: intakeId, orderId: 'SYNTHETIC-APPROVED', ...expected });
    }
    assert.throws(()=>jsoDingTalkStartupConfig({...statusEnv,VCP_JSO_DINGTALK_SHOOTING_STATUS_URL:'http://example.invalid/internal/studio-shooting/status'},{sdk:{}}),
        {code:'JSO_DINGTALK_STARTUP_CONFIG_INVALID'});
    const on = jsoDingTalkStartupConfig({ ...startupEnvironment, VCP_JSO_DINGTALK_APPLICATION_URL: url }, { sdk: {}, clock });
    assert.deepEqual((await on.readPlanner({userId:member.senderStaffId},AbortSignal.timeout(5000))).shootingApplication,
        {url,reservation:'not_created_by_submission'});
    for(const unsafe of [url+'?token=private',url.replace('https:','http:'),url.replace('shooting-entry','other')])
        assert.throws(()=>jsoDingTalkStartupConfig({...startupEnvironment,VCP_JSO_DINGTALK_APPLICATION_URL:unsafe},{sdk:{}}),
            {code:'JSO_DINGTALK_STARTUP_CONFIG_INVALID'});
    const shanghai = instant => new Date(Date.parse(instant) + 8 * 3600000).toISOString().replace('.000Z', '+08:00');
    assert.deepEqual(adapter.sessions, read.body.sessions.map(row => ({
        ...row, plannedStart: shanghai(row.plannedStart), plannedEnd: shanghai(row.plannedEnd)
    })));
    assert.equal(adapter.date, date);
    const tomorrow = '2026-10-13';
    const next = await call('preview_calendar', { resourceId, startDate: tomorrow, endDate: tomorrow });
    const localWindows = result => result.body.days[0].windows.map(window => ({
        ...window, start: shanghai(window.start), end: shanghai(window.end)
    }));
    assert.deepEqual(adapter.windows, localWindows(calendar));
    assert.deepEqual(adapter.tomorrow, { date: tomorrow, windows: localWindows(next) });
    assert.equal(databaseFacts(readOnlyStore.db), before);
    t.diagnostic(`JSO request ${orderId}, session ${sessionId}, resource ${resourceId}, ${calendar.body.days[0].windows.length} calendar windows`);
    if (hold) {
        const { exerciseSeededHost } = require('./fixtures/jsoDingTalkAcceptance.cjs');
        const core = await exerciseSeededHost(t, { root, plannerUrl, planner, resourceId, clock, expectedFacts: adapter, listen, request });
        assert.equal(databaseFacts(readOnlyStore.db), before);
        await listener.close();
        readOnlyStore.close();
        readerClosed = true;
        const manifest = join(root, 'hold.json');
        await writeFile(manifest, JSON.stringify({
            state: 'held-offline', jso: { database: 'synthetic.sqlite', uploadRoot: 'uploads',
                resourceId, orderId, sessionId, scheduledDate: date, previewDate: adapter.date,
                previewWindows: adapter.windows.length }, core
        }, null, 2) + '\n', { flag: 'wx' });
        retained = true;
        t.diagnostic(`Closed offline hold: ${manifest}`);
        await t.test('Coffer launcher guards, pinned CommonJS SDK, and private-reply receipts', async () => {
            const box = resolve(__dirname, '../../apps/server');
            const sdk = require(require.resolve('dingtalk-stream/dist/index.cjs', { paths: [box] }));
            assert.equal(typeof sdk.DWClient, 'function');
            assert.equal(sdk.TOPIC_ROBOT, '/v1.0/im/bot/messages/get');
            function launch(args, settings = {}) {
                const result = spawnSync(process.execPath, [resolve(__dirname, '../run-coffer-private-reply.cjs'), ...args], {
                    env: { ...process.env, ...settings }, encoding: 'utf8', timeout: 15000
                });
                assert.ifError(result.error);
                return result;
            }
            const disabled = launch([], { VCP_JSO_DINGTALK_ENABLED: '1' });
            assert.equal(disabled.status, 0);
            assert.match(disabled.stdout, /closed/);
            const missing = launch(['--live', manifest], { VCP_JSO_DINGTALK_ENABLED: '1' });
            assert.equal(missing.status, 1);
            assert.match(missing.stderr, /runtime inputs/);
            assert.equal(missing.stdout, '');
            const fakeInputs = { VCP_JSO_DINGTALK_ENABLED: '1', VCP_JSO_DINGTALK_ROUTE: 'invalid',
                VCP_JSO_DINGTALK_CORP_ID: 'synthetic-corp', VCP_JSO_DINGTALK_ROBOT_CODE: 'synthetic-robot',
                VCP_JSO_DINGTALK_CHATBOT_USER_ID: 'synthetic-bot', VCP_JSO_DINGTALK_CLIENT_ID: 'synthetic-app',
                VCP_JSO_DINGTALK_CLIENT_SECRET: 'synthetic-do-not-print' };
            const disabledLive = launch(['--live', manifest], { ...fakeInputs, VCP_JSO_DINGTALK_ENABLED: '0' });
            assert.equal(disabledLive.status, 1);
            assert.equal(disabledLive.stdout, '');
            const invalid = launch(['--live', manifest], fakeInputs);
            assert.equal(invalid.status, 1);
            assert.deepEqual(invalid.stdout.trim().split(/\r?\n/).map(JSON.parse), [
                { event: 'failed', stage: 'configuration' }, { event: 'closed', ok: false }
            ]);
            assert.doesNotMatch(invalid.stderr, /synthetic-do-not-print/);
            const sources = [filename, join(root, 'core/core.sqlite')];
            const original = await Promise.all(sources.map(file => readFile(file)));
            const result = launch(['--dry-run', manifest], { VCP_JSO_DINGTALK_ENABLED: '1', VCP_JSO_DINGTALK_ROUTE: 'invalid' });
            assert.equal(result.status, 0, result.stdout + result.stderr);
            const receipts = result.stdout.trim().split(/\r?\n/).map(JSON.parse);
            assert.deepEqual(receipts.slice(1), [{ event: 'ready', mode: 'offline', provider: 'synthetic' },
                { event: 'ack-attempted', count: 1 }, { event: 'ack-attempted', count: 2 },
                { event: 'ledger', works: 1, workId: receipts[4]?.workId, work: 'completed', committed: true,
                    delivery: 'accepted', ackAttempts: 2 }, { event: 'closed', ok: true }]);
            assert.equal(receipts[0].event, 'run-copy');
            using ledger = new DatabaseSync(join(receipts[0].directory, 'core/core.sqlite'), { readOnly: true });
            const row = ledger.prepare('SELECT external_delivery_json FROM works WHERE id=?').get(receipts[4].workId);
            assert.deepEqual(JSON.parse(row.external_delivery_json), { state: 'accepted', receiptId: 'synthetic-acceptance' });
            assert.deepEqual(await Promise.all(sources.map(file => readFile(file))), original);
        });
        await t.test('Coffer worker accepts an operator stop and closes its isolated Core', async t => {
            const child = fork(resolve(__dirname, 'fixtures/cofferPrivateReply.cjs'), ['--dry-run', manifest], {
                execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc']
            });
            const kill = setTimeout(() => child.kill(), 8000);
            t.after(() => clearTimeout(kill));
            const receipts = [];
            child.on('message', receipt => {
                receipts.push(receipt);
                if (receipt.event === 'ready') child.send('stop', () => {});
            });
            const [code, signal] = await once(child, 'exit');
            assert.equal(signal, null);
            assert.equal(receipts.some(receipt => receipt.event === 'ready'), true);
            assert.equal(receipts.some(receipt => receipt.event === 'stop-requested'), true);
            assert.equal(receipts.some(receipt => receipt.event === 'failed'), false);
            assert.equal(receipts.at(-1)?.event, 'closed');
            assert.equal(code, receipts.at(-1).ok ? 0 : 1);
        });
        await t.test('JSOBoard provider preflight and two-turn private continuity with the native planner', async () => {
            const script = resolve(__dirname, '../run-coffer-private-reply.cjs');
            const { names } = require('./fixtures/jsoAgentProvider.cjs');
            function launch(args, settings = {}) {
                const result = spawnSync(process.execPath, [script, ...args], {
                    env: { ...process.env, ...settings }, encoding: 'utf8', timeout: 15000
                });
                assert.ifError(result.error);
                return { ...result, receipts: result.stdout.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse) };
            }
            const missing = launch(['--agent-preflight'], { [names.url]: '', [names.model]: '' });
            assert.deepEqual(missing.receipts, [{ event: 'provider-preflight', [names.url]: 'missing',
                [names.model]: 'missing', [names.apiKey]: 'unchecked', network: 'unchecked', ready: false }]);
            assert.equal(missing.status, 1);
            const gated = launch(['--agent-live', manifest], { [names.url]: '', [names.model]: '' });
            assert.equal(gated.status, 1);
            assert.match(gated.stderr, /approved isolated Provider/);
            assert.deepEqual(gated.receipts, []);
            const invalid = launch(['--agent-preflight'], { [names.url]: 'http://example.invalid', [names.model]: 'synthetic' });
            assert.equal(invalid.status, 1);
            assert.equal(invalid.receipts[0][names.url], 'invalid');
            assert.equal(invalid.receipts[0][names.model], 'invalid');
            const valid = launch(['--agent-preflight'], { [names.url]: 'https://isolated.example.invalid',
                [names.model]: 'fixture-model', [names.apiKey]: 'fake-do-not-print' });
            assert.equal(valid.status, 0);
            assert.deepEqual(valid.receipts, [{ event: 'provider-preflight', [names.url]: 'valid',
                [names.model]: 'valid', [names.apiKey]: 'unchecked', network: 'unchecked', ready: true }]);
            assert.doesNotMatch(valid.stdout + valid.stderr, /fake-do-not-print|isolated\.example/);
            const sources = [filename, join(root, 'core/core.sqlite')];
            const original = await Promise.all(sources.map(file => readFile(file)));
            for (const lastDelivery of ['accepted', 'unknown']) {
                const flag = lastDelivery === 'unknown' ? '--agent-dry-run-unknown' : '--agent-dry-run';
                // Dry modes must ignore the operator's Provider and robot settings.
                const result = launch([flag, manifest], { [names.url]: 'invalid', [names.model]: 'synthetic',
                    VCP_JSO_DINGTALK_ENABLED: '1', VCP_JSO_DINGTALK_ROUTE: 'invalid' });
                assert.equal(result.status, 0, result.stdout + result.stderr);
                const [copy, ready, ...receipts] = result.receipts;
                assert.deepEqual(ready, { event: 'ready', mode: 'offline', provider: 'offline-mock', date, tomorrow: '2026-10-13' });
                assert.deepEqual(receipts.slice(0, 4).map(row => [row.event, row.count]),
                    [1, 2, 3, 4].map(count => ['ack-attempted', count]));
                assert.deepEqual(receipts[4], { event: 'verified-turns', turns: 2, plannerReads: 4 });
                const ledger = receipts[5];
                assert.equal(ledger.works, 2);
                assert.deepEqual(ledger.turns.map(turn => [turn.work, turn.committed, turn.delivery]),
                    [['completed', true, 'accepted'], ['completed', true, lastDelivery]]);
                assert.deepEqual([ledger.samePrivateTopic, ledger.continuousHistory, ledger.invocations,
                    ledger.jsoUnchanged, ledger.ackAttempts], [true, true, 0, true, 4]);
                assert.deepEqual(receipts[6], { event: 'closed', ok: true });
                using db = new DatabaseSync(join(copy.directory, 'core/core.sqlite'), { readOnly: true });
                const row = db.prepare('SELECT external_delivery_json FROM works WHERE id=?').get(ledger.turns[1].workId);
                assert.deepEqual(JSON.parse(row.external_delivery_json), lastDelivery === 'unknown' ? { state: 'unknown' } :
                    { state: 'accepted', receiptId: 'synthetic-acceptance' });
            }
            assert.deepEqual(await Promise.all(sources.map(file => readFile(file))), original);
        });
        await t.test('JSOBoard resumes a WAL-backed first turn once and preserves unknown delivery', async () => {
            const script = resolve(__dirname, '../run-coffer-private-reply.cjs');
            function launch(...args) {
                const result = spawnSync(process.execPath, [script, args[0], manifest, ...args.slice(1)], {
                    env: process.env, encoding: 'utf8', timeout: 15000
                });
                assert.ifError(result.error);
                return { ...result, receipts: result.stdout.trim().split(/\r?\n/).map(JSON.parse) };
            }
            const first = launch('--agent-dry-run-first');
            assert.equal(first.status, 0, first.stdout + first.stderr);
            const firstDir = first.receipts[0].directory;
            const ledger = join(firstDir, 'core/core.sqlite');
            const { workId } = first.receipts.find(row => row.event === 'ledger');
            const firstBytes = await readFile(ledger);
            const setDelivery = (db, delivery) => db.prepare('UPDATE works SET external_delivery_json=? WHERE id=?')
                .run(JSON.stringify(delivery), workId);
            const walSource = await mkdtemp(join(dirname(firstDir), 'coffer-reply-'));
            const walLedger = join(walSource, 'core/core.sqlite');
            await mkdir(join(walSource, 'core'));
            await copyFile(join(firstDir, 'synthetic.sqlite'), join(walSource, 'synthetic.sqlite'));
            const scratch = join(walSource, 'fixture-builder.sqlite');
            await writeFile(scratch, firstBytes);
            {
                using db = new DatabaseSync(scratch);
                db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
                setDelivery(db, { state: 'unknown' });
                assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
                await copyFile(scratch, walLedger);
                const rejected = launch('--agent-resume-dry-run', basename(walSource), workId);
                assert.equal(rejected.status, 1, rejected.stdout);
                assert.deepEqual(rejected.receipts.slice(1), [
                    { event: 'failed', stage: 'first-turn-snapshot' }, { event: 'closed', ok: false }
                ]);
                setDelivery(db, { state: 'accepted', receiptId: 'synthetic-acceptance' });
                await copyFile(scratch + '-wal', walLedger + '-wal');
            }
            const sourceFiles = [walLedger, walLedger + '-wal', join(walSource, 'synthetic.sqlite')];
            const original = await Promise.all(sourceFiles.map(file => readFile(file)));
            assert.ok(original[1].length > 0);
            const wrongWork = launch('--agent-resume-dry-run', basename(walSource), '00000000-0000-0000-0000-000000000000');
            assert.equal(wrongWork.status, 1, wrongWork.stdout);
            assert.deepEqual(wrongWork.receipts.slice(1), [
                { event: 'failed', stage: 'first-turn-snapshot' }, { event: 'closed', ok: false }
            ]);
            for (const [directory, delivery] of [[walSource, 'accepted'], [firstDir, 'unknown']]) {
                const flag = delivery === 'unknown' ? '--agent-resume-dry-run-unknown' : '--agent-resume-dry-run';
                const resumed = launch(flag, basename(directory), workId);
                assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
                const find = event => resumed.receipts.find(row => row.event === event);
                assert.deepEqual(find('original-receipt'), { event: 'original-receipt', workId,
                    work: 'completed', replyMessageId: 'reply_' + workId, committed: true, delivery: 'accepted' });
                const second = find('second-receipt');
                assert.notEqual(second.workId, workId);
                assert.deepEqual([second.work, second.committed, second.delivery], ['completed', true, delivery]);
                assert.deepEqual(find('verified-turns'), { event: 'verified-turns', turns: 1, plannerReads: 2 });
                assert.deepEqual(find('ledger'), { event: 'ledger', works: 2, samePrivateTopic: true,
                    continuousHistory: true, invocations: 0, jsoUnchanged: true, ackAttempts: 1 });
                assert.deepEqual(resumed.receipts.at(-1), { event: 'closed', ok: true });
                const duplicate = launch(flag, basename(directory), workId);
                assert.equal(duplicate.status, 1, duplicate.stdout);
                assert.ok(duplicate.receipts.some(row => row.event === 'failed' && row.stage === 'resume-run-claim'));
                assert.ok(!duplicate.receipts.some(row => row.event === 'ready' || row.event === 'ack-attempted'));
            }
            assert.deepEqual(await Promise.all(sourceFiles.map(file => readFile(file))), original);
            assert.deepEqual(await readFile(ledger), firstBytes);
        });
    }
});
