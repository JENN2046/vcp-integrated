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

function createNodeToolScope(manager) {
    if (!execution.isCoreTurn()) return manager;
    const target = execution.currentNotificationTarget();
    const bindings = execution.toolBindings();
    const plugins = new Map(pluginsForDevice(manager, target));
    for (const [name, manifest] of plugins) {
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
    scope.buildVCPDescription();
    return scope;
}
module.exports = { createNodeToolScope, pluginsForDevice };
