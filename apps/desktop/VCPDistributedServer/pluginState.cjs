'use strict';

const fs = require('node:fs/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { durableJson, durableWrite } = require('../modules/utils/durableJson');
const { isDeepStrictEqual } = require('node:util');

const manifestFileName = 'plugin-manifest.json';
const blockedManifestFileName = manifestFileName + '.block';

function safeFolder(folder) {
    if (typeof folder !== 'string' || !folder || folder !== path.basename(folder) ||
        folder === '.' || folder === '..' || /[\\/:\x00-\x1f]/.test(folder)) {
        throw new Error('无效的插件目录名');
    }
    return folder;
}

async function optionalText(file) {
    try { return await fs.readFile(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

let packagedProfileRoot;
function bindPackagedProfile(profileRoot) {
    if (profileRoot && !path.isAbsolute(profileRoot)) throw new Error('插件 Profile 需要绝对路径');
    packagedProfileRoot = profileRoot;
}

function packagedPluginReports(folder) {
    return packagedProfileRoot && path.join(packagedProfileRoot, 'VCPDistributedServer', 'plugin-reports', safeFolder(folder));
}

function profileFile(profileRoot, folder) {
    return path.join(profileRoot, 'VCPDistributedServer', 'plugin-state', safeFolder(folder) + '.json');
}

function optionalTextSync(file) {
    try { return readFileSync(file, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function readReleaseManifestSync(pluginDir) {
    const raw = optionalTextSync(path.join(pluginDir, manifestFileName)) ??
        optionalTextSync(path.join(pluginDir, blockedManifestFileName));
    return raw === undefined ? null : JSON.parse(raw);
}

function profileConfiguration(pluginDir) {
    if (!packagedProfileRoot) return undefined;
    const folder = path.basename(pluginDir);
    const stored = optionalTextSync(profileFile(packagedProfileRoot, folder));
    if (stored === undefined) return undefined;
    const state = JSON.parse(stored);
    const manifest = readReleaseManifestSync(pluginDir);
    if (manifest?.name && state?.name === manifest.name && typeof state.configText === 'string') return state.configText;
    return undefined;
}

function readPluginConfigSync(pluginDir) {
    return profileConfiguration(pluginDir) ?? optionalTextSync(path.join(pluginDir, 'config.env'));
}

function commandId(command) {
    return command.commandIdentifier || command.command;
}

function withMetadata(manifest, state) {
    if (!state?.metadata) return manifest;
    const result = { ...manifest };
    const { description, commands } = state.metadata;
    if (typeof description === 'string') result.description = description;
    const rows = manifest.capabilities?.invocationCommands;
    if (Array.isArray(rows) && commands) {
        result.capabilities = { ...manifest.capabilities, invocationCommands: rows.map(row => {
            const patch = Object.hasOwn(commands, commandId(row)) ? commands[commandId(row)] : null;
            if (!patch) return row;
            return { ...row,
                ...(typeof patch.description === 'string' && { description: patch.description }),
                ...(typeof patch.example === 'string' && { example: patch.example }),
            };
        }) };
    }
    return result;
}

function metadataChanges(manifest, edited) {
    const commands = Object.create(null);
    const metadata = { commands };
    if (typeof edited.description === 'string' && edited.description !== manifest.description) {
        metadata.description = edited.description;
    }
    const originalCommands = manifest.capabilities?.invocationCommands ?? [];
    for (const [index, row] of originalCommands.entries()) {
        const next = edited.capabilities?.invocationCommands?.[index];
        const id = commandId(row);
        if (!next || !id || commandId(next) !== id) continue;
        const patch = {};
        for (const key of ['description', 'example']) {
            if (typeof next[key] === 'string' && next[key] !== row[key]) patch[key] = next[key];
        }
        if (Object.keys(patch).length) commands[id] = patch;
    }
    if (!isDeepStrictEqual(withMetadata(manifest, { metadata }), edited)) {
        throw new Error('已打包插件仅支持编辑说明和命令示例；入口和配置架构随发行提供');
    }
    return metadata;
}

// Keep revision compatibility with the guided editor without adding defaults.
function fileGuide(record, profile, rawState) {
    const source = typeof record.state?.configText === 'string' ? 'profile'
        : record.hasConfigEnv ? 'config.env' : 'missing';
    const text = record.configEnvContent;
    const revision = require('node:crypto').createHash('sha256').update(JSON.stringify([
        profile, source, rawState, record.releaseManifestFileName, record.baseManifest, text
    ])).digest('hex');
    return { source, revision };
}

// Let the installed dotenv parser distinguish assignments from quoted text.
// Rename only tokens in a scratch string so duplicate keys survive parse().
function directoryKeyCount(content) {
    const prefix = 'SCOPE_' + require('node:crypto').randomUUID().replaceAll('-', '') + '_';
    let n = 0;
    const marked = content.replace(/\bALLOWED_DIRECTORIES\b/g, () => prefix + n++);
    return Object.keys(require('dotenv').parse(marked)).filter(key =>
        key.startsWith(prefix) && /^\d+$/.test(key.slice(prefix.length))).length;
}

// All cooperating writers take the same sidecar before reading the revision.
// Busy or abandoned sidecars block the edit. Never reclaim on age alone.
async function withFileEdit(file, action) {
    const lock = file + '.edit.lock';
    const owner = require('node:crypto').randomUUID();
    try { await durableWrite(lock, owner, { exclusive: true }); }
    catch (error) {
        if (error.code === 'EEXIST') throw Object.assign(Error('配置正被占用'), {code:'FILE_EDIT_CONFLICT'});
        throw error;
    }
    try { return await action(); }
    finally {
        if (await optionalText(lock) === owner) await fs.unlink(lock);
    }
}

function checkFileEdit(record, content, revision) {
    if (typeof revision !== 'string' || !record?.guide || record.guide.revision !== revision)
        throw Object.assign(Error('配置已变更，请重新打开核对'), {code:'FILE_EDIT_CONFLICT'});
    if (directoryKeyCount(content) > 1)
        throw Object.assign(Error('目录键重复，请先合并'), {code:'FILE_SCOPE_DUPLICATE'});
    if (record.guide.source === 'missing' &&
        !Object.hasOwn(require('dotenv').parse(content), 'ALLOWED_DIRECTORIES')) {
        throw Object.assign(Error('请明确填写目录，确认不授权请填写 ALLOWED_DIRECTORIES='), {code:'FILE_SCOPE_REQUIRED'});
    }
}

function createPluginState({ pluginRoot = path.join(__dirname, 'Plugin'), profileRoot } = {}) {
    const pending = new Map();

    function stateFile(folder) { return profileFile(profileRoot, folder); }

    async function read(folder) {
        const pluginDir = path.join(pluginRoot, safeFolder(folder));
        const enabledText = await optionalText(path.join(pluginDir, manifestFileName));
        const raw = enabledText ?? await optionalText(path.join(pluginDir, blockedManifestFileName));
        if (raw === undefined) return null;
        let baseManifest = {}, parseError = null;
        try {
            const value = JSON.parse(raw);
            if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Manifest 必须是 JSON 对象');
            baseManifest = value;
        }
        catch (error) { parseError = error.message; }
        const stored = profileRoot && await optionalText(stateFile(folder));
        const parsed = stored ? JSON.parse(stored) : null;
        const state = parsed?.name === baseManifest.name ? parsed : null;

        const enabled = typeof state?.enabled === 'boolean' ? state.enabled : enabledText !== undefined;
        const configText = typeof state?.configText === 'string' ? state.configText : await optionalText(path.join(pluginDir, 'config.env'));
        const manifest = withMetadata(baseManifest, state);
        const record = {
            folderName: folder, pluginDir, baseManifest, state, enabled, manifest, parseError,
            manifestFileName: enabled ? manifestFileName : blockedManifestFileName,
            releaseManifestFileName: enabledText !== undefined ? manifestFileName : blockedManifestFileName,
            hasConfigEnv: configText !== undefined, configEnvContent: configText ?? '',
            rawManifest: state?.metadata ? JSON.stringify(manifest, null, 2) : raw,
            pluginType: manifest.pluginType || 'unknown',
        };
        if (folder === 'FileOperator') record.guide = fileGuide(record, !!profileRoot, stored);
        return record;
    }

    async function update(folder, changes) {
        if (!profileRoot) throw new Error('插件 Profile 未设置');
        safeFolder(folder);
        const commit = async () => {
            const record = await read(folder);
            if (!record || record.parseError || !record.baseManifest?.name) throw new Error('缺少有效的发行清单');
            if (record.baseManifest.name === 'FileOperator' && folder !== 'FileOperator')
                throw Error('插件目录名与清单不一致');
            if (folder === 'FileOperator' && typeof changes.configText === 'string')
                checkFileEdit(record, changes.configText, changes.expectedRevision);
            const next = { ...record.state, name: record.baseManifest.name };
            if (next.enabled === undefined) next.enabled = record.enabled;
            if (next.configText === undefined && record.hasConfigEnv) next.configText = record.configEnvContent;
            if (typeof changes.enabled === 'boolean') next.enabled = changes.enabled;
            if (typeof changes.configText === 'string') next.configText = changes.configText;
            if (changes.manifest) next.metadata = metadataChanges(record.baseManifest, changes.manifest);
            await durableJson(stateFile(folder), next);
        };
        const operation = (pending.get(folder) ?? Promise.resolve()).catch(() => {}).then(() =>
            folder === 'FileOperator' ? withFileEdit(stateFile(folder), commit) : commit());
        pending.set(folder, operation);
        try { await operation; }
        finally { if (pending.get(folder) === operation) pending.delete(folder); }
    }

    async function saveLocalFileConfig(content, revision) {
        if (profileRoot) throw Error('需要通过 Profile 保存');
        const file = path.join(pluginRoot, 'FileOperator', 'config.env');
        await withFileEdit(file, async () => {
            const record = await read('FileOperator');
            checkFileEdit(record, content, revision);
            await durableWrite(file, content, { exclusive: !record.hasConfigEnv });
        });
        return file;
    }
    return { read, update, profileRoot, saveLocalFileConfig };
}

function fileScopeStatus(record, active) {
    if (record.folderName !== 'FileOperator' || record.manifest?.name !== 'FileOperator') return;
    const {fileScope, compareFileScopes} = require('@vcp/core-rules/file-operations');
    const saved = require('dotenv').parse(record.configEnvContent).ALLOWED_DIRECTORIES;
    return compareFileScopes(fileScope(saved ?? (record.hasConfigEnv ? '' : undefined)), active);
}

module.exports = { checkFileEdit, fileScopeStatus, createPluginState, bindPackagedProfile, readPluginConfigSync, readReleaseManifestSync, packagedPluginReports };
