'use strict';
const test = require('node:test');
const { EventEmitter } = require('node:events');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { pathToFileURL } = require('node:url');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('../modules/ipc/applicationSender');
const WebSocket = require('ws');
const { createNativeConnections, connectionConfig } = require('../modules/services/nativeConnections.cjs');
const { createQuitAdmission } = require('../modules/services/quitAdmission.cjs');
const nativeClient = require('../modules/services/trustedConversation/webSocket.cjs');
const root = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function endpoint(t, behavior = 'accept', { autoPong = true, onConnection } = {}) {
    const server = http.createServer();
    const wss = new WebSocket.Server({ noServer: true, autoPong });
    const requests = [], sockets = new Set();
    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('upgrade', (request, socket, head) => {
        requests.push(request.url);
        const response = typeof behavior === 'function' ? behavior(request.url) : behavior;
        if (response === 'stall') return;
        if (response === 'reject') {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
        }
        wss.handleUpgrade(request, socket, head, ws => {
            ws.requestPath = request.url;
            ws.on('error', () => {});
            onConnection?.(ws);
            wss.emit('connection', ws, request);
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => {
        for (const client of wss.clients) client.terminate();
        for (const socket of sockets) socket.destroy();
        await new Promise(resolve => wss.close(resolve));
        await new Promise(resolve => server.close(resolve));
    });
    return { url: 'ws://127.0.0.1:' + server.address().port, requests, clients: wss.clients, disconnect() { for (const client of wss.clients) client.terminate(); } };
}

// Exercise the native connect/reconnect/stop methods, replacing only tools and
// local plugin services with synthetic fixtures. No user profile is read.
function nativeFactory(gate) {
    const source = fs.readFileSync(path.join(root, 'VCPDistributedServer/VCPDistributedServer.js'), 'utf8');
    const methods = source.slice(source.indexOf('    beginDrain() {'), source.indexOf('    registerTools() {'))
        + source.slice(source.indexOf('    async handleMainServerMessage('), source.indexOf('    async handleAdmittedToolExecutionRequest('))
        + source.slice(source.indexOf('    sendMessage(payload,'), source.indexOf('    async stop('))
        + source.slice(source.indexOf('    async stop('), source.lastIndexOf('\n}'));
    const implementations = vm.runInNewContext('(class {' + methods + '}).prototype', {
        WebSocket, quitAdmission: gate,
        pluginManager: { shutdownAllPlugins: async () => {} },
        process: { env: {} }, setTimeout, clearTimeout,
        console: { log() {}, warn() {}, error() {} },
        require(id) {
            if (id === '../modules/services/nativeWebSocketKey.cjs') return require(id);
            if (id === '../modules/services/coreWsClient.cjs') return require(id);
            assert.equal(id, '../modules/services/trustedConversation/webSocket.cjs');
            return nativeClient;
        }
    });
    const instances = [];
    const create = (settings, onConnectionStatus, coreWsAccess) => {
        const instance = {
            connect: implementations.connect, scheduleReconnect: implementations.scheduleReconnect, stop: implementations.stop,
            recoverTransport: implementations.recoverTransport,
            beginDrain: implementations.beginDrain, whenIdle: implementations.whenIdle, coreWsAccess,
            handleMainServerMessage: implementations.handleMainServerMessage,
            handleToolExecutionRequest: implementations.handleToolExecutionRequest,
            sendMessage: implementations.sendMessage,
            publishConnectionStatus: implementations.publishConnectionStatus, onConnectionStatus,
            mainServerUrl: settings.vcpLogUrl, vcpKey: settings.vcpLogKey,
            serverName: 'Synthetic-native-node', nativeConversationWebSocket: false,
            server: { listening: true, close(done) { this.listening = false; done(); } },
            ws: null, stopped: false, stopPromise: null, initializePromise: null,
            reconnectTimeoutId: null, reconnectInterval: 20, maxReconnectInterval: 30,
            registrationCount: 0,
            registerTools() { this.registrationCount++; },
            async reportIPAddress() {}, async pushMusicPlaylistUpdate() {},
            setupStaticPlaceholderUpdates() {}, clearStaticPlaceholderUpdates() {},
            async closeMusicPlaylistWatcher() {},
            crownEvidenceService: { revoke() {} },
            initialize() {
                this.initializePromise ??= Promise.resolve(this.connect());
                return this.initializePromise;
            }
        };
        instances.push(instance);
        return instance;
    };
    return { create, instances };
}

function client(t, initial, options = {}) {
    let settings = initial, notificationSocket = null;
    const gate = createQuitAdmission(), native = nativeFactory(gate);
    const notices = [], messages = [], states = [];
    const owner = createNativeConnections({
        readSettings: async () => settings,
        WebSocket, createDistributedServer: native.create,
        onNotificationSocket: socket => { notificationSocket = socket; },
        onNotificationStatus: status => notices.push(status),
        onStatusChanged: status => states.push(status),
        onNotificationMessage: message => messages.push(message),
        handshakeTimeoutMs: 300, reconnectDelayMs: 25, ...options
    });
    t.after(async () => {
        owner.disposeRecovery();
        owner.disconnectNotifications();
        for (const instance of native.instances) await instance.stop();
    });
    return {
        owner, gate, native, notices, messages, states,
        save: next => { settings = next; },
        notification: () => notificationSocket
    };
}

const settingsFor = (url, extra = {}) => ({
    vcpLogUrl: url, vcpLogKey: 'synthetic-key-a',
    enableVcpNotifications: true, enableDistributedServer: true, ...extra
});

test('native notification default is retained; URLs reject embedded credentials and key paths', () => {
    const config = connectionConfig({ vcpLogUrl: 'https://example.invalid/proxy/', vcpLogKey: 'synthetic' });
    assert.equal(config.notification, true);
    assert.equal(config.distributed, false);
    assert.equal(config.url, 'wss://example.invalid/proxy');
    for (const url of ['file:///tmp/x', 'ws://user:secret@example.invalid', 'wss://example.invalid?key=x',
        'wss://example.invalid/VCP_Key=secret', 'not a url']) {
        assert.equal(connectionConfig({ vcpLogUrl: url }).invalid, true);
    }
});

test('saved origin/key changes replace both real sockets; retired native callbacks cannot reconnect', async t => {
    const a = await endpoint(t), b = await endpoint(t);
    const c = client(t, settingsFor(a.url));
    const first = await c.owner.apply();
    assert.equal(first.success, true);
    assert.equal(first.notification.connected, true);
    assert.equal(first.distributed.connected, true);
    const oldNotification = c.notification(), oldNode = c.native.instances[0];
    const lateNotificationClose = oldNotification.listeners('close')[0];
    const lateNativeClose = oldNode.ws.listeners('close').at(-1);
    const lateNativeOpen = oldNode.ws.listeners('open')[0];
    c.save(settingsFor(b.url, { vcpLogKey: 'synthetic-key-b' }));
    const pending = await c.owner.getStatus();
    assert.equal(pending.needsApply, true);
    assert.equal(pending.notification.connected, false);
    assert.equal(pending.notification.activeConnected, true);
    assert.equal(pending.distributed.state, 'pending_apply');
    const result = await c.owner.apply();
    assert.equal(result.success, true);
    assert.equal(result.applied, true);
    assert.equal(result.wsOrigin, b.url);
    assert.equal(result.notification.connected, true);
    assert.equal(result.distributed.connected, true);
    lateNotificationClose();
    lateNativeClose();
    await lateNativeOpen();
    await delay(70);
    assert.equal(a.requests.length, 2);
    assert.equal(b.requests.length, 2);
    assert.equal(oldNode.registrationCount, 1);
    assert.equal(JSON.stringify(result).includes('synthetic-key'), false);
    assert.ok(b.requests.every(request => request.includes('synthetic-key-b')));
});

test('busy native work keeps its original socket while notification applies independently', async t => {
    const a = await endpoint(t), b = await endpoint(t);
    const c = client(t, settingsFor(a.url));
    assert.equal((await c.owner.apply()).success, true);
    const oldSocket = c.notification(), oldNative = c.native.instances[0].ws;
    let release;
    const work = c.gate.run(() => new Promise(resolve => { release = resolve; }));
    c.save(settingsFor(b.url));
    const refused = await c.owner.apply();
    assert.equal(refused.code, 'NATIVE_CONNECTIONS_BUSY');
    assert.ok(Number.isInteger(refused.revision));
    assert.equal(refused.applied, false);
    assert.equal(refused.restartRequired, false);
    assert.equal(refused.needsApply, true);
    assert.equal(refused.notification.activeWsOrigin, b.url);
    assert.equal(refused.notification.connected, true);
    assert.equal(refused.results.notification.success, true);
    assert.notEqual(c.notification(), oldSocket);
    assert.equal(c.native.instances[0].ws, oldNative);
    assert.equal(oldNative.readyState, WebSocket.OPEN);
    release(); await work;
    assert.equal((await c.owner.apply()).success, true);
    assert.equal(c.native.instances.length, 2);
});

test('disabling both saved switches closes native sockets and cancels notification reconnect', async t => {
    const a = await endpoint(t);
    const c = client(t, settingsFor(a.url));
    assert.equal((await c.owner.apply()).success, true);
    c.save(settingsFor(a.url, { enableVcpNotifications: false, enableDistributedServer: false }));
    const result = await c.owner.apply();
    assert.equal(result.success, true);
    assert.equal(result.notification.state, 'disabled');
    assert.equal(result.distributed.state, 'disabled');
    await delay(70);
    assert.equal(a.requests.length, 2);
    assert.equal(c.notification(), null);
    assert.equal(c.native.instances[0].stopped, true);
});

test('handshake rejection is an applied but disconnected failure, not a successful connection', async t => {
    const a = await endpoint(t, 'reject');
    const c = client(t, settingsFor(a.url, { enableDistributedServer: false }), { reconnectDelayMs: 10000 });
    const result = await c.owner.apply();
    assert.equal(result.success, false);
    assert.equal(result.applied, true);
    assert.equal(result.notification.connected, false);
    assert.equal(result.notification.state, 'error');
    assert.match(result.code, /^NATIVE_CONNECTION_(FAILED|CLOSED)$/);
    assert.equal(JSON.stringify(result).includes('synthetic-key'), false);
});

test('uncompleted handshakes time out; native stop during CONNECTING handles its close error', async t => {
    const a = await endpoint(t, 'stall');
    const c = client(t, settingsFor(a.url), { handshakeTimeoutMs: 40, reconnectDelayMs: 10000 });
    const result = await c.owner.apply();
    assert.equal(result.success, false);
    assert.equal(result.code, 'NATIVE_CONNECTION_TIMEOUT');
    assert.equal(result.notification.connected, false);
    assert.equal(result.distributed.connected, false);
    await c.native.instances[0].stop();
    c.owner.disconnectNotifications();
    await delay(10);
    assert.equal(c.native.instances[0].ws, null);
});

test('invalid saved URL does not disconnect the current working sockets', async t => {
    const a = await endpoint(t);
    const c = client(t, settingsFor(a.url));
    assert.equal((await c.owner.apply()).success, true);
    const socket = c.notification();
    c.save(settingsFor('ws://example.invalid/VCP_Key=synthetic-sensitive'));
    const result = await c.owner.apply();
    assert.equal(result.code, 'NATIVE_WS_URL_INVALID');
    assert.ok(Number.isInteger(result.revision));
    assert.equal(result.applied, false);
    assert.equal(c.notification(), socket);
    assert.equal(socket.readyState, WebSocket.OPEN);
    assert.equal(result.notification.connected, false);
    assert.equal(result.notification.activeConnected, true);
    assert.equal(JSON.stringify(result).includes('synthetic-sensitive'), false);
});

test('connection IPC follows the main window created after handler initialization and rejects stale/foreign frames', async () => {
    const source = fs.readFileSync(path.join(root, 'modules/ipc/settingsHandlers.js'), 'utf8');
    const part = source.slice(source.indexOf('    const nativeConnections = paths.nativeConnections;'),
        source.indexOf('    settingsManager?.startExternalWatcher?.();'));
    const handlers = new Map();
    let initializedPaths;
    const calls = [];
    const plugin = { sender: { once() {} } };
    let recoveries = 0;
    const nativeConnections = {
        recover() { recoveries++; },
        getStatus: async () => ({ success: true, authMode: 'core', distributed: {} }),
        apply: async (channels) => { calls.push(channels && [...channels]); return { success: true }; }
    };
    // Execute the real main.js wiring while its BrowserWindow does not exist.
    const initialization = fs.readFileSync(path.join(root, 'main.js'), 'utf8').split(/\r?\n/)
        .find(line => line.includes('settingsHandlers.initialize({'));
    let saved = { nativeWsAuthMode: 'core', enableVcpNotifications: true, enableDistributedServer: true };
    const mainContext = {
        SETTINGS_FILE: '/isolated/settings.json', USER_AVATAR_FILE: '/isolated/avatar.png',
        AGENT_DIR: '/isolated/agents', PROJECT_ROOT: root, agentConfigManager: {},
        appSettingsManager: { updateSettings: async update => { saved = update(saved); return { success: true }; } },
        mainWindow: undefined, nativeConnections, desktopHandlers: { isPluginManagerSenderAllowed: event => event === plugin },
        settingsHandlers: { initialize: paths => { initializedPaths = paths; } }
    };
    vm.createContext(mainContext);
    vm.runInContext(initialization, mainContext);
    assert.equal(initializedPaths.mainWindow, undefined);
    vm.runInNewContext(part, {
        paths: initializedPaths, mainWindow: initializedPaths.mainWindow, settingsManager: initializedPaths.settingsManager,
        createApplicationSenderGuard, resolveWindowWebContents, publishPluginManagerNativeStatus: null,
        ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }
    });
    const url = pathToFileURL(path.join(root, 'main.html')).href;
    const makeWindow = () => {
        const frame = { url, detached: false };
        const sender = { mainFrame: frame, isDestroyed: () => false, getType: () => 'window', getURL: () => url };
        return { isDestroyed: () => false, webContents: sender, event: { sender, senderFrame: frame } };
    };
    const first = makeWindow(), second = makeWindow();
    const status = handlers.get('native-connections:get-status');
    const apply = handlers.get('native-connections:apply');
    assert.equal((await status(first.event)).success, false);
    mainContext.mainWindow = first;
    assert.equal((await status(first.event)).success, true);
    assert.equal((await apply(first.event)).success, true);
    await apply(first.event, 'network-restored');
    assert.equal((await apply(plugin, 'network-restored')).success, false);
    assert.equal(recoveries, 1);
    assert.equal((await apply(first.event, { vcpLogKey: 'ignored' })).success, false);
    assert.deepEqual(calls, [undefined]);
    assert.equal((await apply({ ...first.event, senderFrame: { ...first.event.senderFrame } })).success, false);
    first.event.senderFrame.url = 'https://example.invalid/main.html';
    assert.equal((await status(first.event)).success, false);
    first.event.senderFrame.url = url;
    mainContext.mainWindow = second;
    assert.equal((await apply(first.event)).success, false);
    assert.equal((await status(second.event)).success, true);
    second.isDestroyed = () => true;
    assert.equal((await apply(second.event)).success, false);
    mainContext.mainWindow = null;
    assert.equal((await status(first.event)).success, false);
    assert.deepEqual(calls, [undefined]);

    const toggle = handlers.get('native-connections:set-distributed');
    assert.equal((await status(plugin)).success, true);
    assert.equal((await toggle(first.event, false)).saved, false);
    assert.equal((await apply(plugin, ['distributed'])).success, false);
    assert.equal((await toggle(plugin, 'false')).saved, false);
    assert.equal((await toggle(plugin, false)).saved, true);
    assert.equal(saved.enableDistributedServer, false);
    assert.equal(saved.enableVcpNotifications, true);
    assert.deepEqual(calls, [undefined, ['distributed']]);
});

test('enabled native local services still initialize without a remote WS key; status stays unconfigured', async t => {
    const c = client(t, settingsFor('', { vcpLogKey: '', enableVcpNotifications: false }));
    const result = await c.owner.apply();
    assert.equal(result.success, false);
    assert.equal(result.code, 'NATIVE_CONNECTION_NOT_CONFIGURED');
    assert.equal(result.distributed.state, 'unconfigured');
    assert.equal(result.distributed.connected, false);
    assert.equal(c.native.instances.length, 1);
    assert.equal(c.native.instances[0].stopped, false);
});

async function until(predicate) {
    const end = Date.now() + 2000;
    while (!predicate()) {
        if (Date.now() > end) throw Error('native status transition not observed');
        await delay(5);
    }
}

test('native connection snapshots push actual disconnect/reconnect edges without polling settings', async t => {
    const a = await endpoint(t);
    let reads = 0;
    const settings = settingsFor(a.url);
    const c = client(t, settings, { readSettings: async () => { reads++; return settings; } });
    assert.equal((await c.owner.apply()).success, true);
    assert.ok(c.states.some(s => s.notification.state === 'connecting'));
    assert.ok(c.states.some(s => s.distributed.state === 'connecting'));
    assert.ok(c.states.at(-1).notification.connected && c.states.at(-1).distributed.connected);
    const readsBefore = reads, index = c.states.length;
    c.native.instances[0].reconnectInterval = 20;
    a.disconnect();
    await until(() => c.states.slice(index).some(s => !s.notification.connected && !s.distributed.connected));
    await until(() => c.states.slice(index).some(s => s.notification.connected && s.distributed.connected));
    assert.equal(reads, readsBefore, 'socket lifecycle does not add settings polls');
    assert.ok(c.states.slice(index).some(s => s.distributed.state === 'reconnecting'));
    assert.equal(c.states.at(-1).notification.requested, true);
    assert.equal(c.states.at(-1).distributed.requested, true);
    assert.ok(c.states.every((s, i) => i === 0 || s.revision > c.states[i - 1].revision));
    assert.doesNotMatch(JSON.stringify(c.states), /synthetic-key|VCP_Key=/);
    const count = c.states.length, latest = await c.owner.getStatus();
    await c.owner.refreshStatus();
    assert.equal(c.states.length, count, 'same state is not rebroadcast');
    latest.notification.state = 'tampered';
    assert.notEqual((await c.owner.getStatus()).notification.state, 'tampered');
});

test('optional unconfigured default is neutral; explicit request remains actionable', async t => {
    const c = client(t, {});
    const fresh = await c.owner.getStatus();
    assert.equal(fresh.notification.enabled, true);
    assert.equal(fresh.notification.requested, false);
    assert.equal(fresh.notification.state, 'unconfigured');
    c.save({ enableVcpNotifications: true });
    const requested = await c.owner.refreshStatus();
    assert.equal(requested.notification.requested, true);
    assert.equal(requested.notification.state, 'unconfigured');
    assert.ok(requested.revision > fresh.revision);
    c.save({ vcpLogKey: 'synthetic-key-only' });
    const missingAddress = await c.owner.refreshStatus();
    assert.equal(missingAddress.notification.requested, true);
    assert.equal(missingAddress.notification.state, 'unconfigured');
});

test('saving disabled switches with invalid address can stop existing connections', async t => {
    const a = await endpoint(t), c = client(t, settingsFor(a.url));
    assert.equal((await c.owner.apply()).success, true);
    c.save(settingsFor('not a URL', { enableVcpNotifications: false, enableDistributedServer: false }));
    const pending = await c.owner.refreshStatus();
    assert.equal(pending.needsApply, true);
    assert.equal(pending.notification.activeConnected, true);
    const applied = await c.owner.apply();
    assert.equal(applied.success, true);
    assert.equal(applied.applied, true);
    assert.equal(applied.notification.state, 'disabled');
    assert.equal(applied.distributed.state, 'disabled');
    assert.equal(c.native.instances[0].stopped, true);
    assert.equal(c.notification(), null);
});

test('retired distributed status callbacks cannot overwrite the replacement connection', async t => {
    const a = await endpoint(t), b = await endpoint(t), c = client(t, settingsFor(a.url));
    await c.owner.apply();
    const old = c.native.instances[0];
    c.save(settingsFor(b.url));
    await c.owner.apply();
    const revision = c.states.at(-1).revision;
    old.onConnectionStatus({ state: 'error' });
    old.onConnectionStatus({ state: 'open' });
    assert.equal(c.states.at(-1).revision, revision);
    assert.equal(c.states.at(-1).distributed.connected, true);
    assert.equal(c.states.at(-1).distributed.activeWsOrigin, b.url);
});

test('late initial settings reads cannot replace a newer snapshot', async t => {
    let completeFirst, count = 0;
    const c = client(t, {}, { readSettings: () => ++count === 1
        ? new Promise(resolve => { completeFirst = resolve; })
        : Promise.resolve({ enableVcpNotifications: false, enableDistributedServer: false }) });
    const first = c.owner.getStatus();
    const latest = await c.owner.refreshStatus();
    completeFirst({ enableVcpNotifications: true });
    assert.equal((await first).revision, latest.revision);
    assert.equal(c.states.at(-1).notification.requested, false);
});

test('notification and native distributed clients preserve mixed special key text in the request path', async t => {
    const a = await endpoint(t);
    const key = 'synthetic?# %2F+/=中文';
    const c = client(t, settingsFor(a.url, { vcpLogKey: key }));
    assert.equal((await c.owner.apply()).success, true);
    assert.equal(a.requests.length, 2);
    for (const target of a.requests) {
        const parsed = new URL(a.url + target);
        const wireKey = parsed.pathname.slice(parsed.pathname.indexOf('VCP_Key=') + 'VCP_Key='.length);
        assert.equal(decodeURIComponent(wireKey), key);
        assert.equal(parsed.hash, '');
    }
    assert.doesNotMatch(JSON.stringify(c.states), /synthetic|%3F|VCP_Key=/);
});

async function until(predicate) {
    for (let attempt = 0; attempt < 100; attempt++) {
        if (await predicate()) return;
        await delay(10);
    }
    assert.fail('Native connection did not reach the expected state');
}

test('busy disable rejects new WS tools, lets an admitted tool reply, and stops without reconnecting', async t => {
    const service = await endpoint(t);
    const c = client(t, settingsFor(service.url));
    await c.owner.apply();
    const node = c.native.instances[0];
    const remote = [...service.clients].find(socket => socket.requestPath.startsWith('/vcp-distributed-server'));
    const replies = new Map();
    remote.on('message', bytes => {
        const frame = JSON.parse(bytes);
        replies.set(frame.data.requestId, frame.data);
    });
    const hold = Promise.withResolvers();
    let admitted = 0;
    node.handleAdmittedToolExecutionRequest = async ({ requestId }) => {
        admitted++;
        await hold.promise;
        node.sendMessage({ type: 'tool_result', data: { requestId, status: 'success' } });
    };
    const request = requestId => remote.send(JSON.stringify({
        type: 'execute_tool', data: { requestId, toolName: 'SyntheticRead', toolArgs: {} }
    }));
    request('admitted');
    await until(() => admitted === 1);
    try {
        c.save(settingsFor(service.url, { enableDistributedServer: false }));
        const draining = await c.owner.apply(['distributed']);
        assert.equal(draining.distributed.requested, false);
        assert.equal(draining.distributed.state, 'draining');
        assert.equal(draining.distributed.running, true);
        assert.equal(draining.distributed.activeConnected, true);
        assert.equal(draining.notification.connected, true);
        request('late');
        await until(() => replies.has('late'));
        assert.equal(replies.get('late').error, 'APPLICATION_SHUTTING_DOWN');
        assert.equal(admitted, 1);
    } finally { hold.resolve(); }
    await until(async () => (await c.owner.getStatus()).distributed.state === 'disabled');
    assert.equal(replies.get('admitted').status, 'success');
    assert.equal(c.states.at(-1).distributed.running, false);
    await delay(70);
    assert.equal(service.requests.length, 2);
    c.save(settingsFor(service.url));
    assert.equal((await c.owner.apply(['distributed'])).distributed.connected, true);
    assert.equal(service.requests.length, 3);
});

test('Core notification detects a silent socket and reconnects with the original device authority', async t => {
    let silence = false, pings = 0;
    const service = await endpoint(t, 'accept', {
        autoPong: false,
        onConnection(ws) {
            ws.on('ping', data => {
                pings++;
                ws.pong(silence ? Buffer.from('unrelated') : data);
            });
        }
    });
    const openings = [];
    const core = {
        origin: 'https://core.example.invalid', authenticated: true, deviceId: 'synthetic-device', version: 1,
        notifications: true,
        openSocket(channel) {
            openings.push([this.deviceId, channel]);
            return new WebSocket(service.url + '/' + channel);
        },
    };
    const c = client(t, settingsFor(service.url, {
        nativeWsAuthMode: 'core', enableDistributedServer: false,
    }), { getCoreAccess: async () => core, notificationHeartbeatMs: 25 });
    assert.equal((await c.owner.apply(['notification'])).notification.connected, true);
    const original = c.notification();
    await until(() => pings >= 2);
    assert.equal(c.notification(), original);
    silence = true;
    await until(() => c.notices.some(event => event.error === 'NATIVE_CONNECTION_TIMEOUT'));
    silence = false;
    await until(() => c.notification() !== original && c.notification()?.readyState === WebSocket.OPEN);
    assert.deepEqual(openings, [['synthetic-device', 'vcplog'], ['synthetic-device', 'vcplog']]);
    assert.deepEqual(service.requests, ['/vcplog', '/vcplog']);
    assert.equal(original.listenerCount('pong'), 0);
    const replacement = c.notification();
    c.owner.disconnectNotifications();
    assert.equal(replacement.listenerCount('pong'), 0);
    assert.equal(c.notification(), null);
});

test('Core scope failures are independent, and device revocation cannot prevent local disable', async t => {
    const service = await endpoint(t);
    const opened = [];
    let core = {
        origin: 'https://core.example.invalid', authenticated: true, deviceId: 'synthetic-device', version: 1,
        notifications: false, distributed: true,
        openSocket(kind) {
            opened.push(kind);
            return new WebSocket(service.url + '/' + kind);
        },
    };
    const c = client(t, settingsFor(service.url, { nativeWsAuthMode: 'core' }), { getCoreAccess: async () => core });
    const enabled = await c.owner.apply();
    assert.deepEqual(enabled.results.notification, { success: false, applied: true, code: 'CORE_WS_FORBIDDEN' });
    assert.equal(enabled.results.distributed.success, true);
    assert.deepEqual(opened, ['distributed']);

    core = { ...core, notifications: true, distributed: false };
    const reversed = await c.owner.apply();
    assert.equal(reversed.results.notification.success, true);
    assert.equal(reversed.results.distributed.code, 'CORE_WS_FORBIDDEN');
    assert.equal(reversed.distributed.requested, true);
    assert.equal(reversed.distributed.connected, false);
    assert.deepEqual(opened, ['distributed', 'vcplog']);

    core = { ...core, distributed: true };
    assert.equal((await c.owner.apply(['distributed'])).distributed.connected, true);
    core = { ...core, authenticated: false, error: 'PAIR_REQUIRED' };
    c.save(settingsFor(service.url, { nativeWsAuthMode: 'core', enableDistributedServer: false }));
    const disabled = await c.owner.apply();
    assert.equal(disabled.notification.requested, true);
    assert.equal(disabled.results.notification.code, 'PAIR_REQUIRED');
    assert.equal(disabled.results.distributed.success, true);
    assert.equal(disabled.distributed.state, 'disabled');
    assert.deepEqual(opened, ['distributed', 'vcplog', 'distributed']);
});

test('local disable closes the native socket while Core access is still unavailable', async t => {
    const service = await endpoint(t);
    const core = {
        origin: 'https://core.example.invalid', authenticated: true, deviceId: 'synthetic-device', version: 1,
        notifications: false, distributed: true,
        openSocket: kind => new WebSocket(service.url + '/' + kind),
    };
    const access = Promise.withResolvers();
    let unavailable = false;
    const c = client(t, settingsFor(service.url, { nativeWsAuthMode: 'core' }),
        { getCoreAccess: () => unavailable ? access.promise : core });
    assert.equal((await c.owner.apply(['distributed'])).distributed.connected, true);
    const socket = c.native.instances[0].ws;
    unavailable = true;
    c.save(settingsFor(service.url, { nativeWsAuthMode: 'core', enableDistributedServer: false }));
    let result;
    const stop = c.owner.apply(['distributed']).then(value => { result = value; });
    try {
        await until(() => result && socket.readyState === WebSocket.CLOSED);
        assert.equal(result.distributed.state, 'disabled');
        assert.equal(result.results.distributed.success, true);
    } finally {
        access.resolve({ ...core, authenticated: false, error: 'NETWORK_UNAVAILABLE' });
        await stop;
    }
});

test('a pending notification handshake does not hold the distributed apply queue', async t => {
    const live = await endpoint(t), stalled = await endpoint(t, 'stall');
    const c = client(t, settingsFor(live.url), { handshakeTimeoutMs: 1000 });
    await c.owner.apply();
    c.save(settingsFor(stalled.url));
    let finished = false;
    const notification = c.owner.apply(['notification']).finally(() => { finished = true; });
    try {
        await until(() => stalled.requests.length === 1);
        c.save(settingsFor(stalled.url, { enableDistributedServer: false }));
        const disabled = await c.owner.apply(['distributed']);
        assert.equal(disabled.distributed.state, 'disabled');
        assert.equal(disabled.results.distributed.success, true);
        assert.equal(finished, false);
    } finally {
        c.owner.disconnectNotifications();
        await notification;
    }
});


test('failed Core discovery never falls back to unselected legacy credentials', async t => {
    const service = await endpoint(t);
    const c = client(t, settingsFor(service.url), {
        getCoreAccess: async () => { throw Error('synthetic unavailable Core metadata'); },
    });
    assert.equal((await c.owner.apply()).code, 'NETWORK_UNAVAILABLE');
    assert.equal(c.native.instances.length, 0);
    assert.deepEqual(service.requests, []);
});

test('an OFF saved while an older ON waits for Core access prevents creation and registration', async t => {
    const service = await endpoint(t);
    const access = Promise.withResolvers();
    const requested = Promise.withResolvers();
    const initial = settingsFor(service.url, { nativeWsAuthMode: 'core', enableVcpNotifications: false });
    const c = client(t, initial, { getCoreAccess: () => {
        requested.resolve();
        return access.promise;
    } });
    const oldOn = c.owner.apply(['distributed']);
    await requested.promise;
    c.save({ ...initial, enableDistributedServer: false });
    const off = c.owner.apply(['distributed']);
    // Allow the OFF invocation to observe saved settings before Core resumes.
    await new Promise(resolve => setImmediate(resolve));
    access.resolve({
        origin: 'https://core.example.invalid', version: 1, distributed: true,
        openSocket: kind => new WebSocket(service.url + '/' + kind),
    });
    await oldOn;
    assert.equal((await off).distributed.state, 'disabled');
    assert.equal(c.native.instances.length, 0);
    assert.deepEqual(service.requests, []);
});

test('distributed OFF completes while the notification half of a combined apply is still pending', async t => {
    const service = await endpoint(t, url => url.startsWith('/VCPlog/') ? 'stall' : 'accept');
    const initial = settingsFor(service.url);
    const c = client(t, initial, { handshakeTimeoutMs: 3000 });
    let combinedDone = false;
    const combined = c.owner.apply().finally(() => { combinedDone = true; });
    let disabled;
    try {
        await until(() => service.requests.some(url => url.startsWith('/VCPlog/'))
            && c.native.instances[0]?.registrationCount === 1);
        const socket = c.native.instances[0].ws;
        c.save({ ...initial, enableDistributedServer: false });
        const off = c.owner.apply(['distributed']).then(result => { disabled = result; });
        try {
            await until(() => disabled && socket.readyState === WebSocket.CLOSED);
            assert.equal(disabled.results.distributed.success, true);
            assert.equal(disabled.distributed.state, 'disabled');
            assert.equal(combinedDone, false);
        } finally {
            c.owner.disconnectNotifications();
            await off;
        }
    } finally {
        c.owner.disconnectNotifications();
        await combined;
    }
});

test('rapid ON/OFF/OFF/ON finishes both closes before a single new registration', async t => {
    const service = await endpoint(t);
    const access = Promise.withResolvers();
    const requested = Promise.withResolvers();
    const initial = settingsFor(service.url, { nativeWsAuthMode: 'core', enableVcpNotifications: false });
    const core = { origin: 'https://core.example.invalid', version: 1, distributed: true,
        openSocket: kind => new WebSocket(service.url + '/' + kind) };
    let lookups = 0;
    const c = client(t, initial, { getCoreAccess: () => {
        if (++lookups !== 1) return core;
        requested.resolve();
        return access.promise;
    } });
    const first = c.owner.apply(['distributed']);
    await requested.promise;
    const disabled = { ...initial, enableDistributedServer: false };
    c.save(disabled);
    c.owner.noteSettingsSaved(disabled);
    const off = c.owner.apply(['distributed']);
    const repeatedOff = c.owner.apply(['distributed']);
    c.save(initial);
    const last = c.owner.apply(['distributed']);
    try {
        let outcome;
        const completion = Promise.all([first, off, repeatedOff, last]).then(value => { outcome = value; });
        await until(() => outcome);
        await completion;
        const [stale, closed, again, enabled] = outcome;
        assert.equal(stale.results.distributed.code, 'NATIVE_CONNECTION_APPLY_SUPERSEDED');
        assert.equal(closed.results.distributed.success, true);
        assert.equal(again.results.distributed.success, true);
        assert.equal(enabled.distributed.connected, true);
    } finally { access.resolve(core); }
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(c.native.instances.length, 1);
    assert.equal(c.native.instances[0].registrationCount, 1);
    assert.deepEqual(service.requests, ['/distributed']);
});

test('OFF cleans up locally while an obsolete Core ticket request is still pending', async t => {
    const service = await endpoint(t);
    const requested = Promise.withResolvers();
    const ticket = Promise.withResolvers();
    const ticketFinished = Promise.withResolvers();
    const { openCoreWs } = require('../modules/services/coreWsClient.cjs');
    const initial = settingsFor(service.url, { nativeWsAuthMode: 'core', enableVcpNotifications: false });
    const c = client(t, initial, { getCoreAccess: () => ({
        origin: 'https://core.example.invalid', version: 1, distributed: true,
        async openSocket(kind, { isCurrent }) {
            try {
                return await openCoreWs({
                    origin: this.origin, channel: kind, isCurrent,
                    WebSocket: class extends WebSocket {
                        constructor() { super(service.url + '/' + kind); }
                    },
                    async request() {
                        requested.resolve(isCurrent);
                        await ticket.promise;
                        return { wsPath: '/core/ws/distributed', ticket: 'a'.repeat(43), expiresInSec: 10 };
                    },
                });
            } finally { ticketFinished.resolve(); }
        },
    }) });
    const on = c.owner.apply(['distributed']);
    const current = await requested.promise;
    const node = c.native.instances[0];
    assert.equal(current(), true);
    const disabled = { ...initial, enableDistributedServer: false };
    c.save(disabled);
    c.owner.noteSettingsSaved(disabled);
    assert.equal(current(), false);
    let result;
    const off = c.owner.apply(['distributed']).then(value => { result = value; });
    try {
        await until(() => result);
        assert.equal(result.results.distributed.success, true);
        assert.equal(result.distributed.state, 'disabled');
        assert.equal(node.server.listening, false);
        assert.equal(node.coreConnectPending, null);
        assert.equal((await on).results.distributed.code, 'NATIVE_CONNECTION_APPLY_SUPERSEDED');
    } finally {
        ticket.resolve();
        await Promise.all([on, off, ticketFinished.promise]);
    }
    assert.equal(node.ws, null);
    assert.equal(node.registrationCount, 0);
    assert.equal(node.reconnectTimeoutId, null);
    assert.deepEqual(service.requests, []);
});

test('a combined apply still waits for pairing before opening either channel', async t => {
    const service = await endpoint(t);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let paired = false;
    const c = client(t, settingsFor(service.url, { nativeWsAuthMode: 'core' }), {
        getCoreAccess: () => {
            assert.equal(paired, true);
            return { origin: 'https://core.example.invalid', version: 1, distributed: true, notifications: true,
                openSocket: kind => new WebSocket(service.url + '/' + kind) };
        },
    });
    const pairing = c.owner.withCorePairing(async () => {
        entered.resolve();
        await release.promise;
        paired = true;
    });
    await entered.promise;
    const apply = c.owner.apply();
    try {
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(service.requests, []);
        assert.deepEqual(c.native.instances, []);
    } finally { release.resolve(); }
    await pairing;
    assert.equal((await apply).success, true);
    assert.deepEqual(service.requests.sort(), ['/distributed', '/vcplog']);
});

async function wakingClient(t) {
    const powerMonitor = new EventEmitter();
    const silent = new Set(), pings = [];
    const server = await endpoint(t, 'accept', {
        autoPong: false,
        onConnection(ws) {
            ws.on('ping', data => {
                pings.push(ws.requestPath);
                ws.pong(silent.has(ws.requestPath) ? Buffer.from('unrelated') : data);
            });
        }
    });
    const core = {
        origin: 'https://core.example.invalid', authenticated: true, deviceId: 'synthetic-device', version: 1,
        notifications: true, distributed: true, refreshes: 0, resumes: 0,
        refresh() { this.refreshes++; },
        resumeObservation() { this.resumes++; },
        openSocket(channel) {
            const socket = new WebSocket(server.url + '/' + channel);
            socket.coreWs = true;
            return socket;
        }
    };
    const c = client(t, settingsFor(server.url, { nativeWsAuthMode: 'core' }), {
        getCoreAccess: async () => core, powerMonitor, wakeProbeMs: 70,
    });
    assert.equal((await c.owner.apply()).success, true);
    const node = c.native.instances[0];
    node.reconnectInterval = 25;
    core.refreshes = 0;
    return { ...c, powerMonitor, core, node, server, pings, silent };
}

test('wake, unlock and online coalesce; only a silent transport is retired', async t => {
    const c = await wakingClient(t);
    const { powerMonitor, core, node, server, pings, silent } = c;
    const notification = c.notification(), first = node.ws;
    silent.add('/distributed');
    powerMonitor.emit('resume');
    powerMonitor.emit('unlock-screen');
    c.owner.recover();
    await until(() => node.registrationCount === 2);
    assert.equal(core.refreshes, 1);
    assert.equal(core.resumes, 1);
    assert.deepEqual(pings.sort(), ['/distributed', '/vcplog']);
    assert.equal(c.notification(), notification);
    assert.notEqual(node.ws, first);
    assert.equal(c.native.instances.length, 1);
    assert.equal(first.listenerCount('pong'), 0);
    assert.equal(notification.listenerCount('pong'), 1, 'only the native heartbeat remains');
    const current = node.ws;
    silent.delete('/distributed');
    silent.add('/vcplog');
    c.owner.recover();
    await until(() => c.notification() && c.notification() !== notification && c.notification().readyState === 1);
    assert.equal(core.refreshes, 2);
    assert.equal(current, node.ws);
    assert.equal(server.requests.filter(p => p === '/vcplog').length, 2);
    assert.equal(server.requests.filter(p => p === '/distributed').length, 2);
});

test('wake never cuts a distributed tool or pending approval; shutdown and suspend cancel probes', async t => {
    const c = await wakingClient(t);
    const { powerMonitor, node, server, silent, pings } = c;
    silent.add('/distributed');
    silent.add('/vcplog');
    const hold = Promise.withResolvers();
    const busy = c.gate.run(() => hold.promise);
    const original = node.ws, notification = c.notification();
    const approval = require('../modules/services/coreWsClient.cjs').sendCoreApproval(notification,
        { type: 'tool_approval_response', data: { requestId: 'synth', approved: false } }, 5000);
    try {
        powerMonitor.emit('resume');
        await until(() => pings.length === 2);
        await delay(120);
        assert.equal(original.readyState, 1);
        assert.equal(notification.readyState, 1);
        assert.equal(server.requests.length, 2);
        powerMonitor.emit('resume');
        await until(() => pings.length === 4);
        powerMonitor.emit('suspend');
        assert.equal(original.listenerCount('pong'), 0);
        assert.equal(notification.listenerCount('pong'), 1);
        c.owner.disposeRecovery();
        assert.equal(powerMonitor.listenerCount('resume'), 0);
        assert.equal(powerMonitor.listenerCount('suspend'), 0);
        assert.equal(powerMonitor.listenerCount('unlock-screen'), 0);
    } finally {
        hold.resolve();
        await busy;
        c.owner.disconnectNotifications();
        assert.equal((await approval).code, 'WS_APPROVAL_OUTCOME_UNKNOWN');
    }
});

test('wake accelerates only current retry timers and never resurrects replaced or disabled sockets', async t => {
    const c = await wakingClient(t);
    const { node, server, core } = c;
    const original = node.ws;
    node.reconnectInterval = 60000;
    original.terminate();
    await until(() => !!node.reconnectTimeoutId);
    c.owner.recover();
    await until(() => node.registrationCount === 2);
    assert.equal(node.reconnectTimeoutId, null);
    node.ws.coreWsError = 'CORE_WS_CONNECTION_REPLACED';
    node.ws.terminate();
    await until(() => node.ws.readyState === 3);
    core.notifications = false;
    c.owner.recover();
    await until(() => core.refreshes === 2);
    await delay(90);
    assert.equal(server.requests.length, 3);
    assert.equal(node.reconnectTimeoutId, null);
    assert.deepEqual(c.pings, ['/vcplog']);
    assert.equal((await c.owner.getStatus()).notification.needsApply, true);
});

test('a late wake refresh cannot compete with explicit pairing or reopen a retired device', async t => {
    const c = await wakingClient(t);
    const { core, server } = c;
    const pending = Promise.withResolvers();
    core.refresh = () => { core.refreshes++; return pending.promise; };
    c.owner.recover();
    await until(() => core.refreshes === 1);
    await c.owner.withCorePairing(async () => { core.deviceId = 'replacement'; });
    pending.resolve();
    await delay(100);
    assert.equal(core.resumes, 0);
    assert.equal(server.requests.length, 2);
    assert.equal(c.notification(), null);
});

test('network restoration retries a temporary offline session without using legacy credentials', async t => {
    const c = await wakingClient(t);
    const { core, pings, server } = c;
    core.refresh = () => {
        if (++core.refreshes === 1) throw Object.assign(Error(), {code: 'NETWORK_UNAVAILABLE'});
    };
    c.owner.recover();
    await until(() => core.refreshes === 1);
    assert.deepEqual(pings, []);
    await delay(1100);
    await until(() => pings.length === 2);
    assert.equal(core.refreshes, 2);
    assert.equal(core.resumes, 1);
    assert.equal(server.requests.length, 2);
    core.error = 'CORE_DATABASE_IDENTITY_MISMATCH';
    c.owner.recover();
    await delay(350);
    assert.equal(core.refreshes, 2);
    assert.equal(server.requests.length, 2);
});
