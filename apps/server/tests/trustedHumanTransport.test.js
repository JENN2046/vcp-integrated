'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const express = require('express');
const { createTrustedHuman, createTrustedHumanRouter } = require('../core/trustedHuman');
const { createHumanClientTransport } = require('../../desktop/modules/services/trustedConversation/humanClientTransport.cjs');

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
    const client = createHumanClientTransport(origin, identity, (url, options) => {
        const target = loopback + new URL(url).pathname;
        if (url.endsWith('/authenticate')) capturedProof = { target, options };
        return fetch(target, options);
    });
    await assert.rejects(client.authenticate(), { code: 'TRUSTED_CLIENT_NOT_ENROLLED' });
    const enrolled = await client.enroll();
    assert.equal(enrolled.client.enrollmentState, 'ENROLLED');
    assert.equal(enrolled.client.productionAdmission, 'DENIED');
    const authenticated = await client.authenticate();
    assert.equal(authenticated.client.clientEnrollmentId, enrolled.client.clientEnrollmentId);
    const replay = await fetch(capturedProof.target, capturedProof.options);
    assert.equal((await replay.json()).error.code, 'PROOF_REPLAYED');
    assert.equal(authority.isHuman({}), false);
    await assert.rejects(client.pendingApprovals(authenticated.session.sessionId), { code: 'TRUSTED_CLIENT_NOT_ADMITTED' });
    await assert.rejects(client.decideApproval(authenticated.session.sessionId, {
        requestId: 'approve-fixture', args: { command: 'read' }, targetDigest: '0'.repeat(64)
    }, 'approve'), { code: 'TRUSTED_APPROVAL_TARGET_INVALID' });
    assert.deepEqual(await client.revoke(authenticated.session.sessionId), { revoked: true });
    await assert.rejects(client.authenticate(), { code: 'SESSION_UNKNOWN' });
    await assert.rejects(client.enroll(), { code: 'TRUSTED_CLIENT_NOT_PROVISIONED' });
});
