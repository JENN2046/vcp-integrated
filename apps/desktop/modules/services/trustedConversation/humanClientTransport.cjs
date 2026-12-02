'use strict';

const { createHash } = require('node:crypto');

const apiRoot = '/core/api/human-client';
const protocolRoot = '/v1/human-client';
const identifier = /^[A-Za-z0-9_-]{43}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

// ApprovalReceiptAuthority canonicalizes JSON by sorted object keys.
function canonical(value) {
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
    if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
    }
    return JSON.stringify(value);
}

function failure(code) {
    return Object.assign(new Error(code), { code });
}

function createHumanClientTransport(origin, identity, request = fetch) {
    if (new URL(origin).origin !== origin || !origin.startsWith('https://')) throw failure('TRUSTED_CORE_HTTPS_REQUIRED');
    async function post(path, body) {
        const response = await request(origin + apiRoot + path, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            redirect: 'error', cache: 'no-store', credentials: 'omit',
            signal: AbortSignal.timeout(15000), body: JSON.stringify(body)
        });
        const result = await response.json().catch(() => null);
        if (!response.ok || !result) {
            const code = result?.error?.code;
            throw failure(typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : 'TRUSTED_CLIENT_ROUTE_UNAVAILABLE');
        }
        return result;
    }
    function prove(challenge, purpose, path, bindings, body) {
        const nonceId = challenge?.nonceId;
        if (!identifier.test(nonceId || '') || !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= Date.now() ||
            challenge.publicKeyFingerprint !== identity.fingerprint) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
        const fields = {
            protocolVersion: 1, purpose, hostBootId: origin, trustedHostOrigin: origin,
            nonceId, publicKeyFingerprint: identity.fingerprint, method: 'POST',
            path, bodyDigest: hash(canonical(body)), ...bindings
        };
        const digest = hash(canonical(fields));
        if (digest !== challenge.boundFieldDigest || canonical(fields) !== canonical(challenge.boundFields)) {
            throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
        }
        const transcript = Buffer.concat([Buffer.from('VCP-HUMAN-CLIENT\0v1\0' + purpose + '\0', 'ascii'), Buffer.from(digest, 'hex')]);
        return { nonceId, signature: identity.sign(transcript) };
    }
    async function approval(sessionId, operation, payload) {
        if (!identifier.test(sessionId || '')) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
        const path = '/approvals/' + operation;
        const challenge = await post('/sessions/' + sessionId + '/approval-challenge', { operation, payload });
        const proof = prove(challenge, 'http-request', apiRoot + path, { sessionId }, payload);
        return post(path, { sessionId, payload, proof });
    }
    return Object.freeze({
        async enroll() {
            const enrollment = await post('/enrollments', { protocolVersion: 1, publicKeySpki: identity.publicKeySpki });
            const clientEnrollmentId = enrollment.enrollmentId;
            if (!identifier.test(clientEnrollmentId || '')) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
            const path = '/enrollments/' + clientEnrollmentId + '/claim';
            const body = { clientEnrollmentId };
            const proof = prove(enrollment.proof, 'enrollment-claim', protocolRoot + path, body, body);
            return post(path, proof);
        },
        async authenticate() {
            const challenge = await post('/sessions/challenge', { publicKeySpki: identity.publicKeySpki });
            const body = { clientEnrollmentId: challenge.boundFields?.clientEnrollmentId };
            if (!identifier.test(body.clientEnrollmentId || '')) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
            const path = '/sessions/authenticate';
            const proof = prove(challenge, 'session-authenticate', protocolRoot + path, body, body);
            return post(path, { ...body, proof });
        },
        async revoke(sessionId) {
            if (!identifier.test(sessionId || '')) throw failure('TRUSTED_CLIENT_CHALLENGE_INVALID');
            const base = '/sessions/' + sessionId;
            const challenge = await post(base + '/revoke-challenge', {});
            const path = base + '/revoke';
            const body = { sessionId };
            return post(path, prove(challenge, 'self-revoke', protocolRoot + path, body, body));
        },
        async pendingApprovals(sessionId) {
            const reply = await approval(sessionId, 'pending', {});
            if (!Array.isArray(reply.requests) || reply.requests.length > 4) throw failure('TRUSTED_APPROVAL_TARGET_INVALID');
            return reply.requests;
        },
        async decideApproval(sessionId, target, decision) {
            if (!['approve', 'deny'].includes(decision) || !/^approve-[A-Za-z0-9-]{1,128}$/.test(target?.requestId || '')
                || hash(canonical(target.args)) !== target.targetDigest) throw failure('TRUSTED_APPROVAL_TARGET_INVALID');
            const { requestId, targetDigest } = target;
            const receipt = await approval(sessionId, 'decision', { requestId, targetDigest, decision });
            if (receipt.settled !== true || receipt.requestId !== requestId || receipt.targetDigest !== targetDigest ||
                receipt.decision !== decision) throw failure('TRUSTED_APPROVAL_RECEIPT_INVALID');
            return receipt;
        }
    });
}

module.exports = { createHumanClientTransport };
