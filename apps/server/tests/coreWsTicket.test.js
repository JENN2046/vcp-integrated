'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const WebSocket = require('ws');
const { CoreStore, failure } = require('../core/store');
const { RemoteAccess } = require('../core/remoteAccess');
const { administer } = require('../core/pairDevice');
const nativeExecution = require('../modules/requestExecutionContext');
const musicRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ws-music-'));
process.env.TDB_KNOWLEDGE_ROOT_PATH = musicRoot;
const nativePluginManager = require('../Plugin');
const webSocketServer = require('../WebSocketServer');

test.after(() => {
    nativePluginManager.toolApprovalManager.shutdown();
    require('../modules/toolCallRecordStore').shutdown();
    fs.rmSync(musicRoot, { recursive: true, force: true });
});

async function waitUntil(predicate, ms = 3000) {
    const end = Date.now() + ms;
    while (!predicate()) {
        if (Date.now() >= end) throw Error('Timed out waiting for fixture state');
        await delay(20);
    }
}

function waitMessage(socket, predicate) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(Error('Expected WS message not received')); }, 3000);
        const listener = raw => {
            const message = JSON.parse(raw.toString());
            if (predicate(message)) { cleanup(); resolve(message); }
        };
        function cleanup() { clearTimeout(timer); socket.off('message', listener); }
        socket.on('message', listener);
    });
}

async function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-ws-ticket-'));
    const certPath = path.join(root, 'fixture.crt');
    const keyPath = path.join(root, 'fixture.key');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1,DNS:core.example.test',
        '-keyout', keyPath, '-out', certPath], { stdio: 'ignore' });
    const ca = fs.readFileSync(certPath);
    const app = express();
    app.set('trust proxy', 'loopback');
    const server = https.createServer({ key: fs.readFileSync(keyPath), cert: ca }, app);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'https://127.0.0.1:' + server.address().port;
    const store = new CoreStore(path.join(root, 'core.sqlite'), 'personal');
    const insert = store.db.prepare('INSERT INTO core_metadata(key,value) VALUES(?,?)');
    for (const [key, value] of [['authority', 'local'], ['local_workspace', 'personal'], ['remote_origin', origin]]) insert.run(key, value);
    const core = {
        store, cds: {}, workspace: 'personal', runner: { draining: false }, router: () => express.Router(),
        checkStorage(req) {
            const expected = req.get('x-vcp-core-storage-id');
            if (expected !== undefined && expected !== store.storageId) throw failure('CORE_DATABASE_IDENTITY_MISMATCH');
        }
    };
    const remote = new RemoteAccess(core, { origin, publicOrigin: 'https://core.example.test', hours: 1 });
    app.use('/core/api', remote.router('desktop'));
    app.use('/mobile', remote.router('mobile'));
    const env = { VCP_CORE_DATA_DIR: root, VCP_CORE_REMOTE_ORIGIN: origin };
    const admin = (...args) => administer(env, args);
    // Use real registration, unregistration and approval methods, with only
    // unrelated description/index observers disabled in this isolated fixture.
    const pm = Object.assign(Object.create(nativePluginManager), {
        plugins: new Map(), staticPlaceholderValues: new Map(), pendingApprovals: new Map(),
        webSocketServer, debugMode: false, buildVCPDescription() {},
        _scheduleJevRegistryRebuild() {}, emit() {}
    });
    webSocketServer.setPluginManager(pm);
    webSocketServer.initialize(server, { coreWsAccess: remote, heartbeatEnabled: false, vcpKey: 'fixture-legacy-key', debugMode: true, distributedMusicPlaylistSyncEnabled: true });
    const sockets = new Set(), secrets = [];
    t.after(async () => {
        for (const socket of sockets) socket.terminate();
        await webSocketServer.shutdown();
        await new Promise(resolve => server.close(resolve));
        store.db.close();
        fs.rmSync(root, { recursive: true, force: true });
    });

    const call = (target, { token, body, storage, headers = {} } = {}) => new Promise((resolve, reject) => {
        const wire = body === undefined ? undefined : JSON.stringify(body);
        const req = https.request(origin + target, {
            ca, method: wire === undefined ? 'GET' : 'POST', agent: false,
            headers: {
                Origin: origin,
                ...(token && { Authorization: 'Bearer ' + token }),
                ...(storage !== undefined && { 'X-VCP-Core-Storage-Id': storage }),
                ...(wire !== undefined && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(wire) }),
                ...headers
            }, timeout: 5000
        }, res => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
                try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(data) }); }
                catch { reject(Error('Invalid fixture HTTP response')); }
            });
            res.on('error', reject);
        });
        req.on('error', reject);
        req.on('timeout', () => req.destroy(Error('Fixture HTTP timeout')));
        req.end(wire);
    });

    async function pair(...flags) {
        const code = admin('pair', 'desktop-reader', ...flags).pairingCode;
        secrets.push(code);
        const result = await call('/core/api/pair', { body: { code } });
        assert.equal(result.status, 200);
        secrets.push(result.body.token);
        return { token: result.body.token, id: result.body.deviceId };
    }

    async function issue(device, channel, { storage = store.storageId, omitStorage = false, workspace = 'personal', headers } = {}) {
        const result = await call('/core/api/' + workspace + '/ws-ticket', {
            token: device.token, storage: omitStorage ? undefined : storage,
            body: { channel, deviceName: 'fixture-desktop' }, headers
        });
        if (result.status === 200) {
            assert.equal(/^[A-Za-z0-9_-]{43}$/.test(result.body.ticket), true);
            assert.ok(result.body.expiresInSec <= 30 && result.body.expiresInSec > 0);
            assert.equal(result.body.wsPath, '/core/ws/' + channel);
            assert.equal(result.headers['cache-control'], 'no-store');
            secrets.push(result.body.ticket);
        }
        return result;
    }

    function connect(ticket, channel, extra = {}) {
        return new Promise((resolve, reject) => {
            const socket = new WebSocket(origin.replace('https:', 'wss:') + '/core/ws/' + channel, {
                ca, followRedirects: false, handshakeTimeout: 5000,
                headers: { Origin: origin, 'X-VCP-WS-Ticket': ticket, ...extra }
            });
            sockets.add(socket);
            let settled = false;
            const finish = result => { if (!settled) { settled = true; resolve(result); } };
            socket.once('message', raw => finish({ status: 101, socket, ack: JSON.parse(raw.toString()) }));
            socket.once('unexpected-response', (_request, response) => {
                let data = '';
                response.setEncoding('utf8');
                response.on('data', chunk => data += chunk);
                response.on('end', () => {
                    try { finish({ status: response.statusCode, code: JSON.parse(data).error.code }); }
                    catch { reject(Error('Invalid WS rejection')); }
                    socket.terminate();
                });
            });
            socket.on('error', error => { if (!settled) { settled = true; reject(error); } });
        });
    }

    return { root, origin, store, core, remote, pm, admin, call, pair, issue, connect, secrets };
}

test('Core device ticket: live HTTPS, native WS lifecycle and approval boundaries', { timeout: 60000 }, async t => {
    const logs = [];
    const format = require('node:util').format;
    for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => logs.push(format(...args)));
    const f = await fixture(t);
    const { store, core, remote, pm, admin, call, pair, issue, connect } = f;
    const a = await pair('--notifications', '--distributed');
    const b = await pair('--notifications', '--distributed', '--approve-tools');
    const reader = await pair();

    await t.test('default roles and explicit grants preserve existing Core permissions', async () => {
        const session = await call('/core/api/session', { token: reader.token });
        assert.equal(session.status, 200);
        assert.equal(session.body.wsTicketVersion, 1);
        assert.deepEqual(session.body.permissions.sort(), ['execute', 'read']);
        assert.equal((await issue(reader, 'vcplog')).status, 403);
        assert.equal((await issue(a, 'vcplog', { omitStorage: true })).status, 409);
        assert.equal((await issue(a, 'vcplog', { storage: 'wrong' })).status, 409);
        assert.equal((await issue(a, 'vcplog', { workspace: 'other' })).status, 403);
        assert.equal((await issue(a, 'unknown')).status, 400);
        assert.throws(() => admin('pair', 'mobile', '--notifications'));
        assert.throws(() => admin('ws-grant', a.id, 'config', 'on'), /CORE_WS_GRANT_INVALID/);
        assert.equal(admin('ws-grant', reader.id, 'notifications', 'on').enabled, true);
        assert.equal(admin('ws-grant', reader.id, 'notifications', 'off').enabled, false);
        assert.equal((await issue(reader, 'vcplog')).status, 403);
    });

    await t.test('browser read is independent of notifications, node registration and approval', async () => {
        assert.equal((await issue(b, 'browser')).status, 403);
        const device = await pair();
        admin('ws-grant', device.id, 'browser-read', 'on');
        assert.equal((await issue(device, 'distributed')).status, 403);
        assert.equal((await issue(device, 'vcplog')).status, 403);
        const first = await issue(device, 'browser');
        assert.equal(first.status, 200);
        assert.equal((await connect(first.body.ticket, 'distributed')).status, 410);
        assert.equal((await connect(first.body.ticket, 'browser')).status, 410);
        const pending = await issue(device, 'browser');
        admin('ws-grant', device.id, 'browser-read', 'off');
        admin('ws-grant', device.id, 'browser-read', 'on');
        assert.equal((await connect(pending.body.ticket, 'browser')).status, 403);
        const stillPending = await issue(device, 'browser');
        admin('ws-grant', device.id, 'browser-read', 'off');
        assert.equal((await connect(stillPending.body.ticket, 'browser')).status, 403);
        assert.equal((await issue(device, 'browser')).status, 403);
    });

    await t.test('ticket resource ceilings, expiry and shutdown', async () => {
        const initialNow = Date.now();
        remote.wsTickets.now = () => initialNow;
        for (let i = 0; i < 4; i++) assert.equal((await issue(a, 'vcplog')).status, 200);
        assert.equal((await issue(a, 'distributed')).status, 429);
        remote.wsTickets.now = () => initialNow + 31000;
        remote.wsTickets.sweep();
        assert.equal(remote.wsTickets.pending.size, 0);
        remote.wsTickets.now = Date.now;
        remote.wsTickets.globalLimit = 1;
        const first = await issue(a, 'vcplog');
        assert.equal(first.status, 200);
        assert.equal((await issue(b, 'vcplog')).status, 429);
        remote.wsTickets.clear();
        remote.wsTickets.globalLimit = 1024;
        core.runner.draining = true;
        assert.equal((await issue(a, 'vcplog')).status, 503);
        core.runner.draining = false;
    });

    await t.test('consume checks current grant, expiry, storage and single-use', async () => {
        const doomed = await pair('--notifications');
        const issued = await issue(doomed, 'vcplog');
        assert.equal(admin('revoke', doomed.id).revoked, true);
        assert.equal((await connect(issued.body.ticket, 'vcplog')).status, 401);
        assert.throws(() => admin('ws-grant', doomed.id, 'notifications', 'on'), /PAIR_REQUIRED/);

        const downgraded = await issue(a, 'distributed');
        admin('ws-grant', a.id, 'distributed-node', 'off');
        assert.equal((await connect(downgraded.body.ticket, 'distributed')).status, 403);
        admin('ws-grant', a.id, 'distributed-node', 'on');

        const expiring = await pair('--notifications');
        const old = await issue(expiring, 'vcplog');
        store.db.prepare('UPDATE mobile_sessions SET expires=? WHERE id=?').run(Date.now() - 1, expiring.id);
        assert.equal((await connect(old.body.ticket, 'vcplog')).status, 401);
        assert.throws(() => admin('ws-grant', expiring.id, 'notifications', 'on'), /PAIR_REQUIRED/);

        const bound = await issue(a, 'vcplog');
        const storageId = store.storageId;
        store.storageId = randomUUID();
        assert.equal((await connect(bound.body.ticket, 'vcplog')).status, 409);
        store.storageId = storageId;

        const mismatched = await issue(a, 'vcplog');
        assert.equal((await connect(mismatched.body.ticket, 'distributed')).status, 410);
        assert.equal((await connect(mismatched.body.ticket, 'vcplog')).status, 410);

        const originRejected = await issue(a, 'vcplog');
        assert.equal((await connect(originRejected.body.ticket, 'vcplog', { Origin: 'https://wrong.invalid' })).status, 403);
        const consumed = await issue(a, 'vcplog');
        const race = await Promise.all([connect(consumed.body.ticket, 'vcplog'), connect(consumed.body.ticket, 'vcplog')]);
        assert.deepEqual(race.map(x => x.status).sort(), [101, 410]);
        const accepted = race.find(x => x.status === 101);
        const close = once(accepted.socket, 'close');
        accepted.socket.close();
        await close;
        const now = Date.now();
        remote.wsTickets.now = () => now;
        const stale = await issue(a, 'vcplog');
        remote.wsTickets.now = () => now + 31000;
        assert.equal((await connect(stale.body.ticket, 'vcplog')).status, 410);
        remote.wsTickets.now = Date.now;
        remote.wsTickets.clear();
    });

    await t.test('receive-only and approved cross-device Work responses, trusted denial', async () => {
        const n = await connect((await issue(a, 'vcplog')).body.ticket, 'vcplog');
        const q = await connect((await issue(b, 'vcplog')).body.ticket, 'vcplog');
        assert.equal(n.ack.type, 'connection_ack');
        assert.equal(q.ack.type, 'connection_ack');
        const notifications = waitMessage(q.socket, m => m.type === 'fixture_notification');
        webSocketServer.broadcast({ type: 'fixture_notification', data: { value: 7 } }, 'VCPLog');
        assert.equal((await notifications).data.value, 7);

        const owner = nativeExecution.runCoreTurn({
            workspace: 'personal', workId: 'fixture-phone-work', signal: new AbortController().signal, fence() {}, observe() {}
        }, () => nativeExecution.approvalOwner());
        assert.equal(owner.workspace, 'personal');
        let settled = 0;
        function pending(id, overrides = {}) {
            pm.pendingApprovals.set(id, {
                owner, expiresAt: Date.now() + 10000,
                request: { type: 'tool_approval_request', data: { requestId: id, workspace: 'personal', workId: owner.workId } },
                resolve() { settled++; }, reject() { settled++; }, ...overrides
            });
        }
        function respond(socket, requestId) {
            const reply = waitMessage(socket, m => m.type === 'tool_approval_response_result');
            socket.send(JSON.stringify({ type: 'tool_approval_response', data: { requestId, approved: true } }));
            return reply.then(m => m.data);
        }
        pending('fixture-ordinary');
        assert.equal((await respond(n.socket, 'fixture-ordinary')).code, 'WS_APPROVAL_FORBIDDEN');
        assert.equal(n.socket.readyState, WebSocket.OPEN);
        assert.equal(pm.pendingApprovals.has('fixture-ordinary'), true);
        assert.equal((await respond(q.socket, 'fixture-ordinary')).accepted, true);
        assert.equal(settled, 1);
        assert.equal((await respond(q.socket, 'fixture-ordinary')).accepted, false);

        pending('fixture-sensitive', { trustedAuthorization: { toolName: 'SUVEIStudio' } });
        assert.equal((await respond(q.socket, 'fixture-sensitive')).accepted, false);
        pending('fixture-other-workspace', { owner: { ...owner, workspace: 'other' } });
        assert.equal((await respond(q.socket, 'fixture-other-workspace')).accepted, false);
        pending('fixture-expired', { expiresAt: Date.now() - 1 });
        assert.equal((await respond(q.socket, 'fixture-expired')).accepted, false);
        pending('fixture-stale-owner', { owner: { ...owner, isCurrent: () => false } });
        assert.equal((await respond(q.socket, 'fixture-stale-owner')).accepted, false);
        assert.equal(settled, 1);
        admin('ws-grant', b.id, 'approve-tools', 'off');
        pending('fixture-downgraded');
        assert.equal((await respond(q.socket, 'fixture-downgraded')).code, 'WS_APPROVAL_FORBIDDEN');
        assert.equal(q.socket.readyState, WebSocket.OPEN);
        pm.pendingApprovals.clear();
    });

    await t.test('real distributed dispatch, replacement, revocation before non-cooperative Close', async () => {
        const one = await connect((await issue(a, 'distributed')).body.ticket, 'distributed');
        const two = await connect((await issue(b, 'distributed')).body.ticket, 'distributed');
        assert.equal(one.ack.type, 'connection_ack');
        const id1 = one.ack.data.serverId, id2 = two.ack.data.serverId;
        assert.notEqual(id1, id2);
        const { distributedServers } = webSocketServer.__testing;
        const tool = { name: 'FixtureEcho', displayName: 'Fixture Echo', pluginType: 'hybridservice',
            entryPoint: { type: 'nodejs', script: 'fixture.js' }, communication: { protocol: 'direct' } };
        const register = socket => socket.send(JSON.stringify({ type: 'register_tools', data: { serverName: 'fixture', tools: [tool] } }));
        register(one.socket);
        await waitUntil(() => pm.plugins.get(tool.name)?.serverId === id1);
        register(two.socket);
        await waitUntil(() => pm.plugins.get(tool.name)?.serverId === id2);

        const oldClosed = once(one.socket, 'close');
        const newer = await connect((await issue(a, 'distributed')).body.ticket, 'distributed');
        const id3 = newer.ack.data.serverId;
        assert.equal((await oldClosed)[0], 4408);
        assert.equal(distributedServers.has(id1), false);
        assert.equal(pm.plugins.get(tool.name)?.serverId, id2);
        register(newer.socket);
        await waitUntil(() => pm.plugins.get(tool.name)?.serverId === id3);

        const msg = waitMessage(newer.socket, m => m.type === 'execute_tool');
        const result = webSocketServer.executeDistributedTool(id3, tool.name, { text: 'echo' }, 3000);
        const execution = await msg;
        two.socket.send(JSON.stringify({ type: 'tool_result', data: { requestId: execution.data.requestId, status: 'success', result: 'wrong-node' } }));
        newer.socket.send(JSON.stringify({ type: 'tool_result', data: { requestId: execution.data.requestId, status: 'success', result: 'echo' } }));
        assert.equal(await result, 'echo');
        newer.socket.send(JSON.stringify({ type: 'update_static_placeholders', data: { serverName: 'fixture', placeholders: { FixturePlaceholder: 'fixture' } } }));
        await waitUntil(() => pm.staticPlaceholderValues.get('FixturePlaceholder')?.serverId === id3);

        // The native conversation transport must still demand an independent app credential.
        pm.plugins.set('FixtureNative', { name: 'FixtureNative', nativeConversation: { protocol: 'trusted-conversation-v1' }, communication: { protocol: 'stdio' } });
        const nativeReply = waitMessage(newer.socket, m => m.type === 'native_conversation_response');
        newer.socket.send(JSON.stringify({ type: 'native_conversation_request', requestId: randomUUID(), sessionId: randomUUID(),
            toolName: 'FixtureNative', body: { action: 'status', payload: {} } }));
        assert.equal((await nativeReply).result.code, 'APPLICATION_SESSION_REQUIRED');

        const abort = new AbortController();
        const cancellationFrame = waitMessage(newer.socket, m => m.type === 'cancel_tool');
        const executionFrame = waitMessage(newer.socket, m => m.type === 'execute_tool');
        newer.socket.send(JSON.stringify({ type: 'register_tools', data: { serverName: 'fixture',
            tools: [tool], capabilities: { cancelTool: true } } }));
        await waitUntil(() => distributedServers.get(id3).capabilities.cancelTool === true);
        const cancellation = webSocketServer.executeDistributedTool(id3, tool.name, {}, 5000, undefined, abort.signal);
        const cancellationRejected = assert.rejects(cancellation, { name: 'AbortError' });
        const executionForCancel = await executionFrame;
        abort.abort();
        await cancellationRejected;
        assert.equal((await cancellationFrame).data.requestId, executionForCancel.data.requestId);

        const serverSocket = distributedServers.get(id3).ws;
        const serverClosed = once(serverSocket, 'close');
        const pendingMessage = waitMessage(newer.socket, m => m.type === 'execute_tool');
        const pendingResult = webSocketServer.executeDistributedTool(id3, tool.name, { text: 'in-flight' }, 30000);
        const rejected = assert.rejects(pendingResult, /disconnected/);
        await pendingMessage;
        newer.socket._socket.pause();
        const revokedAt = Date.now();
        admin('ws-grant', a.id, 'distributed-node', 'off');
        await waitUntil(() => !distributedServers.has(id3), 20000);
        assert.ok(Date.now() - revokedAt <= 20000);
        assert.equal(pm.plugins.has(tool.name), false);
        assert.equal(pm.staticPlaceholderValues.has('FixturePlaceholder'), false);
        assert.equal(distributedServers.has(id2), true);
        await rejected;
        await serverClosed;
        newer.socket._socket.resume();
        await assert.rejects(webSocketServer.executeDistributedTool(id3, tool.name, {}, 100), /not connected/);
    });

    await t.test('callback publication is atomic, bounded to the registered node, and keeps native notifications', async () => {
        const n = await connect((await issue(b, 'distributed')).body.ticket, 'distributed');
        const other = await pair('--distributed');
        const foreign = await connect((await issue(other, 'distributed')).body.ticket, 'distributed');
        const listener = await connect((await issue(b, 'vcplog')).body.ticket, 'vcplog');
        const toolName = 'FixtureAsyncCallback';
        const taskId = randomUUID();
        const resultRoot = path.join(__dirname, '..', 'VCPAsyncResults');
        const resultFile = path.join(resultRoot, toolName + '-' + taskId + '.json');
        const otherFile = path.join(resultRoot, toolName + '-' + taskId + '-foreign.json');
        const existed = fs.existsSync(resultRoot);
        assert.equal(fs.existsSync(resultFile), false);
        assert.equal(fs.existsSync(otherFile), false);
        const send = (socket, type, data) => socket.send(JSON.stringify({ type, data }));
        try {
            send(n.socket, 'register_tools', { serverName: 'callback-fixture', capabilities: { platform: 'darwin', arch: 'arm64' }, tools: [{
                name: toolName, pluginType: 'asynchronous', entryPoint: { command: 'fixture' },
                communication: { protocol: 'stdio' }, webSocketPush: { enabled: true, targetClientType: 'VCPLog' }
            }] });
            await waitUntil(() => pm.plugins.get(toolName)?.serverId === n.ack.data.serverId);
            assert.match(webSocketServer.formatDistributedServerListForPrompt(), /platform: darwin\n  arch: arm64/);
            send(n.socket, 'report_ip', { serverName: 'callback-fixture', localIPs: ['192.0.2.7'], publicIP: '198.51.100.9' });
            await waitUntil(() => webSocketServer.getDistributedServerSnapshot().some(row =>
                row.serverId === n.ack.data.serverId && (row.localIPs || row.ips?.localIPs || []).includes('192.0.2.7')));
            send(n.socket, 'music_playlist_update', { exists: true, tracks: [
                { title: 'Fixture Song', artist: 'Fixture Artist', album: 'Fixture Album' }
            ] });
            await waitUntil(() => fs.existsSync(path.join(musicRoot, 'MusicDiary', 'Fixture Song-Fixture Artist-Fixture Album.txt')));
            assert.equal(fs.readFileSync(path.join(musicRoot, 'MusicDiary', 'Fixture Song-Fixture Artist-Fixture Album.txt'), 'utf8'), 'Fixture Song');
            const msg = waitMessage(listener.socket, frame => frame.type === 'plugin_callback_notification' && frame.data?.taskId === taskId);
            send(n.socket, 'plugin_callback_forward', { callbackData: { pluginName: toolName, taskId, result: 'fixture-callback' } });
            assert.equal((await msg).data.result, 'fixture-callback');
            assert.equal(JSON.parse(fs.readFileSync(resultFile, 'utf8')).result, 'fixture-callback');
            send(foreign.socket, 'plugin_callback_forward', { callbackData: { pluginName: toolName, taskId: taskId + '-foreign', result: 'wrong-node' } });
            send(n.socket, 'plugin_callback_forward', { callbackData: { pluginName: toolName, taskId: 'invalid/segment', result: 'invalid' } });
            await delay(120);
            assert.equal(fs.existsSync(otherFile), false);
            assert.equal(JSON.parse(fs.readFileSync(resultFile, 'utf8')).result, 'fixture-callback');
            assert.ok(logs.some(line => line.includes('WS_CALLBACK_OWNER_REJECTED')));
            assert.ok(logs.some(line => line.includes('WS_CALLBACK_REJECTED')));
        } finally {
            for (const file of [resultFile, otherFile]) fs.rmSync(file, { force: true });
            if (!existed && fs.existsSync(resultRoot) && fs.readdirSync(resultRoot).length === 0) fs.rmdirSync(resultRoot);
        }
    });

    await t.test('independent application credential and native stdio execution through real loopback broker', async () => {
        const device = await pair('--distributed');
        const n = await connect((await issue(device, 'distributed')).body.ticket, 'distributed');
        const appSecret = require('node:crypto').randomBytes(32).toString('base64url');
        const assistantSecret = require('node:crypto').randomBytes(32).toString('base64url');
        f.secrets.push(appSecret, assistantSecret);
        let applicationCalls = 0;
        const application = require('node:http').createServer((req, res) => {
            applicationCalls++;
            const valid = req.method === 'GET' && req.url === '/api/v2/agent/owner-session' &&
                req.headers.authorization === 'Bearer ' + appSecret;
            res.writeHead(valid ? 200 : 403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(valid ? { ok: true, kind: 'fixture-owner' } :
                { ok: false, code: 'APPLICATION_SESSION_REQUIRED' }));
        });
        application.listen(0, '127.0.0.1');
        await once(application, 'listening');
        const name = 'FixtureLocalNativeBroker';
        const script = path.join(f.root, 'native-owner-fixture.cjs');
        fs.writeFileSync(script, [
            "const c = JSON.parse(process.env.VCP_EXECUTION_CONTEXT);",
            "(async () => {",
            "const r = await fetch(c.endpoint, { method: 'POST', headers: { authorization: 'Bearer ' + c.capability, 'content-type': 'application/json' }, body: JSON.stringify({kind:'owner-session'}) });",
            "console.log(JSON.stringify({status:'success',result:await r.json()}));",
            "})().catch(() => process.exit(1));"
        ].join('\n'));
        const manifest = { name, pluginType: 'synchronous', basePath: f.root,
            entryPoint: { command: process.execPath + ' ' + script },
            communication: { protocol: 'stdio', timeout: 5000 },
            nativeConversation: { protocol: 'trusted-conversation-v1' } };
        pm.plugins.set(name, manifest);
        const original = pm._getPluginConfig;
        pm._getPluginConfig = function(plugin) {
            return plugin === manifest ? {
                JSO_LOCAL_AGENT_ENDPOINT: 'http://127.0.0.1:' + application.address().port + '/api/v2/agent/tools',
                JSO_LOCAL_AGENT_TOKEN: assistantSecret, JSO_CALL_POLICY: 'read-only'
            } : original.call(this, plugin);
        };
        const native = async (toolName, authorization) => {
            const requestId = randomUUID();
            const response = waitMessage(n.socket, frame => frame.type === 'native_conversation_response' && frame.requestId === requestId);
            n.socket.send(JSON.stringify({ type: 'native_conversation_request', requestId, sessionId: randomUUID(),
                toolName, authorization, body: { action: 'status', payload: {} } }));
            return (await response).result;
        };
        try {
            assert.equal((await native(name)).code, 'APPLICATION_SESSION_REQUIRED');
            assert.equal(applicationCalls, 0);
            assert.equal((await native(name, 'Bearer ' + 'z'.repeat(43))).code, 'APPLICATION_SESSION_REQUIRED');
            assert.equal(applicationCalls, 1);
            // The native session namespace is per socket; reconnect before changing identity.
            n.socket.close();
            await once(n.socket, 'close');
            const replacement = await connect((await issue(device, 'distributed')).body.ticket, 'distributed');
            n.socket = replacement.socket;
            assert.deepEqual(await native(name, 'Bearer ' + appSecret), { ok: true, kind: 'fixture-owner' });
            assert.equal(applicationCalls, 2);
            const foreign = { ...manifest, name: 'FixtureRemoteNativeManifest', isDistributed: true, serverId: replacement.ack.data.serverId };
            pm.plugins.set(foreign.name, foreign);
            assert.equal((await native(foreign.name, 'Bearer ' + appSecret)).code, 'NATIVE_TOOL_UNAVAILABLE');
            assert.equal(applicationCalls, 2);
            pm.plugins.delete(foreign.name);
        } finally {
            pm.plugins.delete(name);
            pm._getPluginConfig = original;
            application.closeAllConnections();
            await new Promise(resolve => application.close(resolve));
        }
    });

    await t.test('test secrets excluded from debug output', () => {
        const output = logs.join('\n');
        for (const secret of f.secrets) assert.equal(output.includes(secret), false);
    });
});

test('native AgentMessage publishes the author envelope only to the originating Core desktop', { timeout: 20000 }, async t => {
    const f = await fixture(t);
    const { pm, store, pair, connect, issue, admin } = f;
    const owner = await pair('--notifications', '--distributed');
    const other = await pair('--notifications');
    const listener = await connect((await issue(owner, 'vcplog')).body.ticket, 'vcplog');
    const foreign = await connect((await issue(other, 'vcplog')).body.ticket, 'vcplog');
    const distributed = await connect((await issue(owner, 'distributed')).body.ticket, 'distributed');
    const unexpected = [];
    for (const socket of [foreign.socket, distributed.socket]) {
        socket.on('message', raw => {
            const frame = JSON.parse(raw);
            if (frame.data?.type === 'agent_message') unexpected.push(frame);
        });
    }
    const basePath = path.join(__dirname, '..', 'Plugin', 'AgentMessage');
    const manifest = JSON.parse(fs.readFileSync(path.join(basePath, 'plugin-manifest.json.block'), 'utf8'));
    pm.plugins.set(manifest.name, { ...manifest, basePath });
    const target = { storageId: store.storageId, workspace: 'personal', deviceId: owner.id };
    const controller = new AbortController();
    const invoke = (notificationTarget, args) => nativeExecution.runCoreTurn({
        workId: randomUUID(), workspace: target.workspace, signal: controller.signal, fence() {},
        notificationTarget, bridge: { onToolDispatch() {}, onToolSettled() {} }
    }, () => pm.processToolCall(manifest.name, args));

    const received = waitMessage(listener.socket, frame => frame.type === 'vcp_log' && frame.data?.type === 'agent_message');
    const result = await invoke(target, { maid: 'Fixture Agent', message: 'Fixture appointment' });
    assert.equal(result.notificationDelivery, 'queued');
    const { data } = await received;
    assert.match(data.message, /Fixture Agent\nFixture appointment$/);
    assert.equal(data.tool_name, manifest.name);
    assert.equal(JSON.parse(data.content).original_plugin_output.message, data.message);

    const extra = [];
    listener.socket.on('message', raw => {
        if (JSON.parse(raw).data?.type === 'agent_message') extra.push(raw);
    });
    assert.equal((await invoke(undefined, { message: 'Unbound context' })).notificationDelivery, 'unavailable');
    assert.equal((await invoke({ ...target, storageId: randomUUID() }, { message: 'Different storage' })).notificationDelivery, 'unavailable');
    assert.equal((await invoke({ ...target, workspace: 'other' }, { message: 'Different workspace' })).notificationDelivery, 'unavailable');
    await assert.rejects(invoke(target, { maid: 'Fixture Agent' }), /Missing required argument/);
    const closed = once(listener.socket, 'close');
    admin('ws-grant', owner.id, 'notifications', 'off');
    assert.equal((await invoke(target, { message: 'Revoked' })).notificationDelivery, 'unavailable');
    await closed;
    assert.deepEqual(extra, []);
    assert.deepEqual(unexpected, []);
});

test('the public origin reuses device identity and fences browser Origin and WebSocket tickets', async t => {
    const f = await fixture(t);
    const device = await f.pair('--notifications');
    const publicOrigin = 'https://core.example.test';
    const alias = { Host: 'core.example.test', Origin: publicOrigin };
    const session = await f.call('/core/api/session', { token: device.token, headers: alias });
    assert.equal(session.status, 200);
    assert.equal(session.body.deviceId, device.id);
    const pwa = await f.call('/mobile/api/connection', { headers: alias });
    assert.equal(pwa.status, 200);
    assert.equal(pwa.body.serverUrl, publicOrigin);
    assert.equal((await f.call('/mobile/api/session', { headers: alias })).status, 401);
    const crossed = await f.call('/core/api/session', { token: device.token, headers: { ...alias, Origin: f.origin } });
    assert.equal(crossed.status, 403);
    const ticket = await f.issue(device, 'vcplog', { headers: alias });
    assert.equal(ticket.status, 200);
    assert.throws(() => f.remote.wsTickets.consume(ticket.body.ticket, 'vcplog', f.origin), { code: 'WS_TICKET_INVALID' });
});
