'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createServer } = require('node:http');
const test = require('node:test');
const { CHAT, coreFixture } = require('./fixtures/coreSingleHarness.cjs');
const { register } = require(CHAT + '/modules/nativeSyncDesktopRuntime');
const { HistoryMutationQueue } = require(CHAT + '/modules/services/historyMutationQueue');

function environment(t, values) {
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
    const set = entries => {
        for (const [key, value] of Object.entries(entries)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
    set(values);
    t.after(() => set(previous));
}

function desktop(t, root, readSettings = async () => ({})) {
    const events = [];
    const url = pathToFileURL(path.join(CHAT, 'main.html')).href;
    const frame = { url };
    const contents = { mainFrame: frame, isDestroyed: () => false, getType: () => 'window', getURL: () => url,
        send: (channel, value) => events.push({ channel, value }) };
    const window = { webContents: contents, isDestroyed: () => false };
    const event = { sender: contents, senderFrame: frame };
    const handlers = new Map();
    const ipcMain = {
        handle(name, handler) { assert.equal(handlers.has(name), false); handlers.set(name, handler); },
        removeHandler(name) { handlers.delete(name); }
    };
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    const lifecycle = register({ projectRoot: CHAT, appDataRoot: root, readSettings,
        historyQueue: () => queue, mainWindow: window }, {
        ipcMain, getMainWindow: () => window, isolated: true, waitForHistory: async () => {},
        BrowserWindow: { getAllWindows: () => [] }, invalidateAgentCaches() {},
        agentConfigManager: {}, groupChat: {}, fileManager: {}
    });
    t.after(() => lifecycle.close());
    const handler = handlers.get('native-sync:desktop-status');
    return { lifecycle, event, events, handlers, call: (sender = event) => handler(sender) };
}

function legacyFields(result) {
    if (!result.connection) return result;
    const { state, observation, revision, observedAt, ...connection } = result.connection;
    assert.equal(typeof revision, 'number');
    assert(Number.isFinite(Date.parse(observedAt)));
    return { ...result, connection };
}

test('desktop status uses current native remote scopes, rejects revocation and never defines a topic', async t => {
    const forbidden = () => { throw Error('No model execution is part of session status'); };
    const f = await coreFixture(t, { config: {}, executeTurn: forbidden }, { jevService: null, modelCatalog: forbidden });
    const enrollment = await f.pair('desktop', ['read', 'execute', 'config']);
    environment(t, {
        VCPCHAT_CORE_REMOTE_ORIGIN: f.endpoint,
        VCPCHAT_LOCAL_CORE_WORKSPACE: 'personal',
        VCPCHAT_CORE_DEVICE_TOKEN: enrollment.token,
        VCPCHAT_CORE_PAIR_CODE: undefined,
        VCPCHAT_CORE_EXPECTED_STORAGE_ID: undefined
    });
    const client = desktop(t, path.join(f.root, 'status-client'));
    const expected = (config, error) => ({
        success: !error, mode: 'integrated',
        ...(error ? { error } : { core: { remote: true, authenticated: true, read: true, config } }),
        connection: { configured: true, origin: f.endpoint, workspace: 'personal',
            authenticated: !error, read: !error, config: !error && config, error: error || null }
    });
    assert.deepEqual(legacyFields(await client.call()), expected(true));
    const runtime = client.lifecycle.getRuntime();
    let defines = 0;
    runtime.define = async () => { defines++; throw Error('Status must not define a topic'); };
    const businessCounts = () => Object.fromEntries(['core_owners', 'core_topics', 'messages', 'works']
        .map(table => [table, f.core.store.db.prepare('SELECT count(*) n FROM ' + table).get().n]));
    const before = businessCounts();
    const requests = [];
    const nativeFetch = globalThis.fetch;
    let unavailable = false;
    t.mock.method(globalThis, 'fetch', (url, options) => {
        requests.push({ method: options.method, path: new URL(url).pathname });
        if (unavailable) throw Error('Synthetic transport failure');
        return nativeFetch(url, options);
    });
    const scopes = values => JSON.stringify(['desktop', ...values.map(value => 'shared:personal:' + value)]);
    f.core.store.db.prepare('UPDATE mobile_sessions SET scopes=? WHERE id=?')
        .run(scopes(['read', 'execute']), enrollment.deviceId);
    assert.deepEqual(legacyFields(await client.call()), expected(false));
    f.core.store.db.prepare('UPDATE mobile_sessions SET scopes=? WHERE id=?')
        .run(scopes(['read', 'execute', 'config']), enrollment.deviceId);
    assert.equal((await client.call()).core.config, true);

    const beforeUnauthorized = requests.length;
    assert.deepEqual(await client.call({ ...client.event, senderFrame: { url: client.event.senderFrame.url } }),
        { success: false, error: 'MAIN_WINDOW_REQUIRED' });
    assert.deepEqual(await client.call({ ...client.event, sender: { ...client.event.sender } }),
        { success: false, error: 'MAIN_WINDOW_REQUIRED' });
    assert.equal(requests.length, beforeUnauthorized);

    unavailable = true;
    assert.deepEqual(legacyFields(await client.call()), expected(false, 'NETWORK_UNAVAILABLE'));
    unavailable = false;
    f.core.store.db.prepare('DELETE FROM mobile_sessions WHERE id=?').run(enrollment.deviceId);
    assert.deepEqual(legacyFields(await client.call()), expected(false, 'PAIR_REQUIRED'));
    assert.equal(defines, 0);
    assert.ok(requests.length >= 4);
    assert.ok(requests.every(request => request.method === 'GET' && request.path === '/core/api/session'));
    assert.deepEqual(businessCounts(), before);

    let releaseResponse;
    t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { releaseResponse = resolve; }));
    const inFlight = client.call();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof releaseResponse, 'function');
    const eventsBeforeClose = client.events.length;
    await client.lifecycle.close();
    releaseResponse(new Response(JSON.stringify({ workspace: 'personal', permissions: ['read', 'config'] })));
    const stopped = await inFlight;
    assert.equal(stopped.success, false);
    assert.equal(stopped.error, 'HOST_DRAINING');
    assert.equal(stopped.connection.state, 'pair_required', 'late session result cannot revive stopped runtime');
    assert.equal(client.events.length, eventsBeforeClose);
    assert.equal(client.handlers.has('native-sync:desktop-status'), false);
});

test('local Core status retains its existing result and makes no extra network request', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'core-local-status-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const requests = [];
    const server = createServer((req, res) => {
        requests.push({ method: req.method, path: req.url });
        assert.equal(req.headers.authorization, 'Bearer isolated-status-key');
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            workspace: 'personal', storageId: 'c824b633-29d4-4ad7-af78-045295a7d9f4'
        }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });
    environment(t, {
        VCPCHAT_CORE_REMOTE_ORIGIN: undefined,
        VCPCHAT_LOCAL_CORE_WORKSPACE: 'personal',
        VCPCHAT_CORE_DEVICE_TOKEN: undefined,
        VCPCHAT_CORE_PAIR_CODE: undefined,
        VCPCHAT_CORE_EXPECTED_STORAGE_ID: undefined
    });
    const client = desktop(t, root, async () => ({
        vcpServerUrl: 'http://127.0.0.1:' + server.address().port,
        vcpApiKey: 'isolated-status-key'
    }));
    assert.deepEqual(await client.call(), { success: true, mode: 'integrated' });
    assert.deepEqual(await client.call(), { success: true, mode: 'integrated' });
    assert.deepEqual(requests, [{ method: 'GET', path: '/api/core/personal/identity' }]);
});

test('integrated status reports runtime startup failure without a successful permission fallback', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'core-failed-status-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    environment(t, {
        VCPCHAT_CORE_REMOTE_ORIGIN: undefined,
        VCPCHAT_LOCAL_CORE_WORKSPACE: 'personal',
        VCPCHAT_CORE_DEVICE_TOKEN: undefined,
        VCPCHAT_CORE_PAIR_CODE: undefined,
        VCPCHAT_CORE_EXPECTED_STORAGE_ID: undefined
    });
    const failure = Object.assign(Error('Synthetic startup failure'), { code: 'CORE_DATABASE_IDENTITY_MISMATCH' });
    const client = desktop(t, root, async () => { throw failure; });
    assert.deepEqual(await client.call(), {
        success: false, mode: 'integrated', error: 'CORE_DATABASE_IDENTITY_MISMATCH'
    });
    failure.code = 'raw response: fixture-only-value';
    assert.deepEqual(await client.call(), { success: false, mode: 'integrated', error: 'PROFILE_STATUS_UNAVAILABLE' });
    failure.code = { detail: 'fixture-only-value' };
    assert.deepEqual(await client.call(), { success: false, mode: 'integrated', error: 'PROFILE_STATUS_UNAVAILABLE' });
});
