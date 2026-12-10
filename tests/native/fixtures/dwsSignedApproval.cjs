'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomBytes, randomUUID, generateKeyPairSync, sign, createHash } = require('node:crypto');
const { BOX } = require('./coreSingleHarness.cjs');

async function executeSignedDwsWrite(t, directory, tool, profile, write, calls) {
    const manager = require(BOX + '/Plugin');
    const native = require(BOX + '/modules/requestExecutionContext');
    const { ApprovalReceiptAuthority, digest } = require(BOX + '/modules/approvalReceiptAuthority');
    const { HumanClientAdmission } = require(BOX + '/modules/humanClientAdmission');
    const { TrustedClientAuthorityStore } = require(BOX + '/modules/trustedClientAuthorityStore');
    const { transcript } = require(BOX + '/modules/humanClientAdmissionCrypto');
    const registryRoot = path.join(directory, 'trust');
    const anchorRoot = path.join(directory, 'anchor');
    for (const root of [registryRoot, anchorRoot]) await fs.mkdir(root, { mode: 0o700 });
    const registry = { version: 1, hostAuthorityId: randomBytes(32).toString('base64url'), epoch: 0, clients: [] };
    await fs.writeFile(path.join(registryRoot, 'authority.json'), JSON.stringify(registry), { mode: 0o600 });
    await fs.writeFile(path.join(anchorRoot, 'anchor.json'), JSON.stringify({
        version: 1, hostAuthorityId: registry.hostAuthorityId, highestCommittedAuthorityEpoch: 0, authorityHeadCommitment: digest(registry)
    }), { mode: 0o600 });
    const store = new TrustedClientAuthorityStore({ registryRoot, anchorRoot, testOnly: true });
    const authority = new ApprovalReceiptAuthority({ testOnly: true });
    const humanIntent = {};
    const admission = new HumanClientAdmission({ authority, store, trustedHostOrigin: 'https://fixture.invalid',
        humanIntentVerifier: event => event.context === humanIntent && event.decision === 'approve' });
    const keys = generateKeyPairSync('ed25519');
    const prove = proof => ({ nonceId: proof.nonceId,
        signature: sign(null, transcript(proof.boundFields).bytes, keys.privateKey).toString('base64url') });
    const enrollment = admission.begin({ protocolVersion: 1,
        publicKeySpki: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
    admission.recordEnrollmentDecision(enrollment.enrollmentId, 'approve', humanIntent);
    const session = admission.claim(enrollment.enrollmentId, prove(enrollment.proof));

    const args = { ...write, command: 'ExecuteConfirmed', requestId: randomUUID() };
    const before = calls.length;
    const config = manager.toolApprovalManager.config;
    const webSocketServer = manager.webSocketServer;
    const abort = new AbortController();
    const unregister = manager.registerTrustedHumanAuthority('dws-isolated-approval', authority);
    t.after(() => {
        abort.abort();
        unregister();
        manager.toolApprovalManager.config = config;
        manager.webSocketServer = webSocketServer;
        manager.plugins.delete('DWS');
        manager.serviceModules.delete('DWS');
        manager.toolApprovalManager.shutdown();
    });
    manager.plugins.set('DWS', { name: 'DWS', pluginType: 'hybridservice', communication: { protocol: 'direct' } });
    manager.serviceModules.set('DWS', { module: { assertCoreAuthority: tool.assertCoreAuthority,
        async processToolCall(input) { return { status: 'success', result: await tool.execute(input) }; } } });
    manager.toolApprovalManager.config = { ...config, enabled: true, approveAll: false };
    let notify;
    const pending = new Promise(resolve => { notify = resolve; });
    manager.webSocketServer = { broadcast(event) { if (event.type === 'tool_approval_request') notify(event.data); } };
    const dispatch = native.runCoreTurn({
        workId: 'isolated-dws-work', workspace: 'dws-isolated-approval', signal: abort.signal,
        observe() {}, fence() {},
        coreNativeAuthority: {
            assert(capability, resource) {
                assert.equal(capability, 'dwsProfiles');
                assert.equal(resource, createHash('sha256').update(profile).digest('hex'));
            },
            assertCurrent() {}
        }
    }, () => manager.processToolCall('DWS', args));
    const event = await Promise.race([pending, dispatch.then(() => { throw Error('DWS dispatched without a signed approval'); })]);
    assert.equal(event.requiresTrustedHumanAuthorization, true);
    const decision = { requestId: event.requestId, decision: 'approve', targetDigest: digest(args) };
    const approve = context => manager.handleSignedHumanApproval('dws-isolated-approval', decision, authority, context);
    assert.equal(await approve({ coreWsBinding: { deviceId: 'ordinary' } }), false);
    assert.equal(calls.length, before);
    const request = { method: 'POST', path: '/fixture/approve', bodyDigest: digest(decision) };
    const context = {};
    const challenge = admission.httpChallenge(session.sessionId, request);
    assert.ok(admission.completeHttpRequest(context, session.sessionId, request, prove(challenge)));
    assert.equal(await approve(context), true);
    const result = await dispatch;
    assert.equal(await approve(context), false);
    assert.equal(calls.length, before + 1);
    admission.revoke(session.sessionId);
    return result;
}

module.exports = { executeSignedDwsWrite };
