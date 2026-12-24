'use strict';

const { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } = require('node:crypto');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { durableJson } = require('../../utils/durableJson');

function identityError(code) {
    return Object.assign(new Error(code), { code });
}

function normalizeOrigin(value) {
    const origin = new URL(value);
    if (origin.protocol !== 'https:' || origin.origin !== value) throw identityError('TRUSTED_CORE_HTTPS_REQUIRED');
    return origin.origin;
}

function createHumanClientIdentity({ root, safeStorage }) {
    const pending = new Map();

    async function readIdentity(file) {
        let handle;
        try {
            handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 ||
                (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
                throw identityError('TRUSTED_CLIENT_IDENTITY_UNSAFE');
            }
            return JSON.parse(await handle.readFile('utf8'));
        } finally {
            await handle.close();
        }
    }

    async function load(origin, onlyExisting = false) {
        if (!safeStorage.isEncryptionAvailable() || safeStorage.getSelectedStorageBackend?.() === 'basic_text') {
            throw identityError('TRUSTED_CLIENT_KEYRING_REQUIRED');
        }
        const directory = path.join(root, '.vcp-human-client');
        if (!onlyExisting) await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
            if (error.code !== 'EEXIST') throw error;
        });
        const stat = await fs.lstat(directory).catch(error => {
            if (onlyExisting && error.code === 'ENOENT') return null;
            throw error;
        });
        if (!stat) return null;
        if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
            throw identityError('TRUSTED_CLIENT_IDENTITY_UNSAFE');
        }
        const file = path.join(directory, createHash('sha256').update(origin).digest('hex') + '.json');
        const saved = await readIdentity(file);
        let privateKey;
        if (saved) {
            if (saved.version !== 1 || saved.origin !== origin || typeof saved.encrypted !== 'string') {
                throw identityError('TRUSTED_CLIENT_IDENTITY_INVALID');
            }
            privateKey = createPrivateKey(safeStorage.decryptString(Buffer.from(saved.encrypted, 'base64')));
            if (privateKey.asymmetricKeyType !== 'ed25519') throw identityError('TRUSTED_CLIENT_IDENTITY_INVALID');
        } else {
            if (onlyExisting) return null;
            ({ privateKey } = generateKeyPairSync('ed25519'));
            const encrypted = safeStorage.encryptString(privateKey.export({ type: 'pkcs8', format: 'pem' }));
            try {
                await durableJson(file, { version: 1, origin, encrypted: encrypted.toString('base64') }, { exclusive: true });
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                return load(origin);
            }
        }
        const spki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
        return Object.freeze({
            publicKeySpki: spki.toString('base64url'),
            fingerprint: createHash('sha256').update(spki).digest('hex'),
            sign: bytes => sign(null, bytes, privateKey).toString('base64url')
        });
    }

    return {
        existing(value) { return load(normalizeOrigin(value), true); },
        prepare(value) {
            const origin = normalizeOrigin(value);
            if (!pending.has(origin)) {
                pending.set(origin, load(origin).finally(() => pending.delete(origin)));
            }
            return pending.get(origin);
        }
    };
}

module.exports = { createHumanClientIdentity };
