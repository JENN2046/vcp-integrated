'use strict';

const express = require('express');
const { ApprovalReceiptAuthority, digest } = require('../modules/approvalReceiptAuthority');
const { HumanClientAdmission } = require('../modules/humanClientAdmission');
const { TrustedClientAuthorityStore } = require('../modules/trustedClientAuthorityStore');
const { importPublicKey } = require('../modules/humanClientAdmissionCrypto');

const approvalPath = '/core/api/human-client/approvals/';
const decisionFields = 'decision,requestId,targetDigest';

function createTrustedHuman({ origin, env, pluginManager, workspace }) {
    const registryRoot = env.VCP_CORE_TRUSTED_CLIENT_REGISTRY;
    const anchorRoot = env.VCP_CORE_TRUSTED_CLIENT_ANCHOR;
    const fingerprint = env.VCP_CORE_TRUSTED_CLIENT_ENROLLMENT_FINGERPRINT;
    if (!registryRoot && !anchorRoot && !fingerprint) return null;
    if (!registryRoot || !anchorRoot || !/^[a-f0-9]{64}$/.test(fingerprint || '')) {
        throw new Error('TRUSTED_CLIENT_HOST_CONFIGURATION_INVALID');
    }
    const store = new TrustedClientAuthorityStore({ registryRoot, anchorRoot });
    return createTrustedHumanRouter({ origin, store, fingerprint, pluginManager, workspace });
}

function createTrustedHumanRouter({ origin, store, fingerprint, pluginManager, workspace }) {
    const authority = new ApprovalReceiptAuthority();
    const enrollmentIntents = new WeakSet();
    const admission = new HumanClientAdmission({
        authority, store, trustedHostOrigin: origin,
        humanIntentVerifier: event => enrollmentIntents.delete(event.context)
            && event.context.id === event.exactTarget && event.decision === 'approve'
    });
    const router = express.Router();
    router.use(express.json({ limit: '4kb', strict: true }));
    router.post('/enrollments', (req, res) => {
        const key = importPublicKey(req.body?.publicKeySpki);
        if (key.fingerprint !== fingerprint || store.snapshot().clients.length !== 0) {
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
        // First claim wins even if competing challenges for the same key
        // were issued. Never silently re-enroll a revoked identity.
        if (store.snapshot().clients.length !== 0) {
            return res.status(403).json({ error: { code: 'TRUSTED_CLIENT_NOT_PROVISIONED' } });
        }
        const session = admission.claim(req.params.id, req.body);
        return res.json({ session, client: admission.client(session.clientEnrollmentId) });
    });
    router.post('/sessions/challenge', (req, res) => {
        const key = importPublicKey(req.body?.publicKeySpki);
        const client = store.snapshot().clients.find(row => row.publicKeyFingerprint === key.fingerprint);
        if (!client) return res.status(404).json({ error: { code: 'TRUSTED_CLIENT_NOT_ENROLLED' } });
        return res.json(admission.sessionChallenge(client.clientEnrollmentId));
    });
    router.post('/sessions/authenticate', (req, res) => {
        const session = admission.authenticate(req.body?.clientEnrollmentId, req.body?.proof);
        res.json({ session, client: admission.client(session.clientEnrollmentId) });
    });
    router.post('/sessions/:id/revoke-challenge', (req, res) => {
        res.json(admission.nonce(req.params.id, 'self-revoke'));
    });
    router.post('/sessions/:id/revoke', (req, res) => {
        admission.selfRevoke(req.params.id, req.body);
        res.json({ revoked: true });
    });
    const challengeFor = (operation, payload) => {
        const valid = payload && Object.getPrototypeOf(payload) === Object.prototype && (operation === 'pending'
            ? Object.keys(payload).length === 0
            : operation === 'decision' && Object.keys(payload).sort().join(',') === decisionFields
                && ['approve', 'deny'].includes(payload.decision)
                && /^approve-[A-Za-z0-9-]{1,128}$/.test(payload.requestId || '')
                && /^[a-f0-9]{64}$/.test(payload.targetDigest || ''));
        if (!valid) throw Object.assign(Error(), { code: 'TRUSTED_APPROVAL_TARGET_INVALID' });
        return { method: 'POST', path: approvalPath + operation, bodyDigest: digest(payload) };
    };
    const current = () => pluginManager?.pendingWorkApprovals(workspace)
        .map(item => item.data)
        .filter(item => item.requiresTrustedHumanAuthorization === true)
        .map(item => ({ ...item, targetDigest: digest(item.args) })) || [];

    router.post('/sessions/:id/approval-challenge', (req, res) => {
        res.json(admission.httpChallenge(req.params.id, challengeFor(req.body?.operation, req.body?.payload)));
    });
    for (const operation of ['pending', 'decision']) {
        router.post('/approvals/' + operation, async (req, res) => {
            const { sessionId, proof, payload } = req.body || {};
            if (!admission.completeHttpRequest(req, sessionId, challengeFor(operation, payload), proof)) {
                return res.status(403).json({ error: { code: 'TRUSTED_CLIENT_NOT_ADMITTED' } });
            }
            const requests = current();
            if (operation === 'pending') {
                return res.json({ requests: requests.slice(0, 4).map(({ requestId, toolName, args, targetDigest, approvalTtlMs }) =>
                    ({ requestId, toolName, args, targetDigest, approvalTtlMs })) });
            }
            const target = requests.find(item => item.requestId === payload.requestId && item.targetDigest === payload.targetDigest);
            if (!target) return res.status(409).json({ error: { code: 'TRUSTED_APPROVAL_TARGET_CHANGED' } });
            const rule = pluginManager.toolApprovalManager.getApprovalDecision(target.toolName, target.args);
            if (!rule.requiresTrustedHumanAuthorization) {
                return res.status(409).json({ error: { code: 'TRUSTED_APPROVAL_TARGET_CHANGED' } });
            }
            const record = authority.snapshot(target.toolName, target.args, rule, pluginManager.toolApprovalManager.config);
            const intent = authority.attestIntent(record, {
                decision: payload.decision, targetDigest: payload.targetDigest, hostApprovalRequestId: payload.requestId
            }, req);
            const approved = payload.decision === 'approve';
            const execution = {};
            try {
                if (approved) {
                    authority.bindInvocation(authority.approve(record, intent), execution, target.args);
                    authority.verifyAuthorization({
                        toolName: target.toolName, command: target.args.command,
                        requestId: target.args.requestId, payload: target.args
                    }, execution);
                }
                // The existing tool-specific decision verifier remains authoritative
                // over the actual pending action, including resource-side proofs.
                if (!await pluginManager.handleApprovalResponse(payload.requestId, approved)) {
                    return res.status(409).json({ error: { code: 'TRUSTED_APPROVAL_NOT_SETTLED' } });
                }
                return res.json({ settled: true, decision: payload.decision, requestId: payload.requestId,
                    targetDigest: payload.targetDigest });
            } finally {
                authority.finishInvocation(execution);
            }
        });
    }
    router.use((error, _req, res, _next) => {
        const code = /^[A-Z][A-Z0-9_]{1,80}$/.test(error.code || '') ? error.code : 'TRUSTED_CLIENT_REQUEST_REJECTED';
        res.status(403).json({ error: { code } });
    });
    return { router, authority, admission };
}

module.exports = { createTrustedHuman, createTrustedHumanRouter };
