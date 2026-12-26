'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

const failure = code => Object.assign(Error(code), {code});

// The pairing directory can inherit broader ACLs than the signing key.
// Keep the existing DPAPI key location and protect only a new identity directory.
async function windowsDailyProfile(root) {
    const {ownerOnly} = require('@vcp/core-rules/windows-private');
    if (await fs.realpath(root) !== root) throw failure('R3_FINGERPRINT_MISMATCH');
    // Never skip a pin written by an earlier build.
    for (const name of ['enrollment.fingerprint','enrollment.public.json']) {
        try { await fs.lstat(path.join(root,name)); return root; }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const directory = path.join(root,'.vcp-human-client');
    const system = path.join(process.env.SystemRoot,'System32');
    const run = require('node:util').promisify(require('node:child_process').execFile);
    const options = {windowsHide:true,encoding:'utf8'};
    const {stdout} = await run(path.join(system,'whoami.exe'),['/user','/fo','csv','/nh'],options);
    const sid = stdout.match(/S-1-5-21-\d+-\d+-\d+-\d+/)?.[0];
    if (!sid) throw failure('WIN_USER_UNAVAILABLE');
    const created = await fs.mkdir(directory).then(()=>true,error=>{
        if (error.code !== 'EEXIST') throw error;
        return false;
    });
    if (created) await run(path.join(system,'icacls.exe'),[
        directory,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F','*S-1-5-18:(OI)(CI)F'
    ],options);
    if (!ownerOnly(directory)) throw failure('R3_FINGERPRINT_MISMATCH');
    return directory;
}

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
        if (!stat.isFile() || stat.size !== 64 || (process.platform==='win32' ? !require('@vcp/core-rules/windows-private').ownerOnly(file) : stat.uid !== process.getuid() || stat.mode & 0o077) ||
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

// Only a public binding crosses the Mac / server boundary. No launcher's
// local ready file is consulted. The server checks admission independently.
async function exportCloudBinding(profile, cloud, target, fingerprint) {
    const {origin, workspace, storageId, deviceId} = target;
    if (origin !== cloud.origin || workspace !== cloud.workspace || storageId !== cloud.storageId ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(deviceId)) throw failure('CORE_CONNECTION_CHANGED');
    const record = {deviceId,storageId,origin,workspace,ownerId:cloud.ownerId,fingerprint};
    const file = path.join(profile, 'enrollment.public.json');
    await publishFingerprint(profile, fingerprint);
    try {
        await require('../../utils/durableJson').durableJson(file, record, {exclusive:true});
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const existing = await require('../nativeSync/sharedLocal').ownedJson(profile,file);
        if (!require('node:util').isDeepStrictEqual(existing,record)) throw failure('R3_FINGERPRINT_MISMATCH');
    }
    return record;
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

// Validate both credentials before the isolated launcher resumes signed work.
// Exit codes cross the private launcher boundary. No secret or pin leaves Electron.
async function verifyStartupIdentity(profile, origin, safeStorage) {
    const exists = file => fs.lstat(file).then(() => true, error => {
        if (error.code !== 'ENOENT') throw error;
        return false;
    });
    const device = path.join(profile, '.vcp-core', 'device.json');
    if (!safeStorage.isEncryptionAvailable() || (process.platform!=='win32' && safeStorage.getSelectedStorageBackend() !== 'gnome_libsecret'))
        return 21;
    if (await exists(device)) {
        const stat = await fs.lstat(device);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || (process.platform==='win32' ? !require('@vcp/core-rules/windows-private').ownerOnly(device) : stat.uid !== process.getuid() || stat.mode & 0o077) || await fs.realpath(device) !== device) return 21;
        try {
            const saved = JSON.parse(await fs.readFile(device, 'utf8'));
            const token = safeStorage.decryptString(Buffer.from(saved.encrypted, 'base64'));
            if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return 21;
        } catch { return 21; }
    }
    try {
        const client = require('./humanClientIdentity.cjs').createHumanClientIdentity({root: profile, safeStorage});
        const identity = await client.existing(origin);
        const pin = path.join(profile, 'enrollment.fingerprint');
        if (await exists(pin)) {
            if (!identity) return 22;
            await check(pin, identity.fingerprint);
        }
        return 0;
    } catch { return 22; }
}

function recoveryMessage(code) {
    switch (code) {
        case 'volume-unavailable': return '请挂载本实例原数据盘和信任锚盘。';
        case 'volume-mismatch': return '卷来源不匹配。请挂载本实例原先绑定的两块盘。';
        case 'volume-permissions': return '请检查原卷目录的归属和私有权限。';
        case 'anchor-lost': return '找不到原信任锚。请核对原盘及原锚，切勿重新登记。';
        default: return '请核对本机原签署身份、登记版本及隔离密钥环，切勿重新登记。';
    }
}

module.exports = { windowsDailyProfile, exportCloudBinding, prepareEnrollment, desktopIdentity, verifyStartupIdentity, recoveryMessage };
