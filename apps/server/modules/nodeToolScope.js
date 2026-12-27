'use strict';

// Adapted from lioensky/VCPToolBox 8484bc25 modules/nodeToolScope.js.
// Integrated binds the authenticated desktop at admission and rechecks its
// registration at dispatch. No caller-supplied node header or second dispatcher.
const path = require('node:path');
const execution = require('./requestExecutionContext');
const { coreHistoryTools } = require('./pluginBridgeRegistry');

function pluginsForDevice(manager, target) {
    if (!target || target.deviceId === 'personal' || !manager.webSocketServer?.getCoreDesktopManifests)
        return manager.plugins;
    const plugins = new Map([...manager.plugins].filter(([, plugin]) => !plugin.isDistributed));
    const remote = manager.webSocketServer.getCoreDesktopManifests(target);
    if (remote) for (const [name, manifest] of remote) {
        if (!plugins.has(name)) plugins.set(name, manifest);
    }
    return plugins;
}

function createNodeToolScope(manager, policy) {
    if (!execution.isCoreTurn()) return manager;
    const session = execution.currentResearch();
    if (session?.ownerAuthority) {
        if (session.ownerAuthority !== execution.currentCoreNativeAuthority())
            throw require('../core/nativeCapabilityGrants').denied();
        if (session.toolScope) return session.toolScope;
        if (!policy?.personal) throw require('../core/nativeCapabilityGrants').denied();
    }
    const target = execution.currentNotificationTarget();
    const bindings = execution.toolBindings();
    const plugins = new Map(pluginsForDevice(manager, target));
    for (const [name, manifest] of plugins) {
        if (name==='TimeGrain' && (!manager.getServiceModule?.(name)?.available?.() || manifest.isDistributed))
            plugins.delete(name);
        if (manifest.isDistributed && bindings && bindings[name] !== manifest.registrationId) plugins.delete(name);
    }

    // Core implements these transports even with the desktop offline.
    const local = [];
    if (execution.currentCoreMemory()) local.push(...coreHistoryTools);
    if (execution.currentCoreSponsor()) local.push('TopicSponsor');
    if (local.length) {
        const desktop = path.resolve(path.dirname(require.resolve('@vcp/native-history-window')), '../../..');
        for (const name of local) {
            const manifest = require(path.join(desktop, 'VCPDistributedServer/Plugin', name, 'plugin-manifest.json'));
            plugins.set(name, manifest);
        }
    }
    const scope = Object.assign(Object.create(manager), {
        sourceServerId: target?.deviceId || 'local', plugins, individualPluginDescriptions: new Map()
    });
    if (session?.ownerAuthority) {
        // Narrow the native manifests once. Never expose commands omitted by
        // describeScope via the full-text lookup or a desktop registration.
        scope.routes = new Map();
        scope.tools = manager.describeCoreTools(policy, scope.routes, plugins);
        const descriptions = new Map(scope.tools.map(tool => [tool.name, tool.info]));
        for (const [name, manifest] of plugins) {
            const info = descriptions.get(name);
            if (!info) { plugins.delete(name); continue; }
            if (info === manifest.capabilities?.invocationCommands) continue;
            const invocationCommands = Array.isArray(info) ? info : [{commandIdentifier:name, description:info}];
            plugins.set(name, {name, displayName:manifest.displayName || name,
                description: invocationCommands.map(c=>c.description).join(' '), capabilities:{invocationCommands}});
        }
    }
    scope.buildVCPDescription();
    return scope;
}
module.exports = { createNodeToolScope, pluginsForDevice };
