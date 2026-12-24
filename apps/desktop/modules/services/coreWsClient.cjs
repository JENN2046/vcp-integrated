'use strict';

const { randomUUID } = require('node:crypto');
const PATHS = Object.freeze({ vcplog: '/core/ws/vcplog', distributed: '/core/ws/distributed', browser: '/core/ws/browser' });
const SCOPES = Object.freeze({ vcplog: 'notifications', distributed: 'distributed-node', browser: 'browser-read' });
const fail = code => Object.assign(Error(code), { code });
const statusError = status => ({
    401: 'PAIR_REQUIRED', 403: 'CORE_WS_FORBIDDEN', 404: 'WS_TICKET_UNSUPPORTED',
    405: 'WS_TICKET_UNSUPPORTED', 409: 'CORE_DATABASE_IDENTITY_MISMATCH',
    410: 'WS_TICKET_INVALID', 429: 'WS_TICKET_LIMIT'
})[status] || 'NATIVE_CONNECTION_FAILED';
const closeError = code => ({
    4401: 'PAIR_REQUIRED', 4403: 'CORE_WS_FORBIDDEN', 4408: 'CORE_WS_CONNECTION_REPLACED',
    4409: 'CORE_DATABASE_IDENTITY_MISMATCH'
})[code] || null;
const paused = code => ['PAIR_REQUIRED', 'CORE_WS_FORBIDDEN', 'WS_TICKET_UNSUPPORTED',
    'CORE_DATABASE_IDENTITY_MISMATCH', 'CORE_WS_CONNECTION_CHANGED', 'CORE_WS_CONNECTION_REPLACED',
    'CORE_REMOTE_PAIR_REQUIRED'].includes(code);

function normalizeError(error) {
    if (error?.status) return statusError(error.status);
    if (['PAIR_REQUIRED', 'CORE_WS_FORBIDDEN', 'WS_TICKET_UNSUPPORTED', 'CORE_DATABASE_IDENTITY_MISMATCH',
        'CORE_WS_CONNECTION_CHANGED', 'CORE_WS_CONNECTION_REPLACED', 'CORE_REMOTE_PAIR_REQUIRED',
        'WS_TICKET_INVALID', 'WS_TICKET_LIMIT', 'WS_TICKET_RESPONSE_INVALID', 'NETWORK_UNAVAILABLE'].includes(error?.code)) {
        return error.code;
    }
    return 'NATIVE_CONNECTION_FAILED';
}

// Only the bound main-process service can supply request(). Nothing is handed
// to the renderer, the generic settings owner, or an independent WS origin.
async function openCoreWs({ origin, channel, request, isCurrent, reportFailure = () => {}, WebSocket, maxPayload, ca }) {
    if (!Object.hasOwn(PATHS, channel)) throw fail('WS_TICKET_RESPONSE_INVALID');
    const endpoint = new URL(origin);
    if (endpoint.protocol !== 'https:' || endpoint.origin !== origin) throw fail('WS_TICKET_RESPONSE_INVALID');
    if (!isCurrent()) throw fail('CORE_WS_CONNECTION_CHANGED');
    let data;
    try { data = await request(channel); }
    catch (error) { throw fail(normalizeError(error)); }
    if (!isCurrent()) throw fail('CORE_WS_CONNECTION_CHANGED');
    if (data?.wsPath !== PATHS[channel] || typeof data.ticket !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(data.ticket) || !Number.isFinite(data.expiresInSec) ||
        data.expiresInSec <= 0 || data.expiresInSec > 30) throw fail('WS_TICKET_RESPONSE_INVALID');
    const socket = new WebSocket('wss://' + endpoint.host + PATHS[channel], {
        ...(ca && {ca, rejectUnauthorized:true}),
        headers: { Origin: origin, 'X-VCP-WS-Ticket': data.ticket },
        followRedirects: false, handshakeTimeout: 8000, ...(maxPayload && { maxPayload })
    });
    socket.coreWs = true;
    const classify = code => {
        if (!code) return;
        socket.coreWsError = code;
        if (isCurrent()) reportFailure(code);
    };
    // Do not parse or log a remote error body, request, headers or Error object.
    socket.on('unexpected-response', (request, response) => {
        classify(statusError(response.statusCode));
        response.resume();
        socket.terminate();
    });
    socket.on('close', code => classify(closeError(code)));
    // A consumer attaches its own safe error handler. Also cover the brief
    // interval before it receives the socket and attaches lifecycle listeners.
    socket.on('error', () => {});
    return socket;
}

const approvalInFlight = new WeakMap();
function sendCoreApproval(socket, data, timeoutMs = 5000) {
    const denied = code => ({ success: false, accepted: false, code });
    if (!socket?.coreWs || socket.readyState !== 1) return Promise.resolve(denied('VCPLOG_NOT_CONNECTED'));
    const { requestId, approved, reason } = data?.data || {};
    if (data?.type !== 'tool_approval_response' || typeof requestId !== 'string' || !requestId ||
        requestId.length > 128 || typeof approved !== 'boolean' ||
        (reason !== undefined && (typeof reason !== 'string' || reason.length > 1000))) {
        return Promise.resolve(denied('VCPLOG_MESSAGE_INVALID'));
    }
    let pending = approvalInFlight.get(socket);
    if (!pending) approvalInFlight.set(socket, pending = new Set());
    if (pending.has(requestId)) return Promise.resolve(denied('WS_APPROVAL_BUSY'));
    pending.add(requestId);
    const responseId = randomUUID();
    return new Promise(resolve => {
        let settled = false;
        const finish = result => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            pending.delete(requestId);
            socket.off('message', receive);
            socket.off('close', lost);
            resolve(result);
        };
        const lost = () => finish(denied('WS_APPROVAL_OUTCOME_UNKNOWN'));
        const receive = raw => {
            let frame;
            try { frame = JSON.parse(raw.toString()); } catch { return; }
            if (frame?.type !== 'tool_approval_response_result' || frame.data?.requestId !== requestId || frame.data?.responseId !== responseId) return;
            finish(frame.data.accepted === true ? { success: true, accepted: true }
                : denied(frame.data.code === 'WS_APPROVAL_FORBIDDEN' ? 'WS_APPROVAL_FORBIDDEN' : 'WS_APPROVAL_NOT_ACCEPTED'));
        };
        const timer = setTimeout(lost, timeoutMs);
        timer.unref?.();
        socket.on('message', receive);
        socket.once('close', lost);
        try {
            socket.send(JSON.stringify({ type: 'tool_approval_response', data: {
                requestId, responseId, approved, ...(reason && { reason })
            } }), error => { if (error) lost(); });
        } catch { lost(); }
    });
}

function hasPendingApproval(socket) { return !!approvalInFlight.get(socket)?.size; }

module.exports = { openCoreWs, SCOPES, paused, normalizeError, sendCoreApproval, hasPendingApproval };
