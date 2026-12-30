'use strict';

// Adapted from lioensky/VCPToolBox 0b1cf7e4 modules/nodeToolScope.js.
// Integrated binds the authenticated desktop at admission and rechecks its
// registration at dispatch. No caller-supplied node header or second dispatcher.
const path = require('node:path');
const execution = require('./requestExecutionContext');
const { coreHistoryTools } = require('./pluginBridgeRegistry');

// Ordinary chats may use a paired origin. AA always supplies its own explicit device set.
// Admission supplies the topic owner; dispatch uses the trusted turn identity.
function desktopAgent() {
    if (execution.isInlineAssistant() || execution.isAssistantRound())
        return execution.currentCoreNativeAuthority()?.agentId;
    if (['desktop','mobile'].includes(execution.currentCoreClientKind()) && execution.isPrivateOwnerTurn() &&
        !execution.currentDelegation() && !execution.isInlineAssistant() && !execution.currentResearch())
        return execution.currentCoreNativeAuthority()?.agentId;
}

function pluginsForDevice(manager, target, agentId = desktopAgent()) {
    if (!target || target.deviceId === 'personal')
        return manager.plugins;
    const hub = manager.webSocketServer;
    const plugins = new Map([...manager.plugins].filter(([, plugin]) => !plugin.isDistributed));
    if (!hub?.getCoreDesktopManifests) return plugins;
    const devices = Object.hasOwn(target,'devices') ? target.devices :
        agentId && execution.currentCoreNativeAuthority()?.desktopTargets?.();
    if (devices?.length === 0) return plugins;
    const origin = target.deviceId;
    const catalogs = origin && !devices ? [[origin,hub.getCoreDesktopManifests(target)]]
        : hub.getCoreDesktopCatalogs?.(target) || [];
    const choices = new Map();
    for (const [device, catalog] of catalogs) {
        if (!catalog || (devices && !devices.includes(device))) continue;
        for (const [name, manifest] of catalog) {
            if (typeof name !== 'string' || /__node_[a-f0-9]{16}$/.test(name)) continue;
            if (!choices.has(name)) choices.set(name,[]);
            choices.get(name).push({device,manifest});
        }
    }
    for (const [name, peers] of choices) {
        const resource = plugins.has(name) && manager.getServiceModule?.(name);
        if (plugins.has(name) && (!agentId || resource?.personalResource !== 'workspace' ||
            !resource.personalOwner || (!origin && !devices))) continue;
        const hostOwns = resource?.personalOwner === agentId && !!agentId;
        for (const {device,manifest} of peers) {
            // Keep the canonical name for the originating desktop and the
            // legacy unambiguous phone route. A peer cannot take over either.
            if (!hostOwns && (origin === device || (!origin && !devices && peers.length === 1))) {
                plugins.set(name,manifest);
                continue;
            }
            if (!agentId || coreHistoryTools.includes(name) ||
                ['TopicSponsor','GameController','ToolCallRecordQuery'].includes(name)) continue;
            // Multiple already paired phone recipients require an explicit choice.
            // Only the request view has qualified names. Both admission and
            // dispatch still use the socket's original immutable registration.
            const key = require('node:crypto').createHash('sha256').update(device).digest('hex').slice(0,16);
            const alias = name+'__node_'+key;
            if (!plugins.has(alias)) plugins.set(alias,manifest);
        }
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
    const target = execution.currentToolTarget();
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
                const view = {...plugin, name, displayName:'['+platform+
                    (name === plugin.name ? (target?.deviceId ? '本机' : '桌面') : ' 设备 '+name.slice(-16))+'] '+label};
                // Reuse the dispatch prerequisite on the already visible registration.
                // No directory path, registration ID or other peer's status goes into help.
                if (plugin.fileScope) {
                    const issue = manager.toolAvailability?.(plugin)?.issue;
                    const reason = {
                        FILE_SCOPE_EMPTY: '文件目录授权为空',
                        FILE_SCOPE_UNCONFIGURED: '尚未配置文件目录授权',
                        FILE_SCOPE_INVALID: '文件目录授权无效'
                    }[issue];
                    if (reason) view.displayName += '（' + reason + '，请在该设备核对目录设置）';
                }
                if (plugin.name === 'PTYShellExecutor' && platform === 'macOS') {
                    const format = text => typeof text === 'string' ?
                        text.replaceAll('Linux PTY','macOS PTY').replaceAll('Linux Shell','macOS Shell') : text;
                    view.displayName = format(view.displayName);
                    view.description = format(plugin.description);
                    const commands = plugin.capabilities?.invocationCommands;
                    if (Array.isArray(commands)) view.capabilities = {...plugin.capabilities,
                        invocationCommands:commands.map(c=>({...c,description:format(c.description)}))};
                }
                // Native examples are copied verbatim by models. In a qualified
                // view use this device's spelling, never the other default route.
                if (name !== plugin.name) {
                    const qualify = value => typeof value === 'string'
                        ? value.replace(/(["']?tool_name["']?\s*[:：=]\s*(?:「始」|["'])?)([\w.-]+)/gi,
                            (all, prefix, tool) => tool === plugin.name ? prefix+name : all)
                        : value;
                    const commands = view.capabilities?.invocationCommands;
                    if (Array.isArray(commands)) view.capabilities = {...view.capabilities,
                        invocationCommands:commands.map(c=>({...c,description:qualify(c.description),example:qualify(c.example)}))};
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
        // A cached turn can lose a route, never gain a replacement. ToolQuery
        // reads this same scope after each async handoff.
        refreshDevices() {
            if (!target || session || delegation) return;
            const live = pluginsForDevice(manager,execution.currentToolTarget());
            for (const [key,original] of registrations) {
                if (original.isDistributed && !local.includes(key) && live.get(key)!==original) {
                    plugins.delete(key);
                    scope.individualPluginDescriptions.delete('VCP'+key);
                }
            }
        },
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
    if (!delegation && (session ? policy?.project : execution.ownerProject()) && plugins.has('ProjectForge') && !plugins.get('ProjectForge').isDistributed) {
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
// Keep the saved rule and overrides intact. The full desktop handbook is
// only valid for that implementation, never for the isolated workspace.
function withToolGuides(config, manager) {
    const rules = config.tavernRules;
    const guide = rules?.find(r => r.enabled && r.source === 'official' && r.id === 'builtin_project_forge');
    if (!guide) return config;
    const scope = manager?.requestToolScope?.();
    const forge = scope?.getPlugin('ProjectForge');
    if (forge?.isDistributed && !forge.documentationOnly) return config;
    const peers = [...(scope?.plugins || [])].filter(([key,p]) =>
        key.startsWith('ProjectForge__node_') && p.isDistributed && !p.documentationOnly).map(([key])=>key);
    const content = !forge || forge.documentationOnly
        ? (peers.length ? '' : '本轮没有可执行的 ProjectForge。其他已授权工具按各自的范围使用。')
        : 'ProjectForge 连接本人独立工程，不是桌面目录。' +
          (scope.getPlugin('ToolQuery') ? '需要时用 ToolQuery 查询本轮 ProjectForge 命令和参数。' : '');
    const guidance = peers.length ? content+'桌面工程请按设备选择完整工具名 '+peers.join('、')+'。' : content;
    return {...config, tavernRules:rules.map(r => r === guide ? {...r, content:guidance} : r)};
}
module.exports = { createNodeToolScope, pluginsForDevice, withToolGuides };
