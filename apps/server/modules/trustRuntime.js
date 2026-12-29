'use strict';


const path = require('node:path');
const fs = require('node:fs');
const { createHmac, randomBytes } = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { scanDotenv } = require('./dotenvPatch');
const { CORE_FIELDS, readConfig, readLocalTrust, migrateLocalTrust, verifyAdminAsync, containsVaultCredentials, resolveLocalTrustDirectory } = require('./localTrustVault');
const { referencesVaultDirectory } = require('./protectedToolArgs');

const reserved = new Set(CORE_FIELDS.map(key => key.toLowerCase()));
let vault;
let vaultDirectory;
let humanListener;
let privateJevKey;

// resolveLocalTrustDirectory has already checked the private parent. Read
// from a single descriptor, never through dotenv.config() or process.env.
function readJev(directory, proxyUrl) {
    const file = path.join(directory, 'jev.env');
    let fd;
    try {
        try {
            fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        } catch (error) {
            if (error.code === 'ENOENT') return;
            throw error;
        }
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || st.size > 65536 || fs.realpathSync(file) !== file ||
            (process.platform === 'win32'
                ? !require('@vcp/core-rules/windows-private').ownerOnly(file)
                : st.uid !== process.getuid() || (st.mode & 0o077))) throw Error();
        const { entries } = scanDotenv(fs.readFileSync(fd, 'utf8'));
        const fields = Object.fromEntries(entries.map(({key,value}) => [key,value]));
        if (entries.length !== 4 || Object.keys(fields).length !== 4) throw Error();
        require('./jevClient').bindPrivateJev(fields, proxyUrl);
        return fields.VCP_CORE_JEV_API_KEY;
    } catch {
        throw Object.assign(new Error('Invalid private JEV configuration'), {code:'INVALID_PRIVATE_JEV'});
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}


function trustPaths(root) {
    const configPath = path.join(root, 'config.env');
    const selectors = scanDotenv(readConfig(configPath)).entries.filter(({ key }) => key.toUpperCase() === 'VCP_LOCAL_TRUST_DIR');
    if (selectors.length > 1) throw new Error('Duplicate VCP_LOCAL_TRUST_DIR in config.env');
    const vaultDir = selectors.length ? selectors[0].value : process.env.VCP_LOCAL_TRUST_DIR;
    return { vaultDir, configPath };
}

function bootstrapTrust(root) {
    if (vault) throw new Error('Local trust runtime already initialized');
    const paths = trustPaths(root);
    const trusted = migrateLocalTrust(paths);
    const settings = scanDotenv(readConfig(paths.configPath)).entries;
    humanListener = readHumanListener(settings);
    vaultDirectory = resolveLocalTrustDirectory(paths);
    privateJevKey = readJev(vaultDirectory, process.env.JEV_PROXY_URL ??
        settings.find(e => e.key === 'JEV_PROXY_URL')?.value);
    loadOrdinaryEnv(settings);
    for (const key of Object.keys(process.env)) {
        if (isReservedEnv(key)) delete process.env[key];
    }
    vault = trusted;
}

function loadTrustForMaintenance(root) {
    if (vault) return;
    const paths = trustPaths(root);
    const trusted = readLocalTrust(paths);
    loadOrdinaryEnv(scanDotenv(readConfig(paths.configPath)).entries);
    vaultDirectory = resolveLocalTrustDirectory(paths);
    for (const key of Object.keys(process.env)) {
        if (isReservedEnv(key)) delete process.env[key];
    }
    vault = trusted;
}

function readHumanListener(entries) {
    const keys = ['HUMAN_TOOL_PORT', 'HUMAN_TOOL_TLS_KEY_PATH', 'HUMAN_TOOL_TLS_CERT_PATH'];
    const configured = new Map(entries.map(({ key, value }) => [key, value]));
    return Object.freeze(Object.fromEntries(keys.map(key => [key, process.env[key] ?? configured.get(key)])));
}

function loadOrdinaryEnv(entries) {
    // No core values are loaded even during maintenance.
    for (const { key, value } of entries) {
        if (reserved.has(key.toLowerCase())) throw new Error('Legacy core setting appeared after migration');
        if (isReservedEnv(key)) continue;
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (!Object.hasOwn(process.env, key)) process.env[key] = value;
    }
}

function isReservedEnv(key) {
    return (privateJevKey !== undefined && /^(?:VCP_CORE_)?JEV_(?:API_KEY|PROVIDER|URL|API_URL|MODEL|PROXY_URL)$/i.test(key)) ||
        reserved.has(key.toLowerCase()) || /^(?:HUMAN_TOOL_|VCP_LOCAL_TRUST_|VCP_PLUGIN_CALLBACK_TOKEN$)/i.test(key);
}

function upstream() { return Object.freeze({ apiUrl: vault ? vault.API_URL : process.env.API_URL, apiKey: vault ? vault.API_Key : process.env.API_Key }); }
function apiKey() { return vault ? vault.Key : process.env.Key; }
function websocketKey() { return vault ? vault.VCP_Key : process.env.VCP_Key; }
const ADMIN_CHECK_LIMIT = 4;
const ADMIN_CHECK_CACHE_MS = 30_000;
const adminCheckKey = randomBytes(32);
const pendingAdminChecks = new Map();
let lastVerifiedAdmin;
async function checkAdmin(username, password) {
    // null means the verifier is unavailable, not that the credentials failed.
    if (!vault) return null;
    if (username !== vault.AdminUsername || typeof password !== 'string' || Buffer.byteLength(password) > 4096) return false;

    // The vault has one administrator. Keep only a process-keyed fingerprint,
    // never the plaintext credential, and never cache failed verifications.
    const fingerprint = createHmac('sha256', adminCheckKey).update(password, 'utf16le').digest('hex');
    if (lastVerifiedAdmin && performance.now() >= lastVerifiedAdmin.expiresAt) lastVerifiedAdmin = undefined;
    if (lastVerifiedAdmin?.fingerprint === fingerprint) return true;

    const existing = pendingAdminChecks.get(fingerprint);
    if (existing) return existing;
    if (pendingAdminChecks.size >= ADMIN_CHECK_LIMIT) return null;

    const pending = verifyAdminAsync(vault, username, password);
    pendingAdminChecks.set(fingerprint, pending);
    try {
        const verified = await pending;
        if (verified) lastVerifiedAdmin = { fingerprint, expiresAt: performance.now() + ADMIN_CHECK_CACHE_MS };
        return verified;
    } finally {
        pendingAdminChecks.delete(fingerprint);
    }
}

function humanToolConfig() { return vault?.humanTool; }
function containsVaultMarker(value) {
    return containsVaultCredentials(vault, value) || (privateJevKey !== undefined &&
        require('./toolResultPrivacyGuard').containsProtectedCredentials(value,[privateJevKey]));
}
function shellInputReferencesVaultDirectory(toolName, input) {
    return referencesVaultDirectory(toolName, input, vaultDirectory);
}

module.exports = { hasPrivateJev: () => privateJevKey !== undefined, humanListenerConfig: () => humanListener, isReservedEnv, trustPaths, bootstrapTrust, loadTrustForMaintenance, upstream, apiKey, websocketKey, checkAdmin, humanToolConfig, containsVaultMarker, shellInputReferencesVaultDirectory };
