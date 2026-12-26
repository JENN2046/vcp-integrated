'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const server = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const { CoreAgentAssistant } = require(server + '/core/agentAssistant');
const native = require(server + '/modules/requestExecutionContext');

async function fixture(t, executeTurn, file = ':memory:') {
    const db = new DatabaseSync(file);
    t.after(() => { if (db.isOpen) db.close(); });
    db.exec('CREATE TABLE works(id TEXT PRIMARY KEY); CREATE TABLE work_invocations(id TEXT PRIMARY KEY, work_id, plugin_name, status, record_id);');
    const work = { id: 'work' };
    db.exec("INSERT INTO works VALUES('work')");
    const options = { store: { db }, chat: { executeTurn }, resolveAcceptedTopic: () => ({ workspace: 'fixture' }), publish() {} };
    const aa = new CoreAgentAssistant(options);
    let link;
    async function accept(task = 'fixture') {
        db.prepare("INSERT INTO work_invocations VALUES(?, 'work','AgentAssistant','dispatched',NULL)").run(task);
        const accepted = await aa.accept(work, { pluginName: 'AgentAssistant', nativeRequestId: work.id, agentName: 'Fixture', agentBaseName: 'fixture',
            nativeTaskId: task, invocationId: task, requestId: work.id });
        if (task === 'fixture') link = accepted;
        accepted.observe({state:'running'});
        return accepted.requests;
    }
    const requests = await accept();
    const id = 'fixture-round-1';
    const run = (packet = {}) => requests.execute({ requestId: id, ...packet });
    const state = (key = id) => db.prepare('SELECT state FROM core_aa_attempts WHERE id=?').get(key)?.state;
    const confirm = () => requests.confirmFinal(id, 'Failed');
    return { aa, db, link, options, accept, run, state, id, confirm, requests, work };
}
const finish = sink => sink.onModelFinal({ content: 'synthetic' });
const dispatch = () => native.assertDispatch();
const fail = () => { throw Error('private-fixture'); };

test('pre-dispatch exception releases the attempt', async t => {
    const f = await fixture(t, fail);
    await assert.rejects(f.run());
    assert.equal(f.state(), 'not_dispatched');
    assert.equal(f.confirm(), 0);
});
test('clone failure releases controller and attempt', async t => {
    const f = await fixture(t, fail);
    await assert.rejects(f.run({ invalid() {} }));
    assert.equal(f.aa.attempts.size, 0);
    assert.equal(f.state(), 'not_dispatched');
});
test('confirmed local completion leaves no prepared row', async t => {
    const f = await fixture(t, (_, sink) => finish(sink));
    await f.run();
    assert.equal(f.state(), 'settled');
});
test('failure after dispatch boundary stays unconfirmed', async t => {
    const f = await fixture(t, () => { dispatch(); fail(); });
    await assert.rejects(f.run());
    assert.equal(f.state(), 'dispatched');
    assert.throws(f.confirm, { code: 'NATIVE_TASK_RESULT_REQUIRES_REVIEW' });
});
test('upstream classification survives a subsequent generic error', async t => {
    const f = await fixture(t, (_, sink) => {
        dispatch();
        sink.onUpstreamError({ status: 503, phase: 'initial', bodyText: 'private-fixture' });
        sink.onExecutionError(Error('private-fixture'));
    });
    await assert.rejects(f.run(), { code: 'UPSTREAM_ERROR' });
});
test('budget failure preserves counts only', async t => {
    const f = await fixture(t, (_, sink) => sink.onExecutionError({ name: 'ContextBudgetExceededError',
        budget: { stage: 'outbound', estimated: 80, limit: 50, breakdown: 'private-fixture' } }));
    await assert.rejects(f.run(), e => {
        assert.deepEqual(e.aaBudget, { stage: 'outbound', estimated: 80, limit: 50 });
        return true;
    });
});
test('zero-row model settlement cannot commit', async t => {
    const f = await fixture(t, (_, sink) => {
        dispatch();
        f.db.exec('DELETE FROM core_aa_attempts');
        finish(sink);
    });
    await assert.rejects(f.run(), { code: 'CORE_AA_REQUEST_UNCONFIRMED' });
});

test('request context failure closes before dispatch', async t => {
    const f = await fixture(t, fail);
    f.work.frozen_config_json = '{';
    await assert.rejects(f.run(), e => e.aaDiagnostic.phase === 'request_prepare');
    assert.equal(f.state(), 'not_dispatched');
    assert.throws(() => f.requests.confirmFinal(f.id, 'Succeed'));
});
test('dispatch marker alone is not evidence that fetch ran', async t => {
    const f = await fixture(t, () => { dispatch(); fail(); });
    await assert.rejects(f.run(), e => e.aaDiagnostic.dispatchBoundary && !e.aaDiagnostic.fetchStarted);
});
test('transport started without response stays unknown', async t => {
    const f = await fixture(t, () => { dispatch(); native.noteAssistantTransport('fetch_started'); fail(); });
    await assert.rejects(f.run(), e => e.aaDiagnostic.fetchStarted && !e.aaDiagnostic.responseReceived && e.aaDiagnostic.unconfirmed);
});
test('transport observer failure cannot interrupt dispatch', () => {
    native.runCoreTurn({ assistantTransport: fail }, () => native.noteAssistantTransport('fetch_started'));
});
test('multiple provider attempts settle one round', async t => {
    const f = await fixture(t, (_, sink) => {
        dispatch(); dispatch(); native.noteAssistantTransport('fetch_started');
        native.noteAssistantTransport('provider_response', 200); finish(sink);
    });
    await f.run();
    assert.equal(f.state(), 'settled');
    assert.equal(f.confirm(), 0);
});
test('unconfirmed tool cannot be cleared by local failure', async t => {
    const f = await fixture(t, () => native.trackToolInvocation({ pluginName: 'Synthetic' }, send => send(fail)));
    await assert.rejects(f.run(), e => e.aaDiagnostic.toolDispatched && e.aaDiagnostic.unconfirmed);
    assert.equal(f.db.prepare("SELECT count(*) n FROM core_aa_attempts WHERE state='dispatched'").get().n, 1);
    assert.throws(f.confirm);
});
for (const after of [false, true]) test('cancel ' + (after ? 'after' : 'before') + ' dispatch', async t => {
    const f = await fixture(t, ({ signal }) => {
        if (after) dispatch();
        f.aa.attempts.get('fixture').abort();
        signal.throwIfAborted();
    });
    await assert.rejects(f.run(), { code: 'TURN_CANCELLED' });
    assert.equal(f.state(), after ? 'dispatched' : 'not_dispatched');
    assert.equal(f.aa.attempts.size, 0);
});
test('second round failure preserves the first settlement', async t => {
    const f = await fixture(t, (_, sink) => { dispatch(); finish(sink); });
    await f.run();
    f.aa.chat.executeTurn = fail;
    await assert.rejects(f.run({ requestId: 'fixture-round-2' }));
    assert.equal(f.state(), 'settled');
    assert.equal(f.state('fixture-round-2'), 'not_dispatched');
});
test('concurrent siblings have independent fences', async t => {
    const f = await fixture(t, async ({ body }, sink) => {
        dispatch(); await Promise.resolve();
        if (body.requestId.startsWith('fixture-')) fail();
        finish(sink);
    });
    const other = await f.accept('sibling');
    await Promise.all([assert.rejects(f.run()), other.execute({ requestId: 'sibling-round-1' })]);
    assert.equal(f.state(), 'dispatched');
    assert.equal(other.confirmFinal('sibling-round-1', 'Succeed'), 0);
});
test('legacy prepared and dispatched survive manager reinitialization and block confirmation', async t => {
    const f = await fixture(t, (_, sink) => finish(sink));
    await f.run();
    for (const state of ['prepared', 'dispatched']) {
        f.db.prepare('INSERT INTO core_aa_attempts VALUES(?,?,?)').run(state, 'fixture', state);
        const restarted = new CoreAgentAssistant(f.options);
        assert.equal(restarted.attempts.size, 0);
        assert.equal(f.state(state), state);
        assert.throws(f.confirm);
    }
});
test('failed pre-dispatch transition prevents transport', async t => {
    let sent = false;
    const f = await fixture(t, () => { dispatch(); sent = true; });
    f.db.exec("CREATE TRIGGER blocked BEFORE UPDATE ON core_aa_attempts BEGIN SELECT RAISE(IGNORE); END");
    await assert.rejects(f.run(), { code: 'CORE_AA_REQUEST_UNCONFIRMED' });
    assert.equal(sent, false);
    assert.equal(f.state(), 'prepared');
    assert.throws(f.confirm);
});

// Run the actual delegation loop without loading plugin startup, real tools or HTTP.
const source = require('node:fs').readFileSync(server + '/Plugin/AgentAssistant/AgentAssistant.js', 'utf8');
function functionSource(name) {
    const start = source.indexOf('function ' + name + '(');
    assert.ok(start >= 0);
    return source.slice(start, source.indexOf('\n}', start) + 2);
}
function delegation(requests, overrides = {}) {
    const state = { link: requests && { core: true, requests, identity: {}, observe() {} }, startTime: Date.now(), currentRound: 0 };
    const traces = [];
    const scope = {
        ...require(server + '/modules/agentDelegationBudget'),
        activeDelegations: new Map([['fixture', state]]), activeSessionLocks: new Set(), delegationSessionOwners: new Map(),
        DELEGATION_MAX_CONCURRENT_PER_AGENT: 1, DELEGATION_MAX_ROUNDS: 1, DELEGATION_TIMEOUT: 60000,
        DEBUG_MODE: false, DELEGATION_SYSTEM_PROMPT: 'synthetic', nativeFcFields: {},
        createDelegationSnapshot: () => ({}), replacePlaceholdersInUserPrompt: value => value,
        archiveDelegationReport: async () => 'file/document/AgentTask/synthetic_fixture.md', continuity: { persist: () => ({ state: 'failed' }) },
        rememberCompletedDelegation() {}, truncateText: value => value, sendDelegationCallback() {},
        console: { error: (...args) => traces.push(args) }, ...overrides
    };
    const execute = require('node:vm').runInNewContext(['buildFinalReport','cancelDelegation','assertDelegationNotCancelled','observeDelegation'].map(functionSource).join('\n') + '\nasync ' +
        functionSource('executeDelegation') + '\nexecuteDelegation', scope);
    const cancel = require('node:vm').runInNewContext('cancelDelegation', scope);
    return { state, traces, cancel: () => cancel('fixture'), run: () => execute('fixture', { baseName: 'synthetic' }, 'synthetic') };
}
test('native delegation report excludes private fields and carries budget', async t => {
    const f = await fixture(t, (_, sink) => sink.onExecutionError({ name: 'ContextBudgetExceededError',
        budget: { stage: 'outbound', estimated: 80, limit: 50, breakdown: 'private-fixture' } }));
    const d = delegation(f.requests);
    await d.run();
    assert.equal(d.state.status, 'failed');
    assert.match(d.state.finalReportPreview, /80 token.*50.*context_budget/);
    assert.doesNotMatch(d.state.finalReportPreview, /private-fixture/);
});
test('legacy HTTP budget report remains readable', async () => {
    const d = delegation(null, { VCP_API_TARGET_URL: 'synthetic', VCP_SERVER_ACCESS_KEY: '', process: { env: {} },
        DEFAULT_PLUGIN_COMMUNICATION_TIMEOUT_MS: 1, axios: { post: async () => {
            throw { response: { data: { vcp_context_budget: { estimated: 70, limit: 40, stage: 'outbound' } } } };
        } } });
    await d.run();
    assert.match(d.state.finalReportPreview, /70 token.*40/);
});
for (const stage of ['final_confirm', 'report_archive', 'continuity_persist']) test('isolates ' + stage, async t => {
    const f = await fixture(t, fail);
    let archived = 0, persisted = 0;
    if (stage === 'final_confirm') f.requests.confirmFinal = fail;
    const d = delegation(f.requests, {
        archiveDelegationReport() { archived++; if (stage === 'report_archive') fail(); return 'file/document/AgentTask/synthetic_fixture.md'; },
        continuity: { persist() { persisted++; fail(); } }
    });
    await assert.rejects(d.run(), { aaFinalPhase: stage });
    assert.equal(d.state.status, 'unknown');
    assert.equal(archived, stage === 'final_confirm' ? 0 : 1);
    assert.equal(persisted, stage === 'continuity_persist' ? 1 : 0);
    if (persisted) assert.equal(d.state.archivePath, 'file/document/AgentTask/synthetic_fixture.md');
});
test('archive returning null is classified as report_archive', async t => {
    const f = await fixture(t, fail);
    const d = delegation(f.requests, {
        archiveDelegationReport: async () => null,
        continuity: { persist() { throw Error('must not persist'); } }
    });
    await assert.rejects(d.run(), { aaFinalPhase: 'report_archive' });
    assert.equal(d.state.status, 'unknown');
});
test('notification failure preserves persisted terminal result', async t => {
    const f = await fixture(t, fail);
    let persisted = 0;
    const d = delegation(f.requests, { continuity: { persist() { persisted++; return { state: 'failed' }; } } });
    d.state.link.observe = fail;
    await d.run();
    assert.equal(persisted, 1);
    assert.equal(d.state.status, 'failed');
    assert.match(d.state.finalReportPreview, /request_prepare/);
    assert.doesNotMatch(JSON.stringify(d.traces), /private-fixture/);
});

test('verified archive recovers after database reopen without replay', async t => {
    const fs = require('node:fs');
    const { createDelegationContinuity } = require(server + '/Plugin/AgentAssistant/delegationContinuity');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'aa-reopen-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'fixture.sqlite');
    const task = 'aa-delegation-1-12345678';
    const f = await fixture(t, fail, file);
    const requests = await f.accept(task);
    const requestId = task + '-round-1';
    await assert.rejects(requests.execute({ requestId }));
    const identity = JSON.parse(f.aa.row(task).identity_json);
    const archivePath = 'file/document/AgentTask/fixture_' + task + '.md';
    fs.mkdirSync(path.dirname(path.join(dir, archivePath)), { recursive: true });
    fs.writeFileSync(path.join(dir, archivePath), '# 委托任务归档报告: ' + task + '\n\n## 最终执行结果\n\nsynthetic\n');
    createDelegationContinuity(dir).persist(identity, { nativeStatus: 'Failed', endTime: Date.now(),
        report: 'synthetic', archivePath, controlRevision: requests.confirmFinal(requestId, 'Failed') });
    f.aa.close();
    f.db.close();
    const db = new DatabaseSync(file);
    t.after(() => db.close());
    const reader = createDelegationContinuity(dir);
    t.after(native.registerNativeTaskProvider('AgentAssistant', {
        read: link => reader.read(link) || { state: 'unknown' }, readArchive: link => reader.read(link, { includeResult: true })
    }));
    const reopened = new CoreAgentAssistant({ ...f.options, store: { db } });
    const tasks = await reopened.list(f.work, { verify: true });
    const result = tasks.find(item => item.id === task);
    assert.equal(result.state, 'failed');
    assert.equal(result.archive, 'verified');
    assert.equal(db.prepare('SELECT count(*) n FROM core_aa_attempts').get().n, 1);
});

// Keep the real dispatch order. Replace only the HTTP import with a synthetic transport.
for (const stage of ['before_fetch', 'transport', 'response']) test('fetchWithRetry ' + stage, async t => {
    const chat = require('node:fs').readFileSync(server + '/modules/chatCompletionHandler.js', 'utf8');
    const start = chat.indexOf('async function fetchWithRetry(');
    assert.ok(start >= 0);
    const fn = chat.slice(start, chat.indexOf('\n}', start) + 2).replace("await import('node-fetch')", 'transport');
    let calls = 0;
    const request = require('node:vm').runInNewContext('(' + fn + ')', {
        AbortController, AbortSignal, performance, nativeContext: native, diaryAuthority: native,
        modelTrajectory: { beginAttempt() {}, finish() {}, acceptResponse() {} }, providerFailure: { transport: () => ({}) },
        applyModelFallbackForAttempt: value => value, geminiImageLimitEnabled: () => false, getFetchAgent: undefined,
        transport: { default: async () => { calls++; if (stage === 'transport') fail(); return { status: 503, ok: false }; } }
    });
    const f = await fixture(t, async (_, sink) => {
        const response = await request('synthetic', {}, { retries: 1, connectionTimeout: 0,
            initialRateLimit: stage === 'before_fetch' ? { before: fail } : undefined });
        sink.onUpstreamError({ status: response.status, phase: 'initial' });
    });
    await assert.rejects(f.run(), error => {
        const d = error.aaDiagnostic;
        assert.equal(d.dispatchBoundary, true);
        assert.equal(d.fetchStarted, stage !== 'before_fetch');
        assert.equal(d.responseReceived, stage === 'response');
        if (stage === 'response') assert.equal(d.statusClass, '5xx');
        if (stage === 'transport') assert.equal(error.code, 'CORE_PROVIDER_OUTCOME_UNKNOWN');
        return true;
    });
    assert.equal(calls, stage === 'before_fetch' ? 0 : 1);
    assert.equal(f.state(), 'dispatched');
});

test('overlapping rounds cannot replace the original cancellation target', async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const f = await fixture(t, async ({ body }, sink) => {
        if (body.requestId.endsWith('-1')) await gate;
        finish(sink);
    });
    const first = f.run();
    const original = f.aa.attempts.get('fixture');
    try {
        await assert.rejects(f.run({ requestId: 'fixture-round-2' }), { code: 'CORE_AA_REQUEST_FENCED' });
        assert.equal(f.aa.attempts.get('fixture'), original);
        assert.equal(f.state('fixture-round-2'), undefined);
    } finally { release(); await first; }
});

test('lost prepared insert prevents the entire execution', async t => {
    let ran = false;
    const f = await fixture(t, () => { ran = true; });
    f.db.exec('CREATE TRIGGER refuse BEFORE INSERT ON core_aa_attempts BEGIN SELECT RAISE(IGNORE); END');
    await assert.rejects(f.run(), { code: 'CORE_AA_REQUEST_UNCONFIRMED' });
    assert.equal(ran, false);
    assert.throws(f.confirm);
});

test('lost tool dispatch insert prevents the tool call', async t => {
    let ran = false;
    const f = await fixture(t, () => native.trackToolInvocation({ pluginName: 'Synthetic' }, send => send(() => { ran = true; })));
    f.db.exec("CREATE TRIGGER refuse BEFORE INSERT ON core_aa_attempts WHEN NEW.state='dispatched' BEGIN SELECT RAISE(IGNORE); END");
    await assert.rejects(f.run(), { code: 'CORE_AA_REQUEST_UNCONFIRMED' });
    assert.equal(ran, false);
});

test('a retained execution context cannot send tools after round exit', async t => {
    let late, ran = false;
    const f = await fixture(t, () => {
        late = require('node:async_hooks').AsyncLocalStorage.bind(() => native.trackToolInvocation(
            { pluginName: 'Synthetic' }, send => send(() => { ran = true; })));
        fail();
    });
    await assert.rejects(f.run());
    await assert.rejects(late(), { code: 'CORE_AA_REQUEST_FENCED' });
    assert.equal(ran, false);
    assert.equal(f.state(), 'not_dispatched');
});

test('a missing round ID cannot bypass final confirmation', async t => {
    const f = await fixture(t, fail);
    await assert.rejects(f.run());
    assert.throws(() => f.requests.confirmFinal(undefined, 'Succeed'), { code: 'NATIVE_TASK_RESULT_REQUIRES_REVIEW' });
});

test('history preview selects only named tasks and never clears blockers', async t => {
    const fs = require('node:fs');
    const { preview } = require('../../scripts/aa-history-preview.cjs');
    const { createDelegationContinuity } = require(server + '/Plugin/AgentAssistant/delegationContinuity');
    const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'aa-preview-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'fixture.sqlite');
    const f = await fixture(t, fail, file);
    const ids = ['aa-delegation-1-00000001', 'aa-delegation-2-00000002', 'aa-delegation-3-00000003'];
    const directory = path.join(root, 'file/document/AgentTask');
    fs.mkdirSync(directory, { recursive: true });
    for (const id of ids) {
        await f.accept(id);
        f.db.prepare("UPDATE core_aa_tasks SET state='failed',revision=1 WHERE id=?").run(id);
        f.db.prepare("INSERT INTO core_aa_attempts VALUES(?,?,'prepared')").run(id + '-round-1', id);
        if (id === ids[2]) continue;
        const archivePath = 'file/document/AgentTask/fixture_' + id + '.md';
        fs.writeFileSync(path.join(root, archivePath), '# 委托任务归档报告: ' + id + '\n\n## 最终执行结果\n\nprivate-fixture\n');
        createDelegationContinuity(root).persist(JSON.parse(f.aa.row(id).identity_json), {
            nativeStatus: 'Failed', endTime: Date.now(), report: 'private-fixture', archivePath
        });
    }
    const before = fs.readFileSync(file);
    const selected = ids.slice(0, 2);
    const result = preview(file, directory, selected);
    assert.deepEqual(result, { prepared: 3, dispatched: 0, selected: Array(2).fill('NEEDS_INDEPENDENT_NO_DISPATCH_PROOF') });
    assert.ok(before.equals(fs.readFileSync(file)));
    for (const bad of [[], [ids[0], ids[0]], ['*']]) assert.throws(() => preview(file, directory, bad));
    fs.appendFileSync(path.join(directory, 'fixture_' + ids[0] + '.md'), 'tampered');
    f.db.prepare("INSERT INTO core_aa_attempts VALUES('tool',?,'dispatched')").run(ids[1]);
    assert.deepEqual(preview(file, directory, selected).selected, ['ARCHIVE_UNVERIFIED', 'ATTEMPTS_REQUIRE_REVIEW']);
    f.db.prepare("UPDATE core_aa_tasks SET state='running' WHERE id=?").run(ids[1]);
    f.db.prepare("UPDATE work_invocations SET plugin_name='wrong' WHERE id=?").run(ids[0]);
    assert.deepEqual(preview(file, directory, selected).selected, ['LINK_UNVERIFIED', 'TASK_NOT_FAILED_REV1']);
});

// Both native stop and the panel call the same plugin cancellation entry point.
for (const route of ['panel', 'core']) test(route + ' cancellation fences the next send synchronously', async t => {
    let d, pending;
    const f = await fixture(t, async ({signal}) => {
        if (route === 'core') pending = f.aa.stop(f.work, 'fixture');
        else d.cancel();
        assert.ok(signal.aborted);
        assert.throws(dispatch);
        await assert.rejects(native.trackToolInvocation({ pluginName: 'Synthetic' }, send => send(fail)));
        return { completed: false, errorCode: 'TURN_CANCELLED' };
    });
    d = delegation(f.requests);
    d.state.link = f.link;
    t.after(native.registerNativeTaskProvider('AgentAssistant', {
        read: () => ({ state: 'cancelling' }),
        control() { d.cancel(); return { state: 'cancelling' }; }
    }));
    await d.run();
    await pending;
    assert.equal(d.state.status, 'cancelled');
    assert.equal(f.state(), 'not_dispatched');
    assert.equal(f.db.prepare('SELECT count(*) n FROM core_aa_attempts').get().n, 1);
});
test('cancelling cannot return to running through a stale observation', async t => {
    const f = await fixture(t, fail);
    f.link.observe({ state: 'cancelling' });
    f.link.observe({ state: 'running' });
    await assert.rejects(f.run());
    assert.equal(f.state(), undefined);
    assert.equal(f.aa.row('fixture').state, 'cancelling');
});
test('waiting does not authorize new dispatch', async t => {
    const f = await fixture(t, fail);
    f.link.observe({ state: 'waiting' });
    await assert.rejects(f.run(), {code:'CORE_AA_REQUEST_FENCED'});
    assert.equal(f.state(), undefined);
});
test('cancel after dispatch keeps unconfirmed attempt', async t => {
    let d;
    const f = await fixture(t, () => { dispatch(); d.cancel(); return {errorCode:'TURN_CANCELLED'}; });
    d = delegation(f.requests);
    d.state.link = f.link;
    await assert.rejects(d.run(), {aaFinalPhase:'final_confirm'});
    assert.equal(d.state.status,'unknown');
    assert.equal(f.state(), 'dispatched');
});
test('shutdown is not a user cancellation', async t => {
    const f = await fixture(t, ({signal}) => { f.aa.close(); signal.throwIfAborted(); });
    const d = delegation(f.requests);
    await d.run();
    assert.equal(d.state.status, 'failed');
    assert.match(d.state.finalReportPreview, /CORE_AA_SHUTDOWN/);
});

// Adapted from lioensky/VCPToolBox 9f87b19, agentAssistantDelegation tests.
function rounds(replies, overrides = {}) {
    let calls = 0;
    const child = delegation({ execute: async () => ({ data: { choices: [{message: {content: replies[calls++]}}] } }),
        confirmFinal: () => 0 }, {
        DELEGATION_MAX_ROUNDS: 3, DELEGATION_HEARTBEAT_PROMPT: 'fixture', sleepWithDelegationCancel: async () => {},
        removeVCPThinkingChain: value => value, awardAgentPoints() {},
        parseFlowlockDirectives: require(server + '/Plugin/AgentAssistant/flowlockProtocol').parseFlowlockDirectives,
        ...overrides
    });
    return Object.assign(child, { calls: () => calls });
}
for (const marker of ['Complete','Fail','Stop']) test('marker-only ' + marker + ' keeps the preceding report', async () => {
    const d = rounds(['[[Flowlock::Start]]\nsynthetic finding', '[[Flowlock::' + marker + ']]']);
    await d.run();
    assert.equal(d.calls(), 2);
    assert.match(d.state.finalReportPreview, /synthetic finding/);
    assert.doesNotMatch(d.state.finalReportPreview, /Flowlock::/);
});
test('no prior report never exposes raw markers', async () => {
    const d = rounds(['[[Flowlock::Complete]]']);
    await d.run();
    assert.equal(d.state.status, 'completed');
    assert.doesNotMatch(d.state.finalReportPreview, /Flowlock::/);
});
test('latest report wins over earlier text', async () => {
    const d = rounds(['[[Flowlock::Start]]\nold report','fresh report\n[[Flowlock::Complete]]']);
    await d.run();
    assert.equal(d.state.finalReportPreview, 'fresh report');
});
for (const action of ['timeout','cancel','release']) test('queued delegation ' + action, async () => {
    const locks = new Set(['synthetic::agent_synthetic_delegation_session']);
    let clock = 200;
    const d = rounds(['[[Flowlock::Complete]]'], {
        activeSessionLocks: locks, Date: { now: () => clock }, DELEGATION_TIMEOUT: 1000,
        sleepWithDelegationCancel: async () => {
            if (action === 'cancel') d.cancel();
            if (action === 'release') locks.clear();
            clock += action === 'timeout' ? 1000 : 900;
        }
    });
    d.state.startTime = clock;
    await d.run();
    assert.equal(d.state.status, {timeout:'failed',cancel:'cancelled',release:'completed'}[action]);
    assert.equal(d.calls(), action === 'release' ? 1 : 0);
    assert.equal(locks.size, action === 'release' ? 0 : 1);
    if (action === 'release') assert.equal(d.state.executionStartedAt, 1100);
    if (action === 'timeout') assert.match(d.state.finalReportPreview,/DELEGATION_QUEUE_TIMEOUT/);
});
test('execution has its own deadline', async () => {
    let now = 100;
    const d = rounds(['[[Flowlock::Complete]]'], { Date: { now: () => now }, DELEGATION_TIMEOUT: 1000,
        replacePlaceholdersInUserPrompt: x => { now += 1100; return x; } });
    d.state.startTime = now;
    await d.run();
    assert.equal(d.calls(), 0);
    assert.match(d.state.finalReportPreview,/DELEGATION_EXECUTION_TIMEOUT/);
});
const contextBudget = require(server + '/modules/contextBudget');
const { fitDelegationWindow, delegationBudgetReport } = require(server + '/modules/agentDelegationBudget');
const msg = (role, content) => ({ role, content });

test('delegation keeps the task with its attachment and drops complete old heartbeat pairs in place', () => {
    const system = msg('system', 'rules');
    const task = msg('user', [{ type: 'text', text: 'task' }, { type: 'image_url', image_url: { url: 'https://example.invalid/image' } }]);
    const messages = [system, task];
    for (let i = 0; i < 20; i++) {
        const pair = [msg('assistant', `${i}:` + 'x'.repeat(1200)), msg('user', `heartbeat ${i}`)];
        messages.push(...pair);
        const budget = fitDelegationWindow(messages, 1700);
        assert.equal(budget.over, false);
        assert.equal(budget.estimated, contextBudget.estimateMessagesTokens(messages));
        assert.equal(messages[0], system);
        assert.equal(messages[1], task);
        assert.deepEqual(messages.slice(-2), pair);
        assert.ok(messages.length <= 6);
        if (i >= 1) assert.equal(messages[2].content.startsWith(`${i - 1}:`), true);
    }
});

test('protected content cannot be silently truncated even on the first request', () => {
    const first = [msg('system', 'rules'), msg('user', 'x'.repeat(600))];
    const lastPair = [msg('assistant', 'last'), msg('user', 'heartbeat')];
    assert.equal(fitDelegationWindow(first.slice(), 100).over, true);
    const messages = [...first, msg('assistant', 'old'), msg('user', 'old heartbeat'), ...lastPair];
    const result = fitDelegationWindow(messages, 100);
    assert.equal(result.over, true);
    assert.deepEqual(messages, [...first, ...lastPair]);
    assert.match(delegationBudgetReport({ ...result, stage: 'delegation_window' }), /delegation_window.*上限 100/);
});

test('delegation compresses tool results before dropping older heartbeat pairs and preserves exact omitted char count on stage fallback', () => {
    const system = msg('system', 'rules');
    const task = msg('user', 'task');
    const makeToolBlock = chars => '[[VCP调用结果信息汇总:ReadCode]]\n- 工具名: ReadCode\n- 执行状态: 成功\n'
        + 'y'.repeat(chars) + '\nVCP调用结果结束]]';

    // 1. 多轮委托：前两轮短进展完整保留，第 3 轮大工具块先走宽裕档（6000+2000）即可满足 5000 上限
    const multiRound = [
        system, task,
        msg('assistant', '第 1 轮进展：已完成模块血缘定位'), msg('user', '[系统提示:]继续'),
        msg('assistant', '第 2 轮进展：已锁定候选修改点'), msg('user', '[系统提示:]继续'),
        msg('assistant', makeToolBlock(30000)), msg('user', '[系统提示:]继续')
    ];
    const multiResult = fitDelegationWindow(multiRound, 5000);
    assert.equal(multiResult.over, false);
    assert.ok(multiResult.estimated <= 5000);
    assert.equal(multiResult.estimated, contextBudget.estimateMessagesTokens(multiRound));
    assert.equal(multiRound.length, 8);
    assert.match(multiRound[2].content, /第 1 轮进展/);
    assert.match(multiRound[4].content, /第 2 轮进展/);
    assert.ok(multiRound[6].content.length > 4000);
    assert.match(multiRound[6].content, /较早的工具结果已省略/);

    // 2. 更紧预算（2000 token）从宽裕档降级到紧凑档时，基于原始快照单次切分，省略字数精准不失真
    const tight = [system, task, msg('assistant', makeToolBlock(30000)), msg('user', '[系统提示:]继续')];
    const tightResult = fitDelegationWindow(tight, 2000);
    assert.equal(tightResult.over, false);
    assert.ok(tightResult.estimated <= 2000);
    assert.equal(tight[2].content.startsWith('[[VCP调用结果信息汇总:ReadCode]]'), true);
    assert.equal(tight[2].content.endsWith('VCP调用结果结束]]'), true);
    const omittedMatch = tight[2].content.match(/已省略 (\d+) 个字符/);
    assert.ok(omittedMatch && Number(omittedMatch[1]) > 29000, `expected exact omitted chars > 29000, got ${omittedMatch?.[1]}`);

    // 3. 无可压缩工具块时，普通长正文绝不静默截断，仍如实判超限
    const plain = [system, task, msg('assistant', 'z'.repeat(30000)), msg('user', 'heartbeat')];
    assert.equal(fitDelegationWindow(plain, 3000).over, true);
    assert.equal(plain[2].content.length, 30000);
});

for (const [name, next, expected] of [
    ['fixed chain', ['first','backup'], ['backup','first']],
    ['dynamic reordering', ['third','backup','first'], ['backup','third','first']],
    ['revoked backup', ['third','first'], ['third','first']],
    ['no fallback', ['first'], ['first']]
]) test('AA model preference ' + name, async t => {
    const f = await fixture(t, ({body},sink) => {
        dispatch();
        if (body.requestId === f.id) sink.acceptAssistantResponse({ok:true, vcpAttemptModel:'backup'}, ['first','backup']);
        else assert.deepEqual(sink.orderAssistantModels(next),expected);
        finish(sink);
    });
    assert.equal((await f.run()).data.model, 'backup');
    await f.run({ requestId: 'fixture-round-2' });
});
for (const reason of ['redirected','outside','uncommitted','sibling']) test('AA preference ignores ' + reason, async t => {
    const f = await fixture(t, ({body},sink) => {
        if (body.requestId === f.id) {
            sink.acceptAssistantResponse({ok:true,redirected:reason==='redirected',vcpAttemptModel:'backup'},
                reason==='outside' ? ['first'] : ['first','backup']);
            if (reason === 'uncommitted') fail();
        } else assert.deepEqual(sink.orderAssistantModels(['first','backup']),['first','backup']);
        finish(sink);
    });
    if (reason === 'uncommitted') await assert.rejects(f.run()); else await f.run();
    if (reason === 'sibling') await (await f.accept('peer')).execute({requestId:'peer-round-1'});
    else await f.run({requestId:'fixture-round-2'});
});
test('signed delegation cannot reorder a host chain', async t => {
    const f = await fixture(t, (_,sink) => {
        assert.equal(sink.orderAssistantModels, undefined);
        assert.equal(sink.acceptAssistantResponse, undefined);
        finish(sink);
    });
    await native.runCoreTurn({delegation:{providerCheckpoint:true}}, async () => {
        const signed = await f.accept('signed');
        await signed.execute({requestId:'signed-round-1'});
    });
});
for (const mode of ['503','rate_refused','unspecified_429','reset']) test('one write even after ' + mode, async t => {
    const chat = require('node:fs').readFileSync(server + '/modules/chatCompletionHandler.js','utf8');
    const start = chat.indexOf('async function fetchWithRetry(');
    const fn = chat.slice(start,chat.indexOf('\n}',start)+2).replace("await import('node-fetch')",'transport');
    const fallback = chat.indexOf('function applyModelFallbackForAttempt(');
    let writes = 0;
    const attempts = [];
    const request = require('node:vm').runInNewContext(chat.slice(fallback,chat.indexOf('\n}',fallback)+2)+'\n('+fn+')',{
        AbortController, AbortSignal, performance, setTimeout, clearTimeout, nativeContext:native, diaryAuthority:native,
        modelTrajectory:{beginAttempt(){}, finish(){}, acceptResponse(){}}, providerFailure:require(server+'/modules/providerFailure'),
        geminiImageLimitEnabled:()=>false, getFetchAgent:undefined,
        transport:{default:async (_,opts)=>{
            attempts.push(JSON.parse(opts.body).model);
            if (mode==='reset') fail();
            if (attempts.length>1) return {ok:true,status:200};
            const status=mode==='503'?503:429;
            return {ok:false,status,clone:()=>({body:require('node:stream').Readable.from([
                Buffer.from(JSON.stringify({error:{code:mode==='rate_refused'?'rate_limit_exceeded':'synthetic'}}))])})};
        }}
    });
    const f = await fixture(t,async (_,sink)=>{
        dispatch();
        await native.trackToolInvocation({pluginName:'Synthetic'},send=>send(()=>{writes++;return 'ok'}));
        const chain=['first','backup'];
        const response=await request('synthetic',{body:'{}'},{connectionTimeout:0,delay:1,retries:2,modelFallbackCandidates:chain});
        if (!response.ok) return sink.onUpstreamError({status:response.status});
        sink.acceptAssistantResponse(response,chain);
        finish(sink);
    });
    if (mode==='rate_refused') assert.equal((await f.run()).data.model,'backup');
    else { await assert.rejects(f.run()); assert.throws(f.confirm); }
    assert.equal(writes,1);
    assert.deepEqual(attempts,mode==='rate_refused'?['first','backup']:['first']);
});
