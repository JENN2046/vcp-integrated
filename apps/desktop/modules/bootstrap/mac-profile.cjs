'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function invalid() {
    throw Object.assign(new Error('无法确认原有的 VCPChat 配置。请检查原启动入口和设备绑定，不要重新配对。'),
        { code: 'MAC_PROFILE_UNVERIFIED' });
}

// Only the dedicated profile used by the original Mac launcher is eligible.
// Never scan other profiles, move data, or read credential contents.
function desktopProfile({ app, env = process.env, platform = process.platform }) {
    const explicit = env.VCPCHAT_APP_DATA_DIR?.trim();
    if (explicit || platform !== 'darwin' || !app.isPackaged || app.commandLine.hasSwitch('user-data-dir')) {
        return explicit || undefined;
    }
    const base = path.join(app.getPath('appData'), 'VCPChat');
    const profile = path.join(base, 'profile');
    const stat = file => fs.lstatSync(file, { throwIfNoEntry: false });
    const core = path.join(profile, '.vcp-core');
    const marker = path.join(core, 'profile.json');
    const device = path.join(core, 'device.json');
    if (!stat(profile)) return;
    const other = app.getPath('userData');
    if (other !== profile && (stat(path.join(other, '.vcp-core')) || stat(path.join(other, 'settings.json')))) invalid();
    for (const dir of [base, profile, core]) if (!stat(dir)?.isDirectory()) invalid();
    for (const file of [marker, device]) {
        const info = stat(file);
        if (!info?.isFile() || info.nlink !== 1 || !info.size) invalid();
    }
    let binding, url;
    try {
        binding = JSON.parse(fs.readFileSync(marker, 'utf8'));
        url = new URL(binding.origin);
    } catch { invalid(); }
    if (binding.remote !== true || url.protocol !== 'https:' || url.origin !== binding.origin ||
        !/^[a-zA-Z0-9_-]{1,200}$/.test(binding.workspace || '') || !/^[0-9a-f-]{36}$/.test(binding.storageId || '') ||
        env.VCPCHAT_CORE_PAIR_CODE || env.VCPCHAT_CORE_DEVICE_TOKEN ||
        (env.VCPCHAT_CORE_REMOTE_ORIGIN && env.VCPCHAT_CORE_REMOTE_ORIGIN !== binding.origin) ||
        (env.VCPCHAT_LOCAL_CORE_WORKSPACE && env.VCPCHAT_LOCAL_CORE_WORKSPACE !== binding.workspace)) invalid();
    return profile;
}

// A digest of the public binding and file metadata identifies what was approved
// before quit. An updater must not convert a missing binding into a first run.
function profileProof(profile) {
    const core = path.join(profile, '.vcp-core');
    const stamp = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    const root = stamp(profile);
    if (!root?.isDirectory()) invalid();
    const hash = createHash('sha256').update(String(root.dev) + ':' + root.ino);
    const coreInfo = stamp(core);
    if (coreInfo && !coreInfo.isDirectory()) invalid();
    const marker = path.join(core, 'profile.json');
    const device = stamp(path.join(core, 'device.json'));
    const info = stamp(marker);
    if (info) {
        if (!info.isFile() || info.nlink !== 1n) invalid();
        const data = fs.readFileSync(marker);
        if (JSON.parse(data).remote && !device) invalid();
        hash.update(data);
    } else if (device) invalid();
    if (device) {
        if (!device.isFile() || device.nlink !== 1n || !device.size) invalid();
        hash.update([device.dev, device.ino, device.size, device.mtimeNs].join(':'));
    }
    return hash.digest('hex');
}

function resolveDesktopProfile(options) {
    const profile = desktopProfile(options);
    const env = options.env || process.env;
    if ((options.platform || process.platform) === 'darwin' && env.VCPCHAT_UPDATE_PROFILE_PROOF &&
        (!profile || env.VCPCHAT_CORE_PAIR_CODE || env.VCPCHAT_CORE_DEVICE_TOKEN ||
        profileProof(profile) !== env.VCPCHAT_UPDATE_PROFILE_PROOF)) invalid();
    return profile;
}

// Only the timing of this process's update handshake may reach the ready record.
let access;
function keychainTiming(env = process.env) {
    const id = env.VCPCHAT_BOOTSTRAP_OPERATION_ID;
    return id && access?.id === id ? {keychainAccessMs:Math.round(access.ms), keychainAccessCount:access.count} : {};
}

// Keep the synchronous safeStorage prompt distinct from a lost pairing.
// This transient progress signal is never evidence of a successful launch.
function duringKeychainAccess(read, env = process.env, platform = process.platform) {
    const id = env.VCPCHAT_BOOTSTRAP_OPERATION_ID;
    const root = env.VCPCHAT_STATE_DIR;
    if (platform !== 'darwin' || !env.VCPCHAT_UPDATE_PROFILE_PROOF || !root || !path.isAbsolute(root) ||
        !/^mac-(?:upgrade|restore)-[a-z0-9-]{1,80}$/i.test(id)) return read();
    const file = path.join(root, 'keychain-' + id + '.json');
    let published = false;
    try {
        require('./launch-protocol').writeJsonAtomic(file, {
            operationId: id, buildId: env.VCPCHAT_BUILD_ID, pid: process.pid
        });
        published = true;
    } catch { /* Failure to report progress cannot prevent authentication. */ }
    const start = performance.now();
    try { return read(); }
    finally {
        // A later fast access must not hide a wait on the original device key.
        if (access?.id !== id) access = {id, ms:0, count:0};
        access.ms += performance.now() - start;
        access.count++;
        if (published) {
            try { fs.unlinkSync(file); } catch { /* The launch receipt takes precedence. */ }
        }
    }
}

module.exports = { desktopProfile, resolveDesktopProfile, profileProof, duringKeychainAccess, keychainTiming };
