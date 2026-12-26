'use strict';

const express = require('express');
const fs = require('node:fs');
const { ApprovalReceiptAuthority, digest } = require('../modules/approvalReceiptAuthority');
const { HumanClientAdmission } = require('../modules/humanClientAdmission');
const { TrustedClientAuthorityStore } = require('../modules/trustedClientAuthorityStore');
const { importPublicKey } = require('../modules/humanClientAdmissionCrypto');

const mountPath = '/human-client';
const publicRoot = '/core/api' + mountPath;
const decisionFields = 'decision,requestId,targetDigest';

function assertTrustedAnchorDevice(anchorRoot, uuid) {
    try {
        const anchor = fs.statSync(anchorRoot);
        const device = fs.statSync('/dev/disk/by-uuid/' + uuid);
        if (anchor.isDirectory() && device.isBlockDevice() && anchor.dev === device.rdev) return;
    } catch {
        // A missing device or inaccessible mount closes the trusted surface.
    }
    throw Object.assign(new Error('TRUSTED_CLIENT_ANCHOR_DEVICE_MISMATCH'),
        { code: 'TRUSTED_CLIENT_ANCHOR_DEVICE_MISMATCH' });
}

function parseApprovalTargets(value) {
    if (value === undefined) return null;
    try {
        const list = JSON.parse(value);
        if (!Array.isArray(list) || list.length > 64 || list.some(pair =>
            !Array.isArray(pair) || pair.length !== 2 || pair.some(part =>
                typeof part !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(part))))
            throw Error();
        const targets = new Set(list.map(pair => JSON.stringify(pair)));
        if (targets.size !== list.length) throw Error();
        return targets;
    } catch {
        throw Error('TRUSTED_APPROVAL_SCOPE_INVALID');
    }
}

function createTrustedHuman({ origin, env, pluginManager, workspace }) {
    const registryRoot = env.VCP_CORE_TRUSTED_CLIENT_REGISTRY;
    const anchorRoot = env.VCP_CORE_TRUSTED_CLIENT_ANCHOR;
    const anchorUuid = env.VCP_CORE_TRUSTED_CLIENT_ANCHOR_UUID;
    const fingerprint = env.VCP_CORE_TRUSTED_CLIENT_ENROLLMENT_FINGERPRINT;
    const approvalTargets = parseApprovalTargets(env.VCP_CORE_TRUSTED_APPROVAL_TARGETS);
    if (!registryRoot && !anchorRoot && !anchorUuid && !fingerprint && !approvalTargets) return null;
    if (!registryRoot || !anchorRoot || !/^[a-f0-9]{64}$/.test(fingerprint || '') ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(anchorUuid || '')) {
        throw new Error('TRUSTED_CLIENT_HOST_CONFIGURATION_INVALID');
    }
    assertTrustedAnchorDevice(anchorRoot, anchorUuid);
    const store = new TrustedClientAuthorityStore({ registryRoot, anchorRoot });
    return createTrustedHumanRouter({ origin, store, fingerprint, pluginManager, workspace, approvalTargets });
}

function createTrustedHumanRouter({ origin, store, fingerprint, pluginManager, workspace, approvalTargets = null, isolatedResearch = false, researchDeviceId, daily = false }) {
    const authority = new ApprovalReceiptAuthority();
    const enrollmentIntents = new WeakSet();
    const admission = new HumanClientAdmission({
        authority, store, trustedHostOrigin: origin,
        httpRoot: publicRoot, isolatedResearch, researchDeviceId, daily,
        humanIntentVerifier: event => enrollmentIntents.delete(event.context)
            && event.context.id === event.exactTarget && event.decision === 'approve'
    });
    const router = express.Router();
    router.use(express.json({ limit: '4kb', strict: true }));
    const requireSignedPath = (req, path) => {
        if (req.method !== 'POST' || req.originalUrl !== publicRoot + path) {
            throw Object.assign(Error(), { code: 'TRUSTED_CLIENT_PATH_MISMATCH' });
        }
    };
    const occupied = () => store.snapshot().clients.some(c => !daily ||
        c.publicKeyFingerprint === fingerprint || (c.r3DeviceId === researchDeviceId && c.enrollmentState === 'ENROLLED'));
    router.post('/enrollments', (req, res) => {
        const key = importPublicKey(req.body?.publicKeySpki);
        if (key.fingerprint !== fingerprint || occupied()) {
            return res.status(403).json({ error: { code: 'TRUSTED_CLIENT_NOT_PROVISIONED' } });
        }
        const enrollment = admission.begin(req.body, fingerprint);
        // The exact key is selected outside the API by the host operator.
        const intent = Object.freeze({ id: enrollment.enrollmentId });
        enrollmentIntents.add(intent);
        admission.recordEnrollmentDecision(enrollment.enrollmentId, 'approve', intent);
        return res.json(enrollment);
    });
    router.post('/enrollments/:id/claim', (req, res) => {
        requireSignedPath(req, '/enrollments/' + req.params.id + '/claim');
        // First claim wins even if competing challenges for the same key
        // were issued. Never silently re-enroll a revoked identity.
        if (occupied()) {
            return res.status(403).json({ error: { code: 'TRUSTED_CLIENT_NOT_PROVISIONED' } });
        }
        const session = admission.claim(req.params.id, req.body);
        return res.json({ session, client: admission.client(session.clientEnrollmentId) });
    });
    router.post('/sessions/challenge', (req, res) => {
        const key = importPublicKey(req.body?.publicKeySpki);
        const client = store.snapshot().clients.find(row => row.publicKeyFingerprint === key.fingerprint);
        if (!client || (daily && (key.fingerprint !== fingerprint || client.r3DeviceId !== researchDeviceId))) return res.status(404).json({ error: { code: 'TRUSTED_CLIENT_NOT_ENROLLED' } });
        return res.json(admission.sessionChallenge(client.clientEnrollmentId));
    });
    router.post('/sessions/authenticate', (req, res) => {
        requireSignedPath(req, '/sessions/authenticate');
        const session = admission.authenticate(req.body?.clientEnrollmentId, req.body?.proof);
        res.json({ session, client: admission.client(session.clientEnrollmentId) });
    });
    router.post('/sessions/:id/revoke-challenge', (req, res) => {
        res.json(admission.nonce(req.params.id, 'self-revoke'));
    });
    router.post('/sessions/:id/revoke', (req, res) => {
        requireSignedPath(req, '/sessions/' + req.params.id + '/revoke');
        admission.selfRevoke(req.params.id, req.body);
        res.json({ revoked: true });
    });
    function rejectRequest(error, _req, res, _next) {
        const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error.code || '') ? error.code : 'TRUSTED_CLIENT_REQUEST_REJECTED';
        res.status(403).json({ error: { code } });
    }
    // The isolated signer can only enroll, authenticate and revoke here.
    // It never gets a general approval or plugin authority.
    if (isolatedResearch || daily) {
        router.use(rejectRequest);
        return { router, mountPath, admission, ...(researchDeviceId && {deviceId:researchDeviceId}) };
    }
    const challengeFor = (operation, payload) => {
        const valid = payload && Object.getPrototypeOf(payload) === Object.prototype && (operation === 'pending'
            ? Object.keys(payload).length === 0
            : operation === 'decision' && Object.keys(payload).sort().join(',') === decisionFields
                && ['approve', 'deny'].includes(payload.decision)
                && /^approve-[A-Za-z0-9-]{1,128}$/.test(payload.requestId || '')
                && /^[a-f0-9]{64}$/.test(payload.targetDigest || ''));
        if (!valid) throw Object.assign(Error(), { code: 'TRUSTED_APPROVAL_TARGET_INVALID' });
        return { method: 'POST', path: publicRoot + '/approvals/' + operation, bodyDigest: digest(payload) };
    };
    const current = () => pluginManager?.pendingWorkApprovals(workspace)
        .map(item => item.data)
        .filter(item => item.requiresTrustedHumanAuthorization === true && (!approvalTargets ||
            approvalTargets.has(JSON.stringify([item.toolName, item.args?.command]))))
        .map(item => ({ ...item, targetDigest: digest(item.args) })) || [];

    router.post('/sessions/:id/approval-challenge', (req, res) => {
        res.json(admission.httpChallenge(req.params.id, challengeFor(req.body?.operation, req.body?.payload)));
    });
    for (const operation of ['pending', 'decision']) {
        router.post('/approvals/' + operation, async (req, res) => {
            requireSignedPath(req, '/approvals/' + operation);
            const { sessionId, proof, payload } = req.body || {};
            if (!admission.completeHttpRequest(req, sessionId, challengeFor(operation, payload), proof)) {
                return res.status(403).json({ error: { code: 'TRUSTED_CLIENT_NOT_ADMITTED' } });
            }
            if (operation === 'pending') {
                return res.json({ requests: current().slice(0, 4).map(({ requestId, toolName, args, targetDigest, approvalTtlMs }) =>
                    ({ requestId, toolName, args, targetDigest, approvalTtlMs })) });
            }
            if ((approvalTargets && !current().some(item => item.requestId === payload.requestId &&
                item.targetDigest === payload.targetDigest))
                || !await pluginManager?.handleSignedHumanApproval(workspace, payload, authority, req)) {
                return res.status(409).json({ error: { code: 'TRUSTED_APPROVAL_NOT_SETTLED' } });
            }
            return res.json({ settled: true, decision: payload.decision, requestId: payload.requestId,
                targetDigest: payload.targetDigest });
        });
    }
    router.use(rejectRequest);
    return { router, mountPath, authority, admission };
}

module.exports = { createTrustedHuman, createTrustedHumanRouter, parseApprovalTargets };
