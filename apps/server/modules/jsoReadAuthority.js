'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const native = require('./requestExecutionContext');
const { denied } = require('../core/nativeCapabilityGrants');
const { normalize, commands } = require('../ShootingOperationsPackages/JsoAgentAdapter/readState.cjs');

// Only the operator supplies this binding. Neither plugin overrides nor tool JSON
// may select an endpoint, token, or caller. No credential enters the child env.
function readBinding() {
    let fd;
    try {
        const file = process.env.VCP_JSO_KAKA_BINDING_FILE;
        if (!file || !path.isAbsolute(file) || !process.getuid) throw denied();
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 16384 || stat.nlink !== 1 ||
            ![0, process.getuid()].includes(stat.uid) || (stat.mode & 0o027)) throw denied();
        const config = require('dotenv').parse(fs.readFileSync(fd));
        if (!config.JSO_LOCAL_AGENT_ENDPOINT || config.JSO_CALL_POLICY !== 'read-only' ||
            !/^[\x21-\x7e]{32,4089}$/.test(config.JSO_LOCAL_AGENT_TOKEN || '')) throw denied();
        return config;
    } catch {
        throw Error('JSO_LOCAL_BINDING_INVALID');
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

function bindRead(plugin) {
    const authority = native.currentCoreNativeAuthority();
    const owner = process.env.VCP_JSO_KAKA_OWNER;
    const contract = plugin.nativeConversation;
    if (!native.isCoreTurn() || !native.currentWork() || !native.currentCoreClientKind() || !native.isPrivateOwnerTurn() ||
        !owner || !/^[a-zA-Z0-9_-]{1,200}$/.test(owner) || authority?.agentId !== owner ||
        plugin.isDistributed || plugin.pluginSource === 'external' || contract.allowNativeActions !== false ||
        !Array.isArray(contract.agentCommands) || contract.agentCommands.length !== commands.length ||
        !commands.every((name,i)=>contract.agentCommands[i]===name)) throw denied();
    native.assertToolsAllowed(plugin.name);
    native.assertWorkCurrent();
    native.restrictResultBroadcast();
    const config = readBinding();
    const resources = (config.JSO_RESOURCE_IDS || '').split(',').map(id => id.trim());
    if (resources.some(id => !/^[a-zA-Z0-9_-]{1,160}$/.test(id)) ||
        new Set(resources).size !== resources.length) throw denied();
    authority.beginResourceRead();
    authority.assert('jsoResources', resources);
    // The HTTP callback runs after a stdio handoff; recover the *original* Work fence.
    const check = AsyncLocalStorage.bind(() => {
        native.assertWorkCurrent();
        if (process.env.VCP_JSO_KAKA_OWNER !== owner) throw denied();
        const current = readBinding();
        if (['JSO_LOCAL_AGENT_ENDPOINT','JSO_LOCAL_AGENT_TOKEN','JSO_RESOURCE_IDS','JSO_CALL_POLICY']
            .some(key => current[key] !== config[key])) throw denied();
    });
    let used = false;
    return { config, check, signal: native.currentSignal(), accept(body) {
        if (used || body?.kind !== 'agent') throw denied();
        used = true;
        check();
        return normalize(body.args);
    } };
}
module.exports = { bindRead };
