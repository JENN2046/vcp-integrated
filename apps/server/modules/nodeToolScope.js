'use strict';

// Adapted from lioensky/VCPToolBox 0b1cf7e4 modules/nodeToolScope.js.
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
    const registrations = new Map(pluginsForDevice(manager, target));
    const plugins = new Map(registrations);
    const services = new Map();
    for (const [name, manifest] of plugins) {
        if (!manifest.isDistributed) services.set(name,manager.getServiceModule?.(name));
        if (manifest.agentCallable===false || manifest.enabled===false) { plugins.delete(name); continue; }
        if (name==='TimedTaskQuery' && !manifest.isDistributed && !execution.currentTimedTasks()) plugins.delete(name);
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
        // Use the same project service as an autonomous owner turn.
        for (const [name, service] of services) {
            const manifest=plugins.get(name);
            if (!manifest) continue;
            const bound=manager.scopedRoute?.(name);
            const resource=bound?.service?.ownerProjectOnly ? bound.service : service;
            if (resource?.personalResource==='workspace' && resource.describeScope) {
                const invocationCommands=resource.describeScope({personal:true,chat:true,space:resource.personalWorkspace,
                    project:execution.ownerProject()},manifest.capabilities?.invocationCommands);
                if (!invocationCommands?.length) plugins.delete(name);
                else if(resource.ownerProjectOnly) plugins.set(name,{name,displayName:manifest.displayName,
                    description:invocationCommands[0].shortDescription,capabilities:{invocationCommands}});
                else plugins.set(name,{...manifest,capabilities:{...manifest.capabilities,invocationCommands}});
            } else if (service?.publicHelp) {
                const help=service.publicHelp();
                if (help) plugins.set(name,{...manifest,...help});
                else plugins.delete(name);
            }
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
    if (!session && execution.readOnlyNow()) {
        for (const [name, plugin] of plugins) {
            const route = manager.scopedRoute?.(name);
            if (route?.history || (route?.service && !route.stdio)) continue;
            // Documentation stays queryable. Never imply that a help result is permission.
            plugins.set(name,{...plugin,displayName:'[本轮只读，仅说明] '+(plugin.displayName||name),documentationOnly:true});
        }
    }
    // Local presentation copies never authorize dispatch. A replacement
    // registration cannot take over a previously offered action.
    function assertTarget(name) {
        if (!plugins.has(name)) throw require('../core/nativeCapabilityGrants').denied();
        if (local.includes(name)) return;
        const live=manager.getPlugin(name);
        if (!live || live!==registrations.get(name) || live.enabled===false || live.agentCallable===false ||
            (!live.isDistributed && manager.getServiceModule?.(name)!==services.get(name)) ||
            (live.isDistributed && bindings && live.registrationId!==bindings[name]))
            throw execution.notSent(name,'工具或设备已变化，本次未执行。请在新一轮重新确认目标。');
    }
    const scope = Object.assign(Object.create(manager), {
        sourceServerId: target?.deviceId || 'local', plugins, individualPluginDescriptions: new Map(),
        requestToolScope:()=>scope,
        getPlugin:name=>plugins.get(name), assertTarget,
        processToolCall(name,args,ip,source,options) {
            assertTarget(name);
            return manager.processToolCall(name,args,ip,source,{...options,assertTarget:()=>assertTarget(name)});
        }
    });
    if (session?.ownerAuthority || (delegation?.toolPolicy && policy===delegation.toolPolicy)) {
        // Narrow the native manifests once. Never expose commands omitted by
        // describeScope via the full-text lookup or a desktop registration.
        scope.routes = new Map();
        scope.tools = manager.describeCoreTools(policy, scope);
        // Only a still-bound native service can act on this catalog.
        scope.ownerRoute = name => {
            const original=scope.routes.get(name);
            if (!original || !plugins.has(name)) return;
            const live=manager.ownerRoute(name);
            if (live && (original.history ? live.history :
                live.plugin===original.plugin && live.service===original.service)) return live;
        };
    }
    if (session?.ownerAuthority) {
        // Only already bound native services reach this point. Access comes
        // from the resource owner's real argument check. Returned descriptors
        // cannot add rights, and descriptive fields need no R3 schema.
        const owner=session.ownerAuthority;
        scope.assertOwnerBinding = (service, grant) => {
            const deny=()=>{ throw require('../core/nativeCapabilityGrants').denied(); };
            if (execution.currentCoreNativeAuthority()!==owner) deny();
            if (service.personalResource==='diary' || grant.folder!==undefined) {
                if (!owner.ownsDiary(grant.folder)) deny();
            } else if (service.personalResource==='self') {
                if (grant.ownerAuthority!==owner || !['read','edit'].includes(grant.access)) deny();
            } else if (grant.space!==undefined) {
                if (!['read','edit'].includes(grant.access)) deny();
            } else if (grant.access!=='read') deny();
            if (grant.owner!==undefined && grant.owner!==owner ||
                grant.catalog!==undefined && grant.catalog!==plugins ||
                service.origin && grant.origin!==service.origin) deny();
            owner.assertCurrent();
        };
    }
    if (!delegation && (session ? policy?.project : execution.ownerProject()) && plugins.has('ProjectForge')) {
        for(const [name,action,help] of [
            ['TopicSponsor','ReplyToTopic','本人当前单聊分享作品用 ReplyToTopic，传 message 和 project_file 工程相对路径，可选 project_sha256，省略 topic_id；即时附原件，静态 SVG 另有 PNG 预览。'],
            ['DailyNote','create','本人日记 create 可传 project_file 工程图片相对路径，独立保存预览。']
        ]){
            const p=plugins.get(name);
            if(!p || p.isDistributed && !local.includes(name))continue;
            const commands=p.capabilities?.invocationCommands?.map(c=>(c.command||c.commandIdentifier)!==action && !(session && name==='TopicSponsor') ?
                c : {...c,description:help+(c.description||'')});
            const tool=scope.tools?.find(t=>t.name===name);
            if(tool)tool.info=Array.isArray(tool.info)?commands:help+tool.info;
            if(commands)plugins.set(name,{...p,capabilities:{...p.capabilities,invocationCommands:commands}});
        }
    }
    if (scope.tools && plugins.has('ToolQuery')) {
        // The native compiler gives short, callable signatures for verbose cards.
        // Retain the original command objects for indexed and full ToolQuery.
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
    scope.buildVCPDescription();
    return scope;
}
module.exports = { createNodeToolScope, pluginsForDevice };
