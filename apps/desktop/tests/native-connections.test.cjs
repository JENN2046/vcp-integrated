'use strict';
const test = require('node:test');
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

async function endpoint(t, behavior = 'accept') {
    const server = http.createServer();
    const wss = new WebSocket.Server({ noServer: true });
    const requests = [], sockets = new Set();
    server.on('connection', socket => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
    });
    server.on('upgrade', (request, socket, head) => {
        requests.push(request.url);
        if (behavior === 'stall') return;
        if (behavior === 'reject') {
            socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
            return;
        }
        wss.handleUpgrade(request, socket, head, ws => {
            ws.on('error', () => {});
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
    return { url: 'ws://127.0.0.1:' + server.address().port, requests };
}

// Exercise the native connect/reconnect/stop methods, replacing only tools and
// local plugin services with synthetic fixtures. No user profile is read.
function nativeFactory(gate) {
    const source = fs.readFileSync(path.join(root, 'VCPDistributedServer/VCPDistributedServer.js'), 'utf8');
    const methods = source.slice(source.indexOf('    connect() {'), source.indexOf('    registerTools() {'))
        + source.slice(source.indexOf('    async stop('), source.lastIndexOf('\n}'));
    const implementations = vm.runInNewContext('(class {' + methods + '}).prototype', {
        WebSocket, quitAdmission: gate,
        pluginManager: { shutdownAllPlugins: async () => {} },
        process: { env: {} }, setTimeout, clearTimeout,
        console: { log() {}, warn() {}, error() {} },
        require(id) {
            assert.equal(id, '../modules/services/trustedConversation/webSocket.cjs');
            return nativeClient;
        }
    });
    const instances = [];
    const create = settings => {
        const instance = {
            connect: implementations.connect, scheduleReconnect: implementations.scheduleReconnect, stop: implementations.stop,
            mainServerUrl: settings.vcpLogUrl, vcpKey: settings.vcpLogKey,
            serverName: 'Synthetic-native-node', nativeConversationWebSocket: false,
            ws: null, stopped: false, stopPromise: null, initializePromise: null,
            reconnectTimeoutId: null, reconnectInterval: 20, maxReconnectInterval: 30,
            registrationCount: 0,
            registerTools() { this.registrationCount++; },
            async reportIPAddress() {}, async pushMusicPlaylistUpdate() {},
            setupStaticPlaceholderUpdates() {}, clearStaticPlaceholderUpdates() {},
            async closeMusicPlaylistWatcher() {}, handleMainServerMessage() {},
            crownEvidenceService: { revoke() {} },
            initialize() { this.connect(); return Promise.resolve(); }
        };
        instances.push(instance);
        return instance;
    };
    return { create, instances };
}

function client(t, initial, options = {}) {
    let settings = initial, notificationSocket = null;
    const gate = createQuitAdmission(), native = nativeFactory(gate);
    const notices = [], messages = [];
    const owner = createNativeConnections({
        readSettings: async () => settings,
        WebSocket, createDistributedServer: native.create,
        onNotificationSocket: socket => { notificationSocket = socket; },
        onNotificationStatus: status => notices.push(status),
        onNotificationMessage: message => messages.push(message),
        handshakeTimeoutMs: 300, reconnectDelayMs: 25, ...options
    });
    t.after(async () => {
        owner.disconnectNotifications();
        for (const instance of native.instances) await instance.stop();
    });
    return {
        owner, gate, native, notices, messages,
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

test('busy native work refuses apply before either connection changes; retry uses saved values', async t => {
    const a = await endpoint(t), b = await endpoint(t);
    const c = client(t, settingsFor(a.url));
    assert.equal((await c.owner.apply()).success, true);
    const oldSocket = c.notification(), oldNative = c.native.instances[0].ws;
    let release;
    const work = c.gate.run(() => new Promise(resolve => { release = resolve; }));
    c.save(settingsFor(b.url));
    const refused = await c.owner.apply();
    assert.equal(refused.code, 'NATIVE_CONNECTIONS_BUSY');
    assert.equal(refused.applied, false);
    assert.equal(refused.restartRequired, false);
    assert.equal(refused.needsApply, true);
    assert.equal(refused.notification.activeWsOrigin, a.url);
    assert.equal(refused.notification.connected, false);
    assert.equal(c.notification(), oldSocket);
    assert.equal(c.native.instances[0].ws, oldNative);
    assert.equal(oldSocket.readyState, WebSocket.OPEN);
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
    let calls = 0, initializedPaths;
    const nativeConnections = {
        getStatus: async () => ({ success: true }),
        apply: async (...args) => { assert.equal(args.length, 0); calls++; return { success: true }; }
    };
    // Execute the real main.js wiring while its BrowserWindow does not exist.
    const initialization = fs.readFileSync(path.join(root, 'main.js'), 'utf8').split(/\r?\n/)
        .find(line => line.includes('settingsHandlers.initialize({'));
    const mainContext = {
        SETTINGS_FILE: '/isolated/settings.json', USER_AVATAR_FILE: '/isolated/avatar.png',
        AGENT_DIR: '/isolated/agents', PROJECT_ROOT: root, appSettingsManager: {}, agentConfigManager: {},
        mainWindow: undefined, nativeConnections,
        settingsHandlers: { initialize: paths => { initializedPaths = paths; } }
    };
    vm.createContext(mainContext);
    vm.runInContext(initialization, mainContext);
    assert.equal(initializedPaths.mainWindow, undefined);
    vm.runInNewContext(part, {
        paths: initializedPaths, mainWindow: initializedPaths.mainWindow,
        createApplicationSenderGuard, resolveWindowWebContents,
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
    assert.equal((await apply(first.event, { vcpLogKey: 'ignored' })).success, true);
    assert.equal(calls, 1);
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
    assert.equal(calls, 1);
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
