'use strict';

// Adapted from lioensky/VCPToolBox 2e751272 modules/nodeToolScope.js.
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
    const delegation = execution.currentDelegation();
    if (delegation?.toolPolicy && !execution.isInlineAssistant() && policy!==delegation.toolPolicy)
        return delegation.toolScope;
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
        if (manifest.agentCallable===false || manifest.enabled===false) { plugins.delete(name); continue; }
        if (name==='TimeGrain' && (!manager.getServiceModule?.(name)?.available?.() || manifest.isDistributed))
            plugins.delete(name);
        if (manifest.isDistributed && bindings && bindings[name] !== manifest.registrationId) plugins.delete(name);
    }

    // Use the actual registration in all three views (brief, catalog, full).
    // Only transform the per-request presentation, never the dispatch manifest.
    if (!session && !delegation) {
        for (const [name, plugin] of plugins) {
            if (plugin.isDistributed && plugin.platform) {
                const platform = ({darwin:'macOS',win32:'Windows',linux:'Linux'})[plugin.platform] || plugin.platform;
                const label = (plugin.displayName || name).replace(/^\[云端\]\s*/, '');
                const view = {...plugin, displayName:'['+platform+'本机] '+label};
                if (name === 'PTYShellExecutor' && platform === 'macOS') {
                    const format = text => typeof text === 'string' ?
                        text.replaceAll('Linux PTY','macOS PTY').replaceAll('Linux Shell','macOS Shell') : text;
                    view.displayName = format(view.displayName);
                    view.description = format(plugin.description);
                    const commands = plugin.capabilities?.invocationCommands;
                    if (Array.isArray(commands)) view.capabilities = {...plugin.capabilities,
                        invocationCommands:commands.map(c=>({...c,description:format(c.description)}))};
                }
                plugins.set(name,view);
            }
        }
        for (const [name, manifest] of plugins) {
            if (manifest.isDistributed) continue;
            const service = manager.getServiceModule?.(name);
            if (!service?.ownerCommands) continue;
            const invocationCommands=service.ownerCommands();
            if (!invocationCommands.length) { plugins.delete(name); continue; }
            plugins.set(name,{...manifest,capabilities:{...manifest.capabilities,invocationCommands}});
        }
        const source = plugins.get('R3Source');
        if (source && !source.isDistributed) {
            const help = manager.getServiceModule?.('R3Source')?.publicHelp?.();
            if (help) plugins.set('R3Source', {...source, ...help});
            else plugins.delete('R3Source');
        }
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
    if (!session && !delegation && execution.ownerProject() && plugins.has('ProjectForge')) {
        for(const [name,help] of [
            ['TopicSponsor','本人当前单聊分享作品用 ReplyToTopic，传 message 和 project_file 工程相对路径，省略 topic_id；即时附原件，静态 SVG 另有 PNG 预览。'],
            ['DailyNote','本人日记 create 可传 project_file 工程图片相对路径，独立保存预览。']
        ]){
            const p=plugins.get(name);
            if(!p || p.isDistributed)continue;
            const commands=p.capabilities?.invocationCommands?.map(c=>name==='TopicSponsor' && c.command!=='ReplyToTopic' ?
                c : {...c,description:help+(c.description||'')});
            if(commands)plugins.set(name,{...p,capabilities:{...p.capabilities,invocationCommands:commands}});
        }
    }
    if (!session && execution.readOnlyNow()) {
        for (const [name, plugin] of plugins) {
            const route = manager.scopedRoute?.(name);
            if (route?.history || (route?.service && !route.stdio)) continue;
            // Documentation stays queryable. Never imply that a help result is permission.
            plugins.set(name,{...plugin,displayName:'[本轮只读，仅说明] '+(plugin.displayName||name),documentationOnly:true});
        }
    }
    const scope = Object.assign(Object.create(manager), {
        sourceServerId: target?.deviceId || 'local', plugins, individualPluginDescriptions: new Map(),
        getPlugin:name=>plugins.get(name),
        processToolCall(name,args,...rest) {
            if(!plugins.has(name)) throw require('../core/nativeCapabilityGrants').denied();
            return manager.processToolCall(name,args,...rest);
        }
    });
    if (session?.ownerAuthority || (delegation?.toolPolicy && policy===delegation.toolPolicy)) {
        // Narrow the native manifests once. Never expose commands omitted by
        // describeScope via the full-text lookup or a desktop registration.
        scope.routes = new Map();
        scope.tools = manager.describeCoreTools(policy, scope);
        // The native compiler gives short, callable signatures for verbose cards.
        // Retain the original command objects for indexed and full ToolQuery.
        if (plugins.has('ToolQuery')) {
            const {compileInfCommand}=require('./manifestContractCompiler');
            for (const tool of scope.tools) {
                if (!Array.isArray(tool.info)) continue;
                tool.info=tool.info.map(card=>{
                    if (!card.example && !card.examples) return card;
                    const cmd=compileInfCommand(plugins.get(tool.name),card);
                    if (!cmd?.signatureLine || (!cmd.parameters.length && card.parameters)) return card;
                    const {routeKey,routeValue,injectCommand,legacyHeaderLabel}=cmd.route;
                    return injectCommand && routeKey ? {[routeKey]:routeValue,description:cmd.signatureLine} :
                        {description:legacyHeaderLabel+' '+cmd.signatureLine};
                });
            }
        }
    }
    scope.buildVCPDescription();
    return scope;
}
module.exports = { createNodeToolScope, pluginsForDevice };
