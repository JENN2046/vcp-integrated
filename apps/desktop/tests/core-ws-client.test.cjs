'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { openCoreWs, sendCoreApproval, paused } = require('../modules/services/coreWsClient.cjs');
const { connectionConfig } = require('../modules/services/nativeConnections.cjs');

const origin = 'https://fixture.invalid:4433';
const ticket = 'a'.repeat(43);
const grant = channel => ({ wsPath: '/core/ws/' + channel, ticket, expiresInSec: 30 });
class Socket extends EventEmitter {
    constructor(url, options) {
        super(); this.url = url; this.options = options; this.readyState = 1; this.sent = [];
    }
    terminate() { this.readyState = 3; this.emit('close', 1006); }
    send(data, callback) { this.sent.push(JSON.parse(data)); callback(); }
}
const access = extra => ({ origin, channel: 'vcplog', request: async channel => grant(channel), isCurrent: () => true, WebSocket: Socket, ...extra });

test('each channel uses only the fixed same-origin ticket header, no bearer or redirect', async () => {
    for (const channel of ['vcplog', 'distributed', 'browser']) {
        const s = await openCoreWs(access({ channel }));
        assert.equal(s.url, 'wss://fixture.invalid:4433/core/ws/' + channel);
        assert.deepEqual(s.options.headers, { Origin: origin, 'X-VCP-WS-Ticket': ticket });
        assert.equal(s.options.followRedirects, false);
        assert.equal(s.coreWs, true);
    }
});

test('reject cross-origin, malformed tickets, wrong paths and unsupported channels before construction', async () => {
    let created = 0;
    class Unexpected extends Socket { constructor(...args) { super(...args); created++; } }
    for (const patch of [
        { origin: 'http://fixture.invalid' }, { origin: origin + '/path' }, { channel: 'other' },
        { request: async () => ({ ...grant('vcplog'), wsPath: 'wss://other.invalid/core/ws/vcplog' }) },
        { request: async () => grant('distributed') },
        { request: async () => ({ ...grant('vcplog'), ticket: 'wrong' }) },
        { request: async () => ({ ...grant('vcplog'), expiresInSec: 31 }) }
    ]) await assert.rejects(openCoreWs(access({ ...patch, WebSocket: Unexpected })), { code: 'WS_TICKET_RESPONSE_INVALID' });
    assert.equal(created, 0);
});

test('a ticket completing after the device generation changes cannot construct a socket', async () => {
    let current = true, resolve;
    const request = () => new Promise(r => { resolve = r; });
    const opening = openCoreWs(access({ request, isCurrent: () => current }));
    current = false; resolve(grant('vcplog'));
    await assert.rejects(opening, { code: 'CORE_WS_CONNECTION_CHANGED' });
});

test('handshake 401, 403, 409 and unsupported stop retries; expired tickets remain retryable', async () => {
    for (const [status, code, retryPaused] of [[401,'PAIR_REQUIRED',true],[403,'CORE_WS_FORBIDDEN',true],
        [404,'WS_TICKET_UNSUPPORTED',true],[409,'CORE_DATABASE_IDENTITY_MISMATCH',true],[410,'WS_TICKET_INVALID',false],[429,'WS_TICKET_LIMIT',false]]) {
        const reports = [];
        const s = await openCoreWs(access({ reportFailure: code => reports.push(code) }));
        let resumed = false;
        s.emit('unexpected-response', {}, { statusCode: status, resume() { resumed = true; } });
        assert.equal(resumed, true); assert.equal(s.coreWsError, code);
        assert.deepEqual(reports, [code]); assert.equal(paused(code), retryPaused);
    }
});

test('stale sockets cannot publish late authorization failures', async () => {
    let current = true; const reports = [];
    const s = await openCoreWs(access({ isCurrent: () => current, reportFailure: code => reports.push(code) }));
    current = false; s.emit('close', 4401);
    assert.equal(s.coreWsError, 'PAIR_REQUIRED'); assert.deepEqual(reports, []);
});

test('approval requires a matching server acknowledgement and never resends on disconnect', async () => {
    const s = await openCoreWs(access());
    const data = { type: 'tool_approval_response', coreDeviceApproval: true, data: { requestId: 'req-1', approved: true } };
    const outcome = sendCoreApproval(s, data);
    assert.equal(s.sent.length, 1);
    assert.equal(Object.hasOwn(s.sent[0], 'coreDeviceApproval'), false);
    assert.equal((await sendCoreApproval(s, data)).code, 'WS_APPROVAL_BUSY');
    const responseId = s.sent[0].data.responseId;
    assert.match(responseId, /^[0-9a-f-]{36}$/);
    s.emit('message', JSON.stringify({ type: 'tool_approval_response_result', data: { requestId: 'wrong', responseId, accepted: true } }));
    s.emit('message', JSON.stringify({ type: 'tool_approval_response_result', data: { requestId: 'req-1', responseId: 'old-attempt', accepted: true } }));
    s.emit('message', JSON.stringify({ type: 'tool_approval_response_result', data: { requestId: 'req-1', responseId, accepted: false, code: 'WS_APPROVAL_FORBIDDEN' } }));
    assert.equal((await outcome).code, 'WS_APPROVAL_FORBIDDEN');
    const next = sendCoreApproval(s, { ...data, data: { requestId: 'req-2', approved: true } });
    s.terminate();
    assert.equal((await next).code, 'WS_APPROVAL_OUTCOME_UNKNOWN');
    assert.equal(s.sent.length, 2);
});

test('remote profiles default to disabled Core mode, even with pre-existing legacy keys and switches', () => {
    const settings = { vcpLogUrl: 'wss://legacy.invalid', vcpLogKey: 'synthetic-key', enableVcpNotifications: true, enableDistributedServer: true };
    const core = { origin, version: 0, deviceId: 'fixture', openSocket() {} };
    const defaults = connectionConfig(settings, core);
    assert.equal(defaults.mode, 'core'); assert.equal(defaults.notification, false); assert.equal(defaults.distributed, false);
    const selected = connectionConfig({ ...settings, nativeWsAuthMode: 'core' }, core);
    assert.equal(selected.mode, 'core'); assert.equal(selected.configured, false); assert.equal(selected.key, '');
    assert.equal(selected.url, 'wss://fixture.invalid:4433');
    const explicit = connectionConfig({ ...settings, nativeWsAuthMode: 'legacy' }, core);
    assert.equal(explicit.mode, 'legacy'); assert.equal(explicit.url, settings.vcpLogUrl);
});
