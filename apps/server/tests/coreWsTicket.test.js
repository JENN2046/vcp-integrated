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
const nativePluginManager = require('../Plugin');
const webSocketServer = require('../WebSocketServer');

test.after(() => nativePluginManager.toolApprovalManager.shutdown());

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
        '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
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
        store, workspace: 'personal', runner: { draining: false }, router: () => express.Router(),
        checkStorage(req) {
            const expected = req.get('x-vcp-core-storage-id');
            if (expected !== undefined && expected !== store.storageId) throw failure('CORE_DATABASE_IDENTITY_MISMATCH');
        }
    };
    const remote = new RemoteAccess(core, { origin, hours: 1 });
    app.use('/core/api', remote.router('desktop'));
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
    webSocketServer.initialize(server, { coreWsAccess: remote, heartbeatEnabled: false, vcpKey: 'fixture-legacy-key', debugMode: true });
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

    return { store, core, remote, pm, admin, call, pair, issue, connect, secrets };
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

    await t.test('test secrets excluded from debug output', () => {
        const output = logs.join('\n');
        for (const secret of f.secrets) assert.equal(output.includes(secret), false);
    });
});
