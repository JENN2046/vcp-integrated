'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { getCurrentNativeManifest } = require('./nativeManifestAuthority');
const { denied } = require('../core/nativeCapabilityGrants');

// Read the bundled action declaration, never infer safety from verbs,
// tool examples, desktop registrations or model-supplied arguments.
function bindInputActions(plugin, root) {
    if (plugin.pluginSource !== 'core' || plugin.pluginRoot !== root ||
        !plugin.basePath || path.dirname(plugin.basePath) !== root) return;
    const source = getCurrentNativeManifest(plugin);
    if (!source || source.requiresAdmin || source.nativeConversation || source.agentCallable === false ||
        (source.permissions !== undefined && (!Array.isArray(source.permissions) || source.permissions.length))) return;
    const protocol = source.communication?.protocol;
    const entry = source.entryPoint;
    const file = protocol === 'direct' && source.pluginType === 'hybridservice' ? entry?.script :
        protocol === 'stdio' && source.pluginType === 'synchronous' ?
        /^(?:python3?|node) ([\w-]+\.(?:py|c?js|mjs))$/.exec(entry?.command)?.[1] : null;
    if (!file || path.basename(file) !== file) return;
    const cards = source.capabilities?.invocationCommands;
    if (!Array.isArray(cards)) return;
    const reads = cards.filter(c => Array.isArray(c.permissions) && !c.permissions.length &&
        typeof c.command === 'string' && /^[\w-]+$/.test(c.command) &&
        c.invocation?.routeKey === 'command' && c.invocation.injectCommand === true &&
        c.invocation.command === c.command &&
        cards.filter(other => String(other.command).toLowerCase() === c.command.toLowerCase()).length === 1);
    if (!reads.length) return;
    const base = plugin.basePath;
    const filename = path.join(base, file);
    try { if (fs.realpathSync(filename) !== filename) return; } catch { return; }
    const matches = p => p === plugin && p.name === source.name && p.basePath === base &&
        p.pluginRoot === root && p.pluginSource === 'core' && !p.isDistributed && !p.requiresAdmin &&
        p.agentCallable !== false && p.enabled !== false && !p.nativeConversation &&
        p.pluginType === source.pluginType && p.communication?.protocol === protocol &&
        p.entryPoint?.command === entry.command && p.entryPoint?.script === entry.script;
    if (!matches(plugin)) return;
    return {
        matches,
        describeScope: scope => scope.personal ? reads : null,
        assertCoreAuthority(args) {
            if (!matches(plugin) || !args || !Object.hasOwn(args, 'command')) throw denied();
            const card = reads.find(c => c.command === args.command);
            if (!card) throw denied();
            const fields = Array.isArray(card.parameters) ? card.parameters.map(p => p.name) :
                Object.keys(card.parameters?.properties || {});
            for (const [key, value] of Object.entries(args)) {
                if (['command','maid','valet'].includes(key) && typeof value === 'string') continue;
                if (/^(?:command|action|operation|mode)\d*$/i.test(key) || !fields.includes(key)) throw denied();
            }
            const input=JSON.stringify(args);
            return { access: 'read', verifyInput(live) {
                if (!matches(plugin) || JSON.stringify(live)!==input) throw denied();
            } };
        },
        environment: () => ({ PATH: process.env.PATH, LANG:'C.UTF-8', PYTHONDONTWRITEBYTECODE:'1' })
    };
}

module.exports = {bindInputActions};
