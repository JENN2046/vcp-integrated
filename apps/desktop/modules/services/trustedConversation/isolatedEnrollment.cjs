'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const failure = code => Object.assign(Error(code), {code});

// Only the public fingerprint crosses from the keyring-backed desktop into
// the private launcher. A missing or different trust anchor is never replaced.
async function publishFingerprint(profile, fingerprint) {
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw failure('R3_FINGERPRINT_INVALID');
    const file = path.join(profile, 'enrollment.fingerprint');
    const tmp = file + '.' + randomUUID();
    const handle = await fs.open(tmp, 'wx', 0o600);
    try {
        await handle.writeFile(fingerprint);
        await handle.sync();
        try { await fs.link(tmp, file); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally {
        await handle.close();
        await fs.unlink(tmp);
    }
    await check(file, fingerprint);
}

async function check(file, fingerprint) {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size !== 64 || stat.uid !== process.getuid() || stat.mode & 0o077 ||
            await handle.readFile('utf8') !== fingerprint) throw failure('R3_FINGERPRINT_MISMATCH');
    } finally {
        await handle.close();
    }
}

// Never generate a replacement key when a previously pinned identity is missing.
async function desktopIdentity(profile, client, origin) {
    const pin = path.join(profile, 'enrollment.fingerprint');
    const pinned = await fs.lstat(pin).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    });
    if (!pinned) return client.prepare(origin);
    const identity = await client.existing(origin);
    if (!identity) throw failure('R3_ORIGINAL_IDENTITY_REQUIRED');
    await check(pin, identity.fingerprint);
    return identity;
}

async function prepareEnrollment(profile, fingerprint) {
    await publishFingerprint(profile, fingerprint);
    const ready = path.join(profile, 'enrollment.ready');
    for (let i = 0; i < 80; i++) {
        try { return await check(ready, fingerprint); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        await wait(250);
    }
    throw failure('R3_ENROLLMENT_NOT_READY');
}

module.exports = { prepareEnrollment, desktopIdentity };
