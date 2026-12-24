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

test('isolated enrollment pins one public fingerprint and checks the launcher acknowledgement', async t => {
    const {prepareEnrollment} = require('../modules/services/trustedConversation/isolatedEnrollment.cjs');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'r3-enroll-'));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    const pin = path.join(root, 'enrollment.fingerprint'), ready = path.join(root, 'enrollment.ready');
    const first = 'a'.repeat(64), second = 'b'.repeat(64);
    await fs.writeFile(ready, first, {mode:0o600});
    await prepareEnrollment(root, first);
    await prepareEnrollment(root, first);
    assert.equal((await fs.stat(pin)).mode & 0o777, 0o600);
    await assert.rejects(prepareEnrollment(root, second), {code:'R3_FINGERPRINT_MISMATCH'});
    assert.equal(await fs.readFile(pin,'utf8'), first);
    await fs.writeFile(ready, second);
    await assert.rejects(prepareEnrollment(root, first), {code:'R3_FINGERPRINT_MISMATCH'});
    await fs.unlink(ready);
    await fs.symlink(pin, ready);
    await assert.rejects(prepareEnrollment(root, first), {code:'ELOOP'});
});

test('reopening a pinned profile never creates another identity if its key is missing', async t => {
    const {desktopIdentity} = require('../modules/services/trustedConversation/isolatedEnrollment.cjs');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'r3-reopen-'));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    const origin = 'https://127.0.0.1:24901', fingerprint = 'c'.repeat(64);
    await fs.writeFile(path.join(root,'enrollment.fingerprint'),fingerprint,{mode:0o600});
    const client = {prepare: () => assert.fail('must not re-key'), existing: async () => null};
    await assert.rejects(desktopIdentity(root,client,origin), {code:'R3_ORIGINAL_IDENTITY_REQUIRED'});
    client.existing = async () => ({fingerprint:'b'.repeat(64)});
    await assert.rejects(desktopIdentity(root,client,origin), {code:'R3_FINGERPRINT_MISMATCH'});
    client.existing = async () => ({fingerprint});
    assert.deepEqual(await desktopIdentity(root,client,origin), {fingerprint});
});

test('cold startup verifies the original device and signing key without preparing a replacement', async t => {
    const {verifyStartupIdentity} = require('../modules/services/trustedConversation/isolatedEnrollment.cjs');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cold3-identity-'));
    t.after(() => fs.rm(root, {recursive:true, force:true}));
    const origin = 'https://127.0.0.1:24901';
    const values = new Map([['device', 'a'.repeat(43)]]);
    const storage = {
        isEncryptionAvailable: () => true,
        getSelectedStorageBackend: () => 'gnome_libsecret',
        encryptString(value) { values.set('key', value); return Buffer.from('key'); },
        decryptString(ciphertext) { return values.get(ciphertext.toString()); }
    };
    const inspect = () => verifyStartupIdentity(root, origin, storage);
    assert.equal(await inspect(), 0);
    assert.deepEqual(await fs.readdir(root), []);
    await fs.mkdir(path.join(root,'.vcp-core'));
    await fs.writeFile(path.join(root,'.vcp-core/device.json'),
        JSON.stringify({encrypted:Buffer.from('device').toString('base64')}),{mode:0o600});
    const identity = await createHumanClientIdentity({root,safeStorage:storage}).prepare(origin);
    storage.encryptString = () => assert.fail('must not re-key');
    const pin = path.join(root,'enrollment.fingerprint');
    await fs.writeFile(pin,identity.fingerprint,{mode:0o600});
    assert.equal(await inspect(), 0);
    assert.equal(await verifyStartupIdentity(root,origin,{...storage,isEncryptionAvailable:()=>false}),21);
    assert.equal(await verifyStartupIdentity(root,origin,{...storage,getSelectedStorageBackend:()=> 'basic_text'}),21);
    await fs.writeFile(pin,'b'.repeat(64));
    assert.equal(await inspect(),22);
    await fs.writeFile(pin,identity.fingerprint);
    const files = path.join(root,'.vcp-human-client');
    await fs.unlink(path.join(files,(await fs.readdir(files))[0]));
    assert.equal(await inspect(),22);
    assert.deepEqual(await fs.readdir(files),[]);
    values.delete('device');
    assert.equal(await inspect(),21);
    assert.equal(await fs.readFile(pin,'utf8'), identity.fingerprint);
});
