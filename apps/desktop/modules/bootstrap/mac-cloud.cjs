'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { X509Certificate } = require('node:crypto');

const appId = 'local.vcp.jenn.cloudnext';
const productName = 'VCP Integrated CloudNext';
const title = 'R3 Next 隔离 · 腾讯开发机';
const origin = 'https://127.0.0.1:20156';
const workspace = 'cloudnext';
const ownerId = 'nobao';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function invalid() {
    throw Object.assign(Error('无法核实腾讯开发机隔离配置。请保留原配对和签署身份，核对安装包及专属目录。'),
        {code:'MAC_PROFILE_UNVERIFIED'});
}

// Embed only the public certificate and database identity in the signed bundle.
function binding(storageId, pem) {
    if (!uuid.test(storageId)) invalid();
    const cert = new X509Certificate(pem);
    if (!cert.ca || cert.toString().trim() !== pem.trim()) invalid();
    return Object.freeze({storageId, ca:cert.toString()});
}

function configure(app, input, env = process.env) {
    const {storageId,ca} = binding(input.storageId, input.ca);
    if (app.name !== productName || !app.isPackaged || app.commandLine.hasSwitch('user-data-dir') ||
        env.NODE_TLS_REJECT_UNAUTHORIZED === '0') invalid();
    for (const name of Object.keys(env)) {
        if (name.startsWith('VCPCHAT_') || name === 'JSO_OWNER_SESSION_AUTHORIZATION' ||
            name === 'R3_SIGNING_BLOCKED') delete env[name];
    }
    const base = path.join(app.getPath('appData'), appId);
    const profile = path.join(base, 'profile');
    for (const dir of [base,profile]) {
        try { fs.mkdirSync(dir, {mode:0o700}); }
        catch (e) { if (e.code !== 'EEXIST') throw e; }
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077) invalid();
    }
    const core = path.join(profile,'.vcp-core');
    const stat = file => fs.lstatSync(file,{throwIfNoEntry:false});
    if (stat(core) && !stat(core).isDirectory()) invalid();
    const marker = path.join(core,'profile.json');
    const device = stat(path.join(core,'device.json'));
    const pin = stat(path.join(profile,'enrollment.fingerprint'));
    const exported = stat(path.join(profile,'enrollment.public.json'));
    if (exported && (!exported.isFile() || !pin?.isFile())) invalid();
    if (stat(marker)) {
        if (!stat(marker).isFile() || !device?.isFile()) invalid();
        const old = JSON.parse(fs.readFileSync(marker,'utf8'));
        if (old.remote !== true || old.origin !== origin || old.workspace !== workspace ||
            old.storageId !== storageId) invalid();
    } else if (device || exported || pin) invalid();

    // Finder does not inherit a shell PATH. Keep plugin runtimes scoped to this app.
    const bin = path.join(base, 'python', 'bin');
    if (stat(bin)?.isDirectory()) env.PATH = [bin, env.PATH].filter(Boolean).join(path.delimiter);
    env.VCPCHAT_R3_ISOLATED = '1';
    app.setPath('userData', profile);
    app.setPath('sessionData', profile);
    Object.assign(env, {VCPCHAT_APP_DATA_DIR:profile, VCPCHAT_CORE_REMOTE_ORIGIN:origin,
        VCPCHAT_LOCAL_CORE_WORKSPACE:workspace, VCPCHAT_CORE_EXPECTED_STORAGE_ID:storageId,
        VCPCHAT_REPAIR11:'1'}); // Existing isolated audio and assistant ports, no global listener shortcut.
    const dispatcher = new (require('undici').Agent)({connect:{ca,rejectUnauthorized:true}});
    return Object.freeze({origin, workspace, ownerId, storageId, ca, title, dispatcher});
}

module.exports = {appId,productName,title,origin,workspace,ownerId,binding,configure};
