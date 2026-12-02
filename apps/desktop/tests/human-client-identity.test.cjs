'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createHash, createPublicKey } = require('node:crypto');
const { createHumanClientIdentity } = require('../modules/services/trustedConversation/humanClientIdentity.cjs');

test('desktop identity is scoped to the Core origin and persisted only through the keyring', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-human-identity-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const encryptedValues = new Map();
    const safeStorage = {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptString(value) {
            const token = String(encryptedValues.size + 1);
            encryptedValues.set(token, value);
            return Buffer.from(token);
        },
        decryptString(token) { return encryptedValues.get(token.toString()); }
    };
    const origin = 'https://fixture.example';
    const client = createHumanClientIdentity({ root, safeStorage });
    const first = await client.prepare(origin);
    assert.equal(createPublicKey({ key: Buffer.from(first.publicKeySpki, 'base64url'), type: 'spki', format: 'der' })
        .asymmetricKeyType, 'ed25519');
    const persisted = await createHumanClientIdentity({ root, safeStorage }).prepare(origin);
    assert.equal(persisted.fingerprint, first.fingerprint);
    assert.equal(persisted.publicKeySpki, first.publicKeySpki);
    assert.notEqual((await client.prepare('https://other.example')).fingerprint, first.fingerprint);
    const directory = path.join(root, '.vcp-human-client');
    const file = path.join(directory, createHash('sha256').update(origin).digest('hex') + '.json');
    assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { version: 1, origin, encrypted: 'MQ==' });
    assert.equal((await fs.stat(file)).nlink, 1);
    assert.throws(() => client.prepare('http://fixture.example'), { code: 'TRUSTED_CORE_HTTPS_REQUIRED' });
    const insecure = createHumanClientIdentity({
        root, safeStorage: { ...safeStorage, getSelectedStorageBackend: () => 'basic_text' }
    });
    await assert.rejects(insecure.prepare(origin), { code: 'TRUSTED_CLIENT_KEYRING_REQUIRED' });
});
