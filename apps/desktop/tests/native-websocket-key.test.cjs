'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const WebSocket = require('ws');
const nativeServer = require('../../server/WebSocketServer.js');
const { encodeNativeWebSocketKey } = require('../modules/services/nativeWebSocketKey.cjs');

async function host(t, key, legacy = false) {
    const server = http.createServer();
    const sockets = new Set();
    const wss = legacy ? new WebSocket.Server({ noServer: true }) : null;
    server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    if (legacy) {
        server.on('upgrade', (req, socket, head) => {
            const pathname = require('node:url').parse(req.url).pathname;
            const found = pathname.match(/^\/(?:VCPlog|vcp-distributed-server)\/VCP_Key=(.+)$/);
            if (!found || found[1] !== key) return socket.destroy();
            wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws));
        });
    } else {
        nativeServer.setPluginManager({ unregisterAllDistributedTools() {}, getPlugin() {} });
        nativeServer.initialize(server, { debugMode: false, vcpKey: key, heartbeatEnabled: false });
    }
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        for (const socket of sockets) socket.destroy();
        if (wss) await new Promise(resolve => wss.close(resolve));
        else await nativeServer.shutdown();
        await new Promise(resolve => server.close(resolve));
    });
    return 'ws://127.0.0.1:' + server.address().port;
}

async function handshake(base, route, wireKey) {
    const socket = new WebSocket(base + '/' + route + '/VCP_Key=' + wireKey);
    let opened = false;
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { socket.terminate(); reject(Error('handshake timeout')); }, 2000);
        socket.once('open', () => { opened = true; clearTimeout(timer); socket.close(); resolve(); });
        socket.once('error', () => { clearTimeout(timer); resolve(); });
        socket.once('close', () => { clearTimeout(timer); resolve(); });
    });
    if (socket.readyState !== WebSocket.CLOSED) await once(socket, 'close');
    return opened;
}

const legacyKeys = ['synthetic-simple', 'synthetic+a/b=key', 'synthetic%2Fkey', 'synthetic%ZZ'];
for (const key of legacyKeys) test('URL-safe existing key stays compatible with legacy raw server: ' + legacyKeys.indexOf(key), async t => {
    assert.equal(encodeNativeWebSocketKey(key), key);
    const base = await host(t, key, true);
    for (const route of ['VCPlog', 'vcp-distributed-server'])
        assert.equal(await handshake(base, route, encodeNativeWebSocketKey(key)), true);
});

for (const key of [...legacyKeys, 'synthetic?# %2F+/=中文', 'x/../y', 'trailing '])
    test('native server authenticates exact key through both native WS routes: ' + [...legacyKeys, 'synthetic?# %2F+/=中文', 'x/../y', 'trailing '].indexOf(key), async t => {
        const base = await host(t, key);
        for (const route of ['VCPlog', 'vcp-distributed-server']) {
            assert.equal(await handshake(base, route, encodeNativeWebSocketKey(key)), true);
            assert.equal(await handshake(base, route, encodeURIComponent(key)), true);
        }
    });

test('native server does not recursively decode, accept malformed escapes or accept a wrong key', async t => {
    const base = await host(t, 'synthetic/a');
    for (const route of ['VCPlog', 'vcp-distributed-server']) {
        assert.equal(await handshake(base, route, 'synthetic%252Fa'), false);
        assert.equal(await handshake(base, route, 'synthetic%ZZ'), false);
        assert.equal(await handshake(base, route, 'synthetic-wrong'), false);
    }
});
