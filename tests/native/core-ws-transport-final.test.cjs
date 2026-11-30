'use strict';

// R2-FINAL transport gate: real redirect boundary (302/307) and handshake
// interruption recovery for the derived-credential Core WebSocket.
//
// Every connection here is a real TLS transport against an isolated local
// CoreService and a local synthetic redirector. No production credentials are
// used; pairing codes, sessions and tickets are all generated inside the
// per-test fixture. The production desktop client (openCoreWs) and the
// production server upgrade handler run unmodified.
const test = require('node:test');
const assert = require('node:assert/strict');
const tls = require('node:tls');
const fs = require('node:fs');
const https = require('node:https');
const { once } = require('node:events');
const { BOX, CHAT, coreFixture, host, localProvider } = require('./fixtures/coreSingleHarness.cjs');

const openCoreWsModule = CHAT + '/modules/services/coreWsClient.cjs';
const statusModule = CHAT + '/modules/nativeSyncDesktopRuntime/coreConnectionStatus.js';

// Bring up the same real Core + WebSocket hub used by the existing native
// review suite, so the production upgrade handler owns the /core/ws paths.
async function realCore(t) {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    t.after(() => pluginManager.toolApprovalManager.shutdown());
    const hub = require(BOX + '/WebSocketServer');
    const WebSocket = require(BOX + '/node_modules/ws');
    chat.config.webSocketServer = hub;
    pluginManager.setWebSocketServer(hub);
    const f = await coreFixture(t, chat, { jevService: null, modelCatalog: async () => [] });
    hub.initialize(f.server, { coreWsAccess: f.core.remote, vcpKey: 'fixture-only', heartbeatEnabled: false });
    hub.setPluginManager(pluginManager);
    t.after(() => hub.shutdown());
    return { f, hub, WebSocket };
}

// Issue a genuine single-use ticket through the real authenticated REST seam.
async function issueTicket(f, core, channel, paired) {
    const res = await f.request('/core/api/personal/ws-ticket', {
        headers: {
            authorization: 'Bearer ' + paired.token,
            'x-vcp-core-storage-id': core.store.storageId
        },
        body: { channel, deviceName: 'r2-final-transport' }
    });
    assert.equal(res.status, 200, 'ticket endpoint must accept the paired desktop identity');
    const data = await res.json();
    assert.match(data.ticket, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(data.wsPath, channel === 'vcplog' ? '/core/ws/vcplog' : '/core/ws/distributed');
    return data;
}

// A standalone HTTPS redirector that answers the Core WS path with 302/307 and
// records every request it (and its target) observe. Reuses the fixture CA so
// the production client trusts it without weakening any TLS setting.
async function redirector(t, f, statusCode) {
    const targetHits = [];
    const firstHits = [];
    const target = https.createServer({ key: fs.readFileSync(f.keyFile), cert: fs.readFileSync(f.certFile) }, (req, res) => {
        targetHits.push({ url: req.url, ticket: req.headers['x-vcp-ws-ticket'] || null });
        res.writeHead(404).end();
    });
    await new Promise(resolve => target.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => target.close(resolve)));
    const front = https.createServer({ key: fs.readFileSync(f.keyFile), cert: fs.readFileSync(f.certFile) }, (req, res) => {
        firstHits.push({ url: req.url, ticket: req.headers['x-vcp-ws-ticket'] || null });
        res.writeHead(statusCode, { Location: 'https://127.0.0.1:' + target.address().port + '/core/ws/evil' });
        res.end();
    });
    await new Promise(resolve => front.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => front.close(resolve)));
    return {
        origin: 'https://127.0.0.1:' + front.address().port,
        targetHits,
        firstHits
    };
}

// Drive the real production client (openCoreWs) against an arbitrary origin,
// capturing the failure codes it classifies through its own handlers.
async function openProduction(WebSocket, origin, channel, requestFn) {
    const { openCoreWs } = require(openCoreWsModule);
    const reports = [];
    const didOpen = { value: false };
    const socket = await openCoreWs({
        origin,
        channel,
        request: requestFn,
        isCurrent: () => true,
        WebSocket,
        reportFailure: code => reports.push(code)
    });
    socket.once('open', () => { didOpen.value = true; });
    return { socket, reports, didOpen };
}

// Raw TLS upgrade probe. It exercises the server's real upgrade handler while
// controlling exactly what happens on the wire: an abrupt transport cut after
// the request is flushed, a malformed WebSocket handshake, or a reuse attempt.
// A fallback timer guarantees resolution even when a half-close suppresses the
// local 'close' event.
function rawUpgrade(f, { ticket, wsPath, malformed = false, cutAfterFlush = false }) {
    return new Promise((resolve, reject) => {
        const u = new URL(f.endpoint);
        const chunks = [];
        let settled = false;
        const finish = value => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } };
        const timer = setTimeout(() => finish(Buffer.concat(chunks).toString('utf8')), 1500);
        const sock = tls.connect({ host: u.hostname, port: u.port, ca: f.certificate, servername: u.hostname }, () => {
            const lines = [
                'GET ' + wsPath + ' HTTP/1.1',
                'Host: ' + u.host,
                'Origin: ' + f.endpoint,
                'Upgrade: websocket',
                'Connection: Upgrade',
                'X-VCP-WS-Ticket: ' + ticket
            ];
            if (!malformed) lines.push('Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13');
            const payload = lines.join('\r\n') + '\r\n\r\n';
            // Write callback fires once the bytes are handed to the OS, so the
            // server receives the full request and consumes the ticket before we
            // interrupt the handshake with a graceful FIN.
            sock.write(payload, () => { if (cutAfterFlush) sock.end(); });
        });
        sock.on('data', chunk => chunks.push(chunk));
        sock.on('close', () => finish(Buffer.concat(chunks).toString('utf8')));
        sock.on('error', err => {
            if (cutAfterFlush) finish(Buffer.concat(chunks).toString('utf8'));
            else if (!settled) { settled = true; clearTimeout(timer); reject(err); }
        });
    });
}

test('R2 transport: 302 and 307 redirects are refused and never carry the ticket to the target', { timeout: 30000 }, async t => {
    const { f, WebSocket } = await realCore(t);
    const paired = await f.pair('desktop', ['read', 'execute', 'notifications']);

    for (const statusCode of [302, 307]) {
        await t.test('HTTP ' + statusCode + ' stays on the first connection', async () => {
            const r = await redirector(t, f, statusCode);
            const issued = await issueTicket(f, f.core, 'vcplog', paired);
            const requestCalls = [];

            // The genuine production client opens the socket with its hard-coded
            // followRedirects:false and presents the real single-use ticket.
            const { socket, reports, didOpen } = await openProduction(WebSocket, r.origin, 'vcplog', async channel => {
                requestCalls.push(channel);
                return issued;
            });
            await once(socket, 'close').catch(() => {});
            socket.terminate();

            // The client must refuse the redirect and never open a socket. The
            // unmapped 3xx status is classified as a generic, non-paused failure.
            assert.equal(didOpen.value, false, 'no WebSocket may open through a redirect');
            assert.ok(reports.includes('NATIVE_CONNECTION_FAILED'), 'redirect must classify as a generic, recoverable connection failure');
            assert.equal(requestCalls.length, 1, 'exactly one ticket is requested; there is no retry through the redirect');

            // The ticket is presented only to the first (redirecting) origin.
            assert.equal(r.firstHits.length, 1);
            assert.equal(r.firstHits[0].ticket, issued.ticket);
            // Hard evidence: the redirect target never receives a request at all,
            // therefore the bearer-derived ticket header cannot leak to it.
            assert.equal(r.targetHits.length, 0);
        });
    }
});

test('R2 transport: a ticket consumed before the handshake completes cannot be reused', { timeout: 30000 }, async t => {
    const { f } = await realCore(t);
    const paired = await f.pair('desktop', ['read', 'execute', 'notifications']);

    await t.test('abrupt transport cut after consume still invalidates the ticket', async () => {
        const issued = await issueTicket(f, f.core, 'vcplog', paired);
        await rawUpgrade(f, { ticket: issued.ticket, wsPath: issued.wsPath, cutAfterFlush: true });
        await new Promise(resolve => setImmediate(resolve));
        const reuse = await rawUpgrade(f, { ticket: issued.ticket, wsPath: issued.wsPath });
        assert.match(reuse, /^HTTP\/1\.1 410/);
        assert.match(reuse, /WS_TICKET_INVALID/);
    });

    await t.test('protocol-level handshake abort after consume still invalidates the ticket', async () => {
        const issued = await issueTicket(f, f.core, 'vcplog', paired);
        const aborted = await rawUpgrade(f, { ticket: issued.ticket, wsPath: issued.wsPath, malformed: true });
        // The WebSocket server rejects the malformed upgrade with a real 400.
        assert.match(aborted, /^HTTP\/1\.1 400/);
        const reuse = await rawUpgrade(f, { ticket: issued.ticket, wsPath: issued.wsPath });
        assert.match(reuse, /^HTTP\/1\.1 410/);
        assert.match(reuse, /WS_TICKET_INVALID/);
    });
});

test('R2 transport: recovery obtains a fresh ticket and transport failures never raise PAIR_REQUIRED', { timeout: 30000 }, async t => {
    const { f, WebSocket } = await realCore(t);
    const { paused } = require(openCoreWsModule);
    const { createCoreConnectionStatus } = require(statusModule);
    const paired = await f.pair('desktop', ['read', 'execute', 'notifications']);

    await t.test('a consumed ticket fails once, then a new ticket restores the connection', async () => {
        const first = await issueTicket(f, f.core, 'vcplog', paired);
        // Burn the first ticket with a real interrupted upgrade on the server.
        await rawUpgrade(f, { ticket: first.ticket, wsPath: first.wsPath, malformed: true });

        let calls = 0;
        const issuedTickets = [];
        const requestFn = async () => {
            calls += 1;
            if (calls === 1) return first;
            const next = await issueTicket(f, f.core, 'vcplog', paired);
            issuedTickets.push(next);
            return next;
        };

        const failed = await openProduction(WebSocket, f.endpoint, 'vcplog', requestFn);
        await once(failed.socket, 'close').catch(() => {});
        assert.ok(failed.reports.includes('WS_TICKET_INVALID'), 'the consumed ticket is rejected with 410 semantics');
        assert.equal(calls, 1);
        assert.equal(failed.didOpen.value, false);
        failed.socket.terminate();

        const recovered = await openProduction(WebSocket, f.endpoint, 'vcplog', requestFn);
        await once(recovered.socket, 'open');
        recovered.socket.terminate();
        assert.equal(calls, 2, 'recovery requests exactly one fresh ticket; no duplicate issuance loop');
        assert.equal(issuedTickets.length, 1);
        assert.notEqual(issuedTickets[0].ticket, first.ticket, 'recovery uses a distinct newly issued ticket');
    });

    await t.test('temporary transport failures do not enter the pairing barrier or silently downgrade', async () => {
        // The production classifier treats redirects/network/410/429 as recoverable.
        assert.equal(paused('NATIVE_CONNECTION_FAILED'), false);
        assert.equal(paused('WS_TICKET_INVALID'), false);
        assert.equal(paused('WS_TICKET_LIMIT'), false);
        assert.equal(paused('NETWORK_UNAVAILABLE'), false);
        // Only genuine authentication barriers pause the reconnect loop.
        assert.equal(paused('PAIR_REQUIRED'), true);
        assert.equal(paused('CORE_WS_FORBIDDEN'), true);

        // Drive the real connection projection with the exact codes the client
        // reports on a transport interruption.
        const status = createCoreConnectionStatus();
        status.begin({ origin: f.endpoint, workspace: f.workspace, configured: true });
        status.activate(new Set(['read', 'config']));

        const t1 = status.startRequest();
        status.requestFailed(t1, { code: 'WS_TICKET_INVALID' });
        assert.notEqual(status.snapshot().state, 'pair_required');

        const t2 = status.startRequest();
        status.requestFailed(t2, { code: 'NATIVE_CONNECTION_FAILED' });
        assert.notEqual(status.snapshot().state, 'pair_required');

        const t3 = status.startRequest();
        status.requestFailed(t3, { code: 'WS_TICKET_LIMIT' });
        assert.notEqual(status.snapshot().state, 'pair_required');

        // The control case proves the state machine still recognises a real
        // pairing barrier, so the absence above is a transport distinction.
        const t4 = status.startRequest();
        status.requestFailed(t4, { status: 401, code: 'PAIR_REQUIRED' });
        assert.equal(status.snapshot().state, 'pair_required');

        // Fail-closed outage: point the production client at a closed local port.
        // The injected ticket is valid, so only the WS transport fails. There is
        // no legacy VCP_Key fallback and no mislabelled pairing barrier.
        const outage = https.createServer({ key: fs.readFileSync(f.keyFile), cert: fs.readFileSync(f.certFile) }, () => {});
        await new Promise(resolve => outage.listen(0, '127.0.0.1', resolve));
        const deadOrigin = 'https://127.0.0.1:' + outage.address().port;
        await new Promise(resolve => outage.close(resolve));

        const { socket: dead, reports, didOpen } = await openProduction(
            WebSocket, deadOrigin, 'vcplog', async () => issueTicket(f, f.core, 'vcplog', paired)
        );
        await once(dead, 'close').catch(() => {});
        dead.terminate();
        assert.equal(didOpen.value, false, 'an unreachable transport must never open');
        assert.ok(!reports.includes('PAIR_REQUIRED'), 'an outage is never mislabelled as a pairing failure');
        assert.ok(!reports.some(code => paused(code)), 'no recoverable transport failure may pause the reconnect loop');
    });
});
