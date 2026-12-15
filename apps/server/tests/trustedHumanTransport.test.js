'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const fs = require('node:fs');
const express = require('express');
const { createTrustedHuman, createTrustedHumanRouter, parseApprovalTargets } = require('../core/trustedHuman');
const { createHumanClientTransport } = require('../../desktop/modules/services/trustedConversation/humanClientTransport.cjs');

test('trusted approval scope is explicit, exact and fails closed on malformed input', () => {
    assert.equal(parseApprovalTargets(undefined), null);
    assert.deepEqual([...parseApprovalTargets('[]')], []);
    const targets = [['JsoPendingOrder', 'CreatePendingOrder'], ['JsoPendingOrder', 'EditPendingOrder'],
        ['JsoPendingOrder', 'RecordSharedDriveDelivery'], ['JsoPendingOrder', 'CommitExactSchedule']];
    const config = parseApprovalTargets(JSON.stringify(targets));
    for (const target of targets) assert.equal(config.has(JSON.stringify(target)), true);
    for (const target of [['OtherTool','CreatePendingOrder'], ['JsoPendingOrder','CreatePendingOrderExtra'],
        ['JsoPendingOrder','PreviewCalendar'], ['JsoPendingOrder','ReadCalendarRange'],
        ['JsoPendingOrder','PrepareExactSchedule'], ['JsoPendingOrder','ReadExactScheduleReceipt']]) assert.equal(config.has(JSON.stringify(target)), false);
    for (const invalid of ['', 'null', '{}', '["JsoPendingOrder:CreatePendingOrder"]',
        '[["JsoPendingOrder","Create*"]]', JSON.stringify([targets[0], targets[0]])])
        assert.throws(() => parseApprovalTargets(invalid), { message:'TRUSTED_APPROVAL_SCOPE_INVALID' });
    assert.throws(() => createTrustedHuman({ origin:'https://fixture.invalid',
        env:{VCP_CORE_TRUSTED_APPROVAL_TARGETS:JSON.stringify(targets)} }),
        { message:'TRUSTED_CLIENT_HOST_CONFIGURATION_INVALID' });
});

test('production admission requires the mounted block device to match the configured anchor UUID', t => {
    const origin = 'https://desktop.fixture.invalid';
    const uuid = 'b3ffddf1-2a63-4cfb-a7bc-aa295efde852';
    const anchor = '/not-a-production-anchor';
    const env = {
        VCP_CORE_TRUSTED_CLIENT_REGISTRY: '/not-a-production-registry',
        VCP_CORE_TRUSTED_CLIENT_ANCHOR: anchor,
        VCP_CORE_TRUSTED_CLIENT_ENROLLMENT_FINGERPRINT: 'a'.repeat(64)
    };
    assert.throws(() => createTrustedHuman({ origin, env }), /TRUSTED_CLIENT_HOST_CONFIGURATION_INVALID/);
    env.VCP_CORE_TRUSTED_CLIENT_ANCHOR_UUID = uuid;
    let deviceId = 64786;
    const original = fs.statSync;
    t.mock.method(fs, 'statSync', (path, ...options) => {
        if (path === anchor) return { isDirectory: () => true, dev: 64785 };
        if (path === '/dev/disk/by-uuid/' + uuid) {
            if (deviceId === null) throw Object.assign(Error('Missing device'), { code: 'ENOENT' });
            return { isBlockDevice: () => true, rdev: deviceId };
        }
        return original(path, ...options);
    });
    assert.throws(() => createTrustedHuman({ origin, env }), { code: 'TRUSTED_CLIENT_ANCHOR_DEVICE_MISMATCH' });
    deviceId = null;
    assert.throws(() => createTrustedHuman({ origin, env }), { code: 'TRUSTED_CLIENT_ANCHOR_DEVICE_MISMATCH' });
    deviceId = 64785;
    // The UUID check succeeds; the store still independently requires its real, valid pair.
    assert.throws(() => createTrustedHuman({ origin, env }), { code: 'TRUSTED_CLIENT_RECOVERY_LOCKDOWN' });
});

test('trusted desktop registration, authentication, replay rejection and revocation over Core HTTP', async t => {
    const origin = 'https://desktop.fixture.invalid';
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const bytes = publicKey.export({ type: 'spki', format: 'der' });
    const identity = { publicKeySpki: bytes.toString('base64url'),
        fingerprint: createHash('sha256').update(bytes).digest('hex'),
        sign: transcript => sign(null, transcript, privateKey).toString('base64url') };
    const clients = new Map();
    const store = {
        testOnly: false,
        get: id => clients.get(id),
        snapshot: () => ({ clients: [...clients.values()] }),
        add: record => clients.set(record.clientEnrollmentId, record),
        update: (id, fields) => clients.set(id, { ...clients.get(id), ...fields })
    };
    assert.equal(createTrustedHuman({ origin, env: {} }), null);
    const { router, authority } = createTrustedHumanRouter({ origin, store, fingerprint: identity.fingerprint });
    const app = express();
    app.use('/core/api/human-client', router);
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => new Promise(resolve => server.close(resolve)));
    const loopback = 'http://127.0.0.1:' + server.address().port;
    let capturedProof;
    const paths = new Map();
    const client = createHumanClientTransport(origin, identity, (url, options) => {
        const target = loopback + new URL(url).pathname;
        if (url.endsWith('/authenticate')) {
            capturedProof = { target, options };
            return fetch(target + '?alias=1', options).then(async alias => {
                assert.equal((await alias.json()).error.code, 'TRUSTED_CLIENT_PATH_MISMATCH');
                return fetch(target, options);
            });
        }
        return fetch(target, options).then(async response => {
            const body = await response.clone().json();
            const challenge = body.proof || body;
            if (challenge.boundFields) paths.set(challenge.purpose, challenge.boundFields.path);
            return response;
        });
    });
    await assert.rejects(client.authenticate(), { code: 'TRUSTED_CLIENT_NOT_ENROLLED' });
    const enrolled = await client.enroll();
    assert.equal(enrolled.client.enrollmentState, 'ENROLLED');
    assert.equal(enrolled.client.productionAdmission, 'DENIED');
    const authenticated = await client.authenticate();
    assert.equal(authenticated.client.clientEnrollmentId, enrolled.client.clientEnrollmentId);
    assert.equal(paths.get('enrollment-claim'),
        '/core/api/human-client/enrollments/' + enrolled.client.clientEnrollmentId + '/claim');
    assert.equal(paths.get('session-authenticate'), '/core/api/human-client/sessions/authenticate');
    const replay = await fetch(capturedProof.target, capturedProof.options);
    assert.equal((await replay.json()).error.code, 'PROOF_REPLAYED');
    assert.equal(authority.isHuman({}), false);
    await assert.rejects(client.pendingApprovals(authenticated.session.sessionId), { code: 'TRUSTED_CLIENT_NOT_ADMITTED' });
    await assert.rejects(client.decideApproval(authenticated.session.sessionId, {
        requestId: 'approve-fixture', args: { command: 'read' }, targetDigest: '0'.repeat(64)
    }, 'approve'), { code: 'TRUSTED_APPROVAL_TARGET_INVALID' });
    assert.deepEqual(await client.revoke(authenticated.session.sessionId), { revoked: true });
    assert.equal(paths.get('self-revoke'),
        '/core/api/human-client/sessions/' + authenticated.session.sessionId + '/revoke');
    await assert.rejects(client.authenticate(), { code: 'SESSION_UNKNOWN' });
    await assert.rejects(client.enroll(), { code: 'TRUSTED_CLIENT_NOT_PROVISIONED' });
});

test('unconfigured signed transport preserves existing behavior; explicit scopes filter pending and decision', async t => {
    const { digest } = require('../modules/approvalReceiptAuthority');
    const { HumanClientAdmission } = require('../modules/humanClientAdmission');
    // This router unit test represents an already admitted C2 signer, while still
    // running the actual signed HTTP protocol. The public-profile denial is
    // independently tested above. No fixture can mutate any application state.
    const original = HumanClientAdmission.prototype.productionHuman;
    t.mock.method(HumanClientAdmission.prototype, 'productionHuman', function(lease) {
        if (this.validLease(lease)) return true;
        return original.call(this, lease);
    });
    const origin = 'https://scope.fixture.invalid';
    const keys = generateKeyPairSync('ed25519');
    const spki = keys.publicKey.export({ type:'spki', format:'der' });
    const identity = {publicKeySpki:spki.toString('base64url'),
        fingerprint:createHash('sha256').update(spki).digest('hex'),
        sign:bytes=>sign(null,bytes,keys.privateKey).toString('base64url')};
    const actions = [['JsoPendingOrder','CreatePendingOrder'], ['OtherTool','CreatePendingOrder'],
        ['JsoPendingOrder','CreatePendingOrderExtra'], ['JsoPendingOrder','PreviewCalendar']];
    const pending = actions.map(([toolName,command],i)=>({requestId:'approve-scope-'+i,toolName,
        args:{command,operationId:'SYN-'+i}, requiresTrustedHumanAuthorization:true}));
    const allowedScope = parseApprovalTargets(JSON.stringify([actions[0]]));
    for (const [scope, expected] of [[undefined,pending], [parseApprovalTargets('[]'),[]], [allowedScope,pending.slice(0,1)]]) {
        const clients = new Map(), settled = [];
        const store = {testOnly:false,get:id=>clients.get(id),snapshot:()=>({clients:[...clients.values()]}),
            add:record=>clients.set(record.clientEnrollmentId,record)};
        const pluginManager = {pendingWorkApprovals:()=>pending.map(data=>({data})),
            handleSignedHumanApproval(_workspace,decision,authority,req) {
                assert.equal(authority.isHuman(req), true);
                settled.push(decision.requestId);
                return true;
            }};
        const app = express();
        app.use('/core/api/human-client',createTrustedHumanRouter({origin,store,
            fingerprint:identity.fingerprint,pluginManager,workspace:'synthetic',approvalTargets:scope}).router);
        const server = await new Promise(resolve=>{ const listener=app.listen(0,'127.0.0.1',()=>resolve(listener)); });
        try {
            const client=createHumanClientTransport(origin,identity,(url,options)=>
                fetch('http://127.0.0.1:'+server.address().port+new URL(url).pathname,options));
            const {session:{sessionId}}=await client.enroll();
            assert.deepEqual((await client.pendingApprovals(sessionId)).map(row=>row.requestId),expected.map(row=>row.requestId));
            for (const row of pending) {
                const decision=client.decideApproval(sessionId,{...row,targetDigest:digest(row.args)},'deny');
                if(expected.includes(row)) assert.equal((await decision).settled,true);
                else await assert.rejects(decision,{code:'TRUSTED_APPROVAL_NOT_SETTLED'});
            }
            assert.deepEqual(settled,expected.map(row=>row.requestId));
        } finally {
            server.closeAllConnections();
            await new Promise(resolve=>server.close(resolve));
        }
    }
});
