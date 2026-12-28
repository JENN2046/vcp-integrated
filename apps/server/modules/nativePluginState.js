'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { createRequire } = require('node:module');
const dotenv = require('dotenv');

const maxBytes = 256 * 1024;

function configured() {
    return Boolean(process.env.VCP_NATIVE_PLUGIN_STATE_DIR);
}

function statePath(folder) {
    const root = process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    if (!root || !path.isAbsolute(root) || !folder || path.basename(folder) !== folder ||
        folder === '.' || folder === '..') {
        throw new Error('Native plugin state requires a private absolute directory and a local plugin folder.');
    }
    return path.join(root, Buffer.from(folder).toString('base64url') + '.json');
}

async function read(folder) {
    const file = statePath(folder);
    await assertPrivateDirectory(path.dirname(file));
    let handle;
    try {
        handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1 || (process.getuid && stat.uid !== process.getuid()) || stat.size > maxBytes || (process.platform==='win32' ? !require('@vcp/core-rules/windows-private').ownerOnly(file) : (stat.mode & 0o077) !== 0)) {
            throw new Error('Invalid native plugin state file.');
        }
        const state = JSON.parse(await handle.readFile('utf8'));
        if (!state || typeof state !== 'object' || Array.isArray(state) ||
            typeof state.name !== 'string' || typeof state.contract !== 'string' ||
            (state.enabled !== undefined && typeof state.enabled !== 'boolean') ||
            (state.configText !== undefined && typeof state.configText !== 'string') ||
            (state.description !== undefined && typeof state.description !== 'string') ||
            (state.commands !== undefined &&
                (!state.commands || typeof state.commands !== 'object' || Array.isArray(state.commands)))) {
            throw new Error('Invalid native plugin state.');
        }
        return state;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    } finally {
        await handle?.close();
    }
}

async function assertPrivateDirectory(root) {
    const stat = await fs.lstat(root);
    if (!stat.isDirectory() || (process.platform==='win32' ? !require('@vcp/core-rules/windows-private').ownerOnly(root) : (stat.mode & 0o077) !== 0) ||
        (process.getuid && stat.uid !== process.getuid()) || await fs.realpath(root) !== path.resolve(root)) {
        throw new Error('Native plugin state directory must be private.');
    }
}

async function write(folder, state) {
    const file = statePath(folder);
    await assertPrivateDirectory(path.dirname(file));
    if (!state) {
        try { await fs.unlink(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        return;
    }
    const text = JSON.stringify(state) + '\n';
    if (Buffer.byteLength(text) > maxBytes) throw new Error('Native plugin state is too large.');
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        const handle = await fs.open(temporary, 'wx', 0o600);
        try {
            await handle.writeFile(text);
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(temporary, file);
    } finally {
        await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
}

// Classification uses the bundled source manifest, never the mutable display
// card. The loader separately binds its actual file, root, and runtime entry.
function inputOnly(source) {
    return Array.isArray(source?.permissions) && !source.permissions.length &&
        !source.requiresAdmin && !source.nativeConversation && !source.hasApiRoutes &&
        source.agentCallable!==false && source.pluginType==='synchronous' &&
        source.communication?.protocol==='stdio' && !Object.keys(source.configSchema||{}).length &&
        /^[\w-]+$/.test(source.name) && /^(?:python3?|node) [\w-]+\.(?:py|c?js|mjs)$/.test(source.entryPoint?.command);
}

function contract(manifest, bindInput = inputOnly(manifest)) {
    const stable = value => {
        if (Array.isArray(value)) return value.map(stable);
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
        }
        return value;
    };
    const { name, pluginType, entryPoint, communication, configSchema, hasApiRoutes, requiresAdmin,
        schedule, scheduledTasks, refreshIntervalCron, capabilities } = manifest;
    const invocationCommands = capabilities?.invocationCommands?.map(({ description, example, ...action }) => action);
    return createHash('sha256').update(JSON.stringify(stable({
        name, pluginType, entryPoint, communication, configSchema, hasApiRoutes, requiresAdmin,
        schedule, scheduledTasks, refreshIntervalCron, invocationCommands,
        ...(bindInput && {inputOnly:true})
    }))).digest('hex');
}

function stateMatchesContract(manifest, previous, core) {
    if (contract(manifest) === previous) return true;
    if (inputOnly(manifest)) {
        // Legacy digests did not attest permissions. Preserve an exact match
        // but never use a legacy digest to infer permission for added actions.
        if (contract(manifest,false) === previous) return true;
        const cards = manifest.capabilities?.invocationCommands;
        if (!core || !Array.isArray(cards)) return false;
        const names = cards.map(c=>c.commandIdentifier || c.command);
        if (names.some(n=>typeof n!=='string' || !n.trim()) || new Set(names).size!==names.length) return false;
        // New pure-input commands may be appended. Changes to callable
        // structure, old commands, entry, configuration or transport fail.
        for (let i=cards.length-1; i>0; i--) {
            if (contract({...manifest,capabilities:{...manifest.capabilities,
                invocationCommands:cards.slice(0,i)}})===previous) return true;
        }
        return false;
    }
    // Only the scope help text changed. Re-evaluate old settings with the
    // stricter directory guard, without granting any additional roots.
    if (manifest.name === 'ServerFileOperator' && manifest.configSchema?.ALLOWED_DIRECTORIES) {
        const schema = manifest.configSchema;
        const old = { ...schema.ALLOWED_DIRECTORIES, description: '逗号分隔的允许进行文件操作的目录绝对路径列表。留空表示允许所有。' };
        if (contract({ ...manifest, configSchema: { ...schema, ALLOWED_DIRECTORIES: old } }) === previous) return true;
    }
    // DailyNoteManager's archive command only extends the native action
    // catalog. Core still denies it, and HumanTool separately requires an
    // exact action grant. Existing enablement and config remain compatible.
    const commands = manifest.capabilities?.invocationCommands;
    // Only the isolated resolver's read-only catalog entry changed. The
    // workspace binding and per-call native authority remain mandatory.
    if (manifest.name==='ProjectForge' && manifest.entryPoint?.script==='index.cjs' && Array.isArray(commands)) {
        const prior=commands.filter(c=>c.command!=='ListWorkspaces');
        return prior.length===commands.length-1 && previous===contract({
            ...manifest, capabilities:{...manifest.capabilities,invocationCommands:prior}
        });
    }
    if (manifest.name !== 'DailyNoteManager' || !Array.isArray(commands)) return false;
    const beforeArchive = commands.filter(entry => entry.commandIdentifier !== 'archive');
    return beforeArchive.length === commands.length - 1 && contract({
        ...manifest, capabilities: { ...manifest.capabilities, invocationCommands: beforeArchive },
    }) === previous;
}

function apply(record, state) {
    if (!state) return record;
    if (state.name !== record.name || !stateMatchesContract(record.manifest, state.contract, record.source==='core' && record.folderName===record.name)) {
        return { ...record, staleState: true };
    }
    const manifest = { ...record.manifest };
    if (typeof state.description === 'string') manifest.description = state.description;
    if (Array.isArray(manifest.capabilities?.invocationCommands) && state.commands) {
        const invocationCommands = manifest.capabilities.invocationCommands.map(command => {
            const id = command.commandIdentifier || command.command;
            const patch = id && Object.hasOwn(state.commands, id) ? state.commands[id] : null;
            if (!patch || typeof patch !== 'object') return command;
            const next = { ...command };
            if (typeof patch.description === 'string') next.description = patch.description;
            if (patch.example === null) delete next.example;
            else if (typeof patch.example === 'string') next.example = patch.example;
            return next;
        });
        manifest.capabilities = { ...manifest.capabilities, invocationCommands };
    }
    return { ...record, manifest, enabled: state.enabled ?? record.enabled, managedState: state };
}

function isAgentDreamSetting(key, manifest) {
    return manifest?.name === 'AgentDream' &&
        /^DREAM_AGENT_[A-Z0-9_]+_(?:MODEL_ID|CHINESE_NAME|SYSTEM_PROMPT|MAX_OUTPUT_TOKENS|TEMPERATURE)$/.test(key);
}

function allowedSetting(key, schema, manifest) {
    return !/^(?:NODE_OPTIONS|NODE_PATH|PATH|LD_.*|DYLD_.*|PYTHONPATH|PYTHONHOME|VCP_CORE_.*|VCP_LOCAL_TRUST_DIR|VCP_NATIVE_PLUGIN_STATE_DIR|ADMINUSERNAME|ADMINPASSWORD|KEY|VCP_KEY)$/i.test(key)
        && (key === 'DebugMode' || Object.hasOwn(schema, key) || isAgentDreamSetting(key, manifest));
}

function parseConfig(text, manifest) {
    const schema = manifest.configSchema || {};
    const config = Object.fromEntries(Object.entries(dotenv.parse(text))
        .filter(([key]) => allowedSetting(key, schema, manifest)));
    return config;
}

function validConfig(text, manifest) {
    const schema = manifest.configSchema || {};
    return Buffer.byteLength(text) <= maxBytes && Object.keys(dotenv.parse(text))
        .every(key => allowedSetting(key, schema, manifest));
}

async function dependencyStatus(pluginPath) {
    const packagePath = path.join(pluginPath, 'package.json');
    let dependencies;
    try {
        dependencies = Object.keys(JSON.parse(await fs.readFile(packagePath, 'utf8')).dependencies || {});
    } catch (error) {
        if (error.code === 'ENOENT') return { declared: false, missing: [] };
        throw error;
    }
    const pluginRequire = createRequire(packagePath);
    const missing = [];
    for (const name of dependencies) {
        const candidates = pluginRequire.resolve.paths(name) || [];
        const installed = (await Promise.all(candidates.map(async root => {
            try { return (await fs.stat(path.join(root, name, 'package.json'))).isFile(); }
            catch (error) {
                if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
                throw error;
            }
        }))).some(Boolean);
        if (!installed) missing.push(name);
    }
    return { declared: true, missing };
}

module.exports = { configured, read, write, apply, contract, inputOnly, parseConfig, validConfig, dependencyStatus, isAgentDreamSetting };
