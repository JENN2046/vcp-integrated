'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const vm = require('node:vm');
const express = require('express');
const WebSocket = require('ws');
const { issueBrowserNotificationTicket, BROWSER_NOTIFICATION_PATH } = require('../modules/browserNotificationTicket');
const { issueCallbackToken, acceptsCallbackToken } = require('../modules/pluginCallbackCredential');
const { createCallbackHandler } = require('../modules/asyncResultStore');

test('browser ticket reaches only notification ingress and ordinary approval', async t => {
    const websocket = require('../WebSocketServer');
    const server = http.createServer();
    const approvals = [];
    websocket.setPluginManager({
        handleApprovalResponse(...args) { approvals.push(args); return true; },
        pendingWorkApprovals: () => []
    });
    websocket.initialize(server, { vcpKey: 'synthetic-browser-signing-key', heartbeatEnabled: false });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const sockets = [];
    t.after(async () => {
        sockets.forEach(ws => ws.terminate());
        await websocket.shutdown();
        await new Promise(resolve => server.close(resolve));
    });
    const connect = (route, ticket) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}${route}?ticket=${ticket}`);
        sockets.push(ws);
        return ws;
    };
    const key = 'synthetic-browser-signing-key';
    await assert.rejects(once(connect(BROWSER_NOTIFICATION_PATH, issueBrowserNotificationTicket(key, Date.now() - 120000)), 'open'));
    await assert.rejects(once(connect('/core/ws/vcplog', issueBrowserNotificationTicket(key)), 'open'));
    for (let attempt = 0; attempt < 2; attempt++) {
        const ws = connect(BROWSER_NOTIFICATION_PATH, issueBrowserNotificationTicket(key));
        await once(ws, 'open');
        ws.send(JSON.stringify({ type: 'native_conversation_send', data: { text: 'fixture' } }));
        ws.send(JSON.stringify({ type: 'tool_approval_response', data: { requestId: 'ordinary-test', approved: true } }));
        for (let i = 0; i < 30 && approvals.length <= attempt; i++) {
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(approvals.length, attempt + 1);
        assert.deepEqual(approvals.at(-1), ['ordinary-test', true, undefined, { browserNotifications: true }]);
        ws.close();
        await once(ws, 'close');
    }
});

test('HTTP callback checks plugin scope and durable task result before first settlement', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-callback-admission-'));
    const app = express();
    const source = await fs.readFile(path.join(__dirname, '../server.js'), 'utf8');
    const start = source.indexOf('// General API authentication');
    const end = source.indexOf('// Dispatch changes shared state', start);
    assert.ok(start >= 0 && end > start);
    vm.runInNewContext(source.slice(start, end), { app, serverKey: 'fixture-model-key', acceptsCallbackToken });
    app.use(express.json());
    let notified = 0;
    const receiveAsyncResult = createCallbackHandler({
        root: path.join(root, 'results'),
        pluginManager: { getPlugin: () => ({ pluginType: 'asynchronous', communication: { protocol: 'stdio' },
            webSocketPush: { enabled: true } }) },
        broadcast: () => { notified++; }
    });
    const resolveRequire = name => require(name.replace(/^\.\/modules\//, '../modules/'));
    const callback = new Function('path', 'fs', 'require', '__dirname', 'receiveAsyncResult',
        source.slice(source.indexOf('async function settleOwnedCallback'),
            source.indexOf("app.post('/plugin-callback/:pluginName/:taskId'")) + '\nreturn settleOwnedCallback;')
        (path, fs, resolveRequire, root, receiveAsyncResult);
    app.post('/plugin-callback/:pluginName/:taskId', callback);
    app.get('/v1/models', (_req, res) => res.sendStatus(200));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        await fs.rm(root, { recursive: true, force: true });
    });
    const id = 'b820d723-6943-4fdd-9eef-3f371f89c558';
    const body = { requestId: id, status: 'Succeed', result: 'synthetic' };
    const origin = 'http://127.0.0.1:' + server.address().port;
    const post = async (route, token, payload = body) => (await fetch(origin + route, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
    })).status;
    const token = issueCallbackToken('MimoDubbing');
    const route = '/plugin-callback/MimoDubbing/' + id;
    assert.equal(await post(route, 'fixture-model-key'), 401);
    assert.equal(await post(route.toUpperCase(), 'fixture-model-key'), 401);
    assert.equal(await post('/plugin-callback/Other/' + id, token), 401);
    assert.equal((await fetch(origin + '/v1/models', { headers: { Authorization: 'Bearer ' + token } })).status, 401);
    assert.equal(await post(route, token), 403);
    const state = path.join(root, 'Plugin', 'MimoDubbing', 'state');
    await fs.mkdir(state, { recursive: true });
    await fs.writeFile(path.join(state, id + '.json'), JSON.stringify({ ...body, callbackDelivered: false }));
    assert.equal(await post(route, token, { ...body, result: 'unowned' }), 403);
    assert.equal(await post(route, token), 200);
    assert.equal(await post(route, token), 200);
    assert.equal(notified, 1);
});
