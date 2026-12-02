'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ApprovalReceiptAuthority, digest } = require('../modules/approvalReceiptAuthority');

test('a signed host receipt still needs a current native business proof to settle', async () => {
    const singleton = require('../Plugin');
    await singleton.toolApprovalManager.shutdown();
    const workspace = 'workspace-fixture';
    const requestId = 'approve-fixture';
    const args = {
        command: 'RequestMutationGrantAuthorization',
        projectId: 'project-fixture', intentId: 'intent-fixture'
    };
    const toolName = 'SUVEIStudio';
    let calls = 0;
    const nativeProof = {
        schemaVersion: 'suvei.mutation.grant.decision.v1', requestId, projectId: args.projectId,
        intentId: args.intentId, revision: 1, requestFingerprint: 'a'.repeat(64),
        proposalState: 'AUTHORIZED'
    };
    let proof;
    let stillAdmitted = true;
    let approved = false;
    const pending = {
        owner: { workspace, workId: 'work-fixture', isCurrent: () => true }, expiresAt: Date.now() + 20000,
        request: { data: { requestId, toolName, args, workId: 'work-fixture' } },
        trustedAuthorization: { requestId, toolName, workId: 'work-fixture', argsDigest: digest(args),
            local: false, projectId: args.projectId, intentId: args.intentId },
        resolve: () => { approved = true; }
    };
    const manager = Object.assign(Object.create(Object.getPrototypeOf(singleton)), {
        toolApprovalManager: singleton.toolApprovalManager,
        pendingApprovals: new Map([[requestId, pending]]),
        trustedHumanAuthorities: new Map(),
        webSocketServer: null, debugMode: false,
        serviceModules: new Map([[toolName, { module: { async verifyMutationGrantDecision() {
            calls++;
            return typeof proof === 'function' ? proof() : proof;
        } } }]])
    });
    const authority = new ApprovalReceiptAuthority();
    const lease = { expiresAt: Date.now() + 20000 };
    authority.setHumanClientAdmission({
        validLease: value => value === lease, productionHuman: () => stillAdmitted
    });
    const request = {};
    authority.bindHttpRequest(request, lease);
    manager.registerTrustedHumanAuthority(workspace, authority);
    const decision = { requestId, targetDigest: digest(args), decision: 'approve' };
    assert.equal(manager.handleCoreDeviceApprovalResponse(workspace, requestId, true), false);
    assert.equal(await manager.handleSignedHumanApproval('different-workspace', decision, authority, request), false);
    assert.equal(await manager.handleSignedHumanApproval(workspace,
        { ...decision, targetDigest: '0'.repeat(64) }, authority, request), false);
    assert.equal(calls, 0);
    assert.equal(await manager.handleSignedHumanApproval(workspace, decision, authority, request), false);
    proof = { ...nativeProof, intentId: 'another-intent' };
    assert.equal(await manager.handleSignedHumanApproval(workspace, decision, authority, request), false);
    proof = () => { stillAdmitted = false; return nativeProof; };
    assert.equal(await manager.handleSignedHumanApproval(workspace, decision, authority, request), false);
    assert.equal(approved, false);
    stillAdmitted = true;
    proof = nativeProof;
    assert.equal(await manager.handleSignedHumanApproval(workspace, decision, authority, request), true);
    assert.equal(approved, true);
    assert.equal(await manager.handleSignedHumanApproval(workspace, decision, authority, request), false);
    assert.equal(calls, 4);
});
