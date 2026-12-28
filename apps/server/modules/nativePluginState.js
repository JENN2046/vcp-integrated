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
function debugOnly(schema = {}) {
    if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false;
    return Object.entries(schema).every(([key, spec]) => key === 'DebugMode' &&
        (spec === 'boolean' || (spec?.type === 'boolean' &&
            (spec.default === undefined || typeof spec.default === 'boolean') &&
            Object.keys(spec).every(k => ['type', 'default', 'description'].includes(k)))));
}

function inputOnly(source) {
    return Array.isArray(source?.permissions) && !source.permissions.length &&
        !source.requiresAdmin && !source.nativeConversation && !source.hasApiRoutes &&
        source.agentCallable!==false && source.pluginType==='synchronous' &&
        source.communication?.protocol==='stdio' && debugOnly(source.configSchema) &&
        /^[\w-]+$/.test(source.name) && /^(?:python3?|node) [\w-]+\.(?:py|c?js|mjs)$/.test(source.entryPoint?.command);
}

function digest(data) {
    const stable = value => {
        if (Array.isArray(value)) return value.map(stable);
        if (value && typeof value === 'object') {
            return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
        }
        return value;
    };
    return createHash('sha256').update(JSON.stringify(stable(data))).digest('hex');
}

function actionOf({ description, example, ...action }) { return action; }

function legacyContract(manifest, bindInput = false) {
    const { name, pluginType, entryPoint, communication, configSchema, hasApiRoutes, requiresAdmin,
        schedule, scheduledTasks, refreshIntervalCron, capabilities } = manifest;
    const invocationCommands = capabilities?.invocationCommands?.map(actionOf);
    return digest({
        name, pluginType, entryPoint, communication, configSchema, hasApiRoutes, requiresAdmin,
        schedule, scheduledTasks, refreshIntervalCron, invocationCommands,
        ...(bindInput && {inputOnly:true})
    });
}

// Bind transport and actions separately. Inserting a command no longer
// requires guessing an old ordering or enumerating subsets of the manifest.
function inputContract(manifest) {
    const cards = manifest.capabilities?.invocationCommands;
    if (!inputOnly(manifest) || !Array.isArray(cards) || !cards.length) return;
    const names = cards.map(c => c.commandIdentifier || c.command);
    if (names.some(n => typeof n !== 'string' || !n.trim()) || new Set(names).size !== names.length) return;
    const binding = legacyContract({ ...manifest, configSchema: {}, capabilities: {} }, true);
    return ['input-v1', binding, ...cards.map(c => digest(actionOf(c))).sort()].join(':');
}

function contract(manifest) {
    return inputContract(manifest) || legacyContract(manifest);
}

function acceptsInput(manifest, previous) {
    const current = inputContract(manifest);
    if (!current || typeof previous !== 'string') return false;
    const [format, binding, ...actions] = previous.split(':');
    const [version, expected, ...active] = current.split(':');
    const available = new Set(active);
    return format === version && binding === expected && actions.length > 0 &&
        actions.every(hash => available.delete(hash));
}

// The caller verifies both bundled releases and supplies the original
// manifests. Preserve the old digest for rollback. No disk writes here.
function migrateInputState(folder, previousManifest, nextManifest, saved) {
    const mismatch = () => { throw Object.assign(new Error('Native input plugin evidence mismatch.'),
        {code:'NATIVE_PLUGIN_MIGRATION_MISMATCH'}); };
    const oldProof = previousManifest && inputContract(previousManifest);
    const proof = nextManifest && inputContract(nextManifest);
    if (!saved || folder !== saved.name || previousManifest?.name !== folder ||
        nextManifest?.name !== folder || !oldProof || !proof || !acceptsInput(nextManifest,oldProof)) mismatch();
    // The same deployment can be resumed after a state write, including when
    // the target has extra commands which the original did not have.
    if (saved.inputContract?.original === saved.contract && saved.inputContract?.proof === proof)
        return {changed:false,state:saved};
    if (!stateMatchesContract(previousManifest,saved,true)) mismatch();
    if (saved.contract === proof) return {changed:false,state:saved};
    return {changed:true,state:{ ...saved, inputContract:{ original:saved.contract, proof } }};
}

// This identifies an installed service, not a grant to execute its commands.
// Keep the exact prior contract and cardUpdate for hosts that predate this
// binding. Live actions, routing and approvals always use the current release.
function resourceContract(folder, manifest, saved) {
    const { description, infDescription, version, displayName, author, changelog,
        jev, capabilities, ...identity } = manifest;
    const { invocationCommands, ...other } = capabilities || {};
    return 'resource-v1:' + digest({ folder, identity, other,
        contract: saved.contract, cardUpdate: saved.cardUpdate });
}

// An earlier, reviewed pure-input release can vouch for the same exact
// local payload. Command descriptions are not evidence of equivalence.
function inputTree(dir, manifest) {
    const io = require('node:fs');
    const reject = () => { throw Error('Invalid native input release.'); };
    if (!path.isAbsolute(dir) || io.realpathSync(dir) !== dir || path.basename(dir) !== manifest.name) reject();
    const files = [], chunk = Buffer.allocUnsafe(65536);
    let source;
    function scan(folder) {
        const before = io.lstatSync(folder, {bigint:true});
        if (!before.isDirectory() || io.realpathSync(folder) !== folder) reject();
        for (const name of io.readdirSync(folder).sort()) {
            const file = path.join(folder,name), rel = path.relative(dir,file);
            const meta = io.lstatSync(file, {bigint:true});
            if (meta.isDirectory()) {
                files.push([rel,null]);
                scan(file);
                continue;
            }
            if (!meta.isFile() || meta.nlink !== 1n || /[.]env$/i.test(name)) reject();
            const fd = io.openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | constants.O_NONBLOCK);
            try {
                if (rel==='plugin-manifest.json' || rel==='plugin-manifest.json.block') {
                    if (source) reject();
                    source = JSON.parse(io.readFileSync(fd));
                } else {
                    const hash = createHash('sha256');
                    for (let n; (n=io.readSync(fd,chunk))>0;) hash.update(chunk.subarray(0,n));
                    files.push([rel,hash.digest('hex')]);
                }
                const st = io.fstatSync(fd, {bigint:true});
                if (st.dev !== meta.dev || st.ino !== meta.ino || st.ctimeNs !== meta.ctimeNs || st.nlink !== 1n) reject();
            } finally { io.closeSync(fd); }
        }
        const after = io.lstatSync(folder,{bigint:true});
        if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs) reject();
    }
    scan(dir);
    const entry = manifest.entryPoint.command.split(' ')[1];
    // apply() may already have replaced operator-editable help text.
    const comparable = ({description,capabilities,...rest}) => digest({...rest,capabilities:{
        ...capabilities,invocationCommands:capabilities.invocationCommands.map(actionOf)
    }});
    if (!source || comparable(source)!==comparable(manifest) || !files.some(([n,h])=>n===entry && h)) reject();
    return digest(files);
}

function inputReleaseBinding(tree, source, saved, required) {
    const manifest = { ...source, permissions:[] };
    if (!inputContract(manifest) || saved.name!==source.name || saved.resourceContract!==undefined ||
        !(saved.inputContract ? saved.inputContract.original===saved.contract &&
            saved.inputContract.proof?.startsWith('input-v1:') : saved.contract?.startsWith('input-v1:'))) return;
    const cards = manifest.capabilities.invocationCommands;
    if (cards.some(c => c.requiresAdmin || (c.permissions!==undefined &&
        (!Array.isArray(c.permissions) || c.permissions.length)))) return;
    const active = new Set(cards.map(c=>c.commandIdentifier || c.command));
    if (!required.length || !required.every(n=>active.has(n))) return;
    return digest({ identity:resourceContract(source.name,manifest,saved), input:saved.inputContract,
        required, tree });
}

function verifyInputRelease(dir, manifest, saved) {
    try {
        const proof = saved?.inputRelease;
        return !!proof && path.isAbsolute(dir) && path.basename(dir)===manifest.name &&
            typeof proof.tree==='string' && /^[0-9a-f]{64}$/.test(proof.tree) &&
            typeof proof.binding==='string' && Array.isArray(proof.required) &&
            (!Object.hasOwn(manifest,'permissions') ||
                (inputOnly(manifest) && stateMatchesContract(manifest,saved,true))) &&
            proof.binding===inputReleaseBinding(proof.tree,manifest,saved,proof.required);
    } catch { return false; }
}

function attestInputRelease({priorDir,nextDir,priorManifest,nextManifest,saved}) {
    const reject = () => { throw Object.assign(Error('Incompatible native input release.'),
        {code:'NATIVE_PLUGIN_MIGRATION_MISMATCH'}); };
    if (!saved || priorManifest?.name!==nextManifest?.name) reject();
    try {
        // Only the deployment lock protects both trees. Runtime checks bind
        // the installed manifest to the recorded release without scanning disk.
        const prior=saved.inputRelease;
        if (!prior && (!inputContract(priorManifest) || !stateMatchesContract(priorManifest,saved,true) ||
            Object.hasOwn(nextManifest,'permissions'))) reject();
        const required=prior ? prior.required :
            priorManifest.capabilities.invocationCommands.map(c=>c.commandIdentifier || c.command).sort();
        const tree=inputTree(priorDir,priorManifest);
        const binding=inputReleaseBinding(tree,priorManifest,saved,required);
        if (!binding || tree!==inputTree(nextDir,nextManifest) ||
            binding!==inputReleaseBinding(tree,nextManifest,saved,required)) reject();
        // Older releases already included the tree digest in binding.
        if (prior && (prior.binding!==binding || (prior.tree!==undefined && prior.tree!==tree))) reject();
        const result=prior?.tree ? saved : {...saved,inputRelease:{binding,required,tree}};
        if (!verifyInputRelease(priorDir,priorManifest,result) ||
            !verifyInputRelease(nextDir,nextManifest,result)) reject();
        return result;
    } catch { reject(); }
}

// Only a verified pair of bundled releases can establish the original
// identity for a legacy hash. Do not infer historical permissions from it.
function migrateCommandCards(folder, before, after, saved) {
    const reject = () => { throw Object.assign(Error('Incompatible native cards'), {code:'NATIVE_PLUGIN_MIGRATION_MISMATCH'}); };
    if (!saved || !folder || before.name !== saved.name || after.name !== saved.name ||
        saved.inputContract !== undefined || inputOnly(before) || inputOnly(after) ||
        saved.contract?.startsWith('input-v1:') ||
        !stateMatchesContract(before,saved,false,folder)) reject();
    const proof = resourceContract(folder,before,saved);
    if (proof !== resourceContract(folder,after,saved)) reject();
    return saved.resourceContract === proof ? saved : {...saved,resourceContract:proof};
}

// A settings edit must not rebase the minimum supported release. In
// particular, an old host must still see the original hash after a toggle.
function updateSettings(record, patch) {
    const { name, folderName, manifest, managedState } = record;
    if (record.source !== 'core' || !folderName || record.staleState || name !== manifest.name)
        throw Error('Invalid bundled plugin settings target.');
    const saved = managedState || { name, enabled: record.enabled, contract: contract(manifest) };
    // Keep input-v1 and migrated input proofs intact. Editing a description
    // cannot retroactively attest the permissions of a legacy release.
    const bound = inputOnly(manifest) || verifyInputRelease(record.pluginPath,manifest,saved)
        ? saved : migrateCommandCards(folderName,manifest,manifest,saved);
    return { ...bound, ...patch };
}

function stateMatchesContract(manifest, saved, core, folder) {
    const previous = saved.contract;
    if (saved.resourceContract !== undefined) {
        // No fallback to legacyContract on a mismatch: it did not bind
        // permission and host integration fields.
        return !!folder && !inputOnly(manifest) && saved.inputContract === undefined &&
            !previous?.startsWith('input-v1:') && saved.resourceContract === resourceContract(folder,manifest,saved);
    }
    if (saved.inputContract !== undefined) {
        return core && saved.inputContract?.original === previous && acceptsInput(manifest,saved.inputContract.proof);
    }
    if (typeof previous === 'string' && previous.startsWith('input-v1:')) return core && acceptsInput(manifest, previous);
    if (legacyContract(manifest) === previous) return true;
    const update=saved.cardUpdate;
    if (folder && update?.folder===folder && update.original===previous && update.next===contract(manifest)) return true;
    if (inputOnly(manifest)) {
        // R2 attested only plain input-only prefixes. Other older changes
        // require evidence from the previous release.
        const cards = manifest.capabilities?.invocationCommands;
        if (!core || !inputContract(manifest) || Object.keys(manifest.configSchema || {}).length) return false;
        for (let i=cards.length; i>0; i--) {
            if (legacyContract({...manifest,capabilities:{...manifest.capabilities,
                invocationCommands:cards.slice(0,i)}},true)===previous) return true;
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
    const core = record.source === 'core' && record.folderName === record.name && record.name === record.manifest.name;
    const matches = state.inputRelease!==undefined
        ? core && verifyInputRelease(record.pluginPath,record.manifest,state)
        : stateMatchesContract(record.manifest, state, core,
            record.source==='core' && record.name===record.manifest.name ? record.folderName : undefined);
    if (state.name !== record.name || !matches) {
        // A new enabled filename cannot override a disabled choice. When a
        // bound input proof fails, never fall back to running the changed
        // plugin with unrestricted defaults. Other legacy states keep their
        // original manifest behavior and remain marked for review.
        const bound = state.inputRelease !== undefined || state.resourceContract !== undefined || state.inputContract !== undefined || state.contract?.startsWith('input-v1:');
        return { ...record, enabled:record.enabled && state.enabled !== false && !bound, staleState:true };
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

module.exports = { configured, read, write, apply, updateSettings, contract, inputOnly, attestInputRelease, verifyInputRelease, migrateInputState, migrateCommandCards, parseConfig, validConfig, dependencyStatus, isAgentDreamSetting };
