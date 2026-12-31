'use strict';
const jev = require('../../modules/jevToolCallExp');
// A presentation threshold, not a truncation limit. Short and single-command
// answers should not force another round trip to get the same information.
const AUTO_INDEX_CHARS = 4096;
// VCPToolBox fcf125177522e77ac72a1fc3656b6526583a8afa ToolQuery catalog and batch API.
// Feed the compiler only the catalog resolved for the current turn.
const {compileInfPlugin,compileInfCatalog,resolveRouteContract}=require('../../modules/manifestContractCompiler');
const MAX_BATCH_TARGETS=25;
let manager;

exports.initialize = (_, { pluginManager }) => { manager = pluginManager; };

// A document lookup only reads the request's existing device-scoped catalog.
// The workspace catalog contains only descriptions already bound to this turn.
exports.describeScope = scope => scope?.personal || scope?.delegated ? '工具和参数已明确时可直接调用。仅缺说明时查询，不执行目标。mode=list 按 keyword 找工具，targetTool + targetCommand 查单项，targetTool + detail=full 查全，detail=index 看目录，targetTools 用逗号分隔配 mode=inf 查简表。' : null;
exports.assertCoreAuthority = args => {
    const execution = require('../../modules/requestExecutionContext');
    const delegated=execution.currentDelegation();
    if(delegated?.toolPolicy && !execution.isInlineAssistant() &&
        delegated.toolScope.routes.get('ToolQuery')?.service===module.exports)
        return {access:'read',space:delegated.space};
    const session=execution.currentResearch();
    if(session?.ownerAuthority && session.ownerAuthority===execution.currentCoreNativeAuthority() && session.toolScope?.plugins)
        return {access:'read',catalog:session.toolScope.plugins};
    if (!execution.readOnlyNow()) return;
    const allowed = ['targetTool','toolName','toolname','targetCommand','detail','maid','valet',
        'targetTools','mode','keyword','query','origin','deviceId'];
    if (['list','catalog','inf','full'].includes(args?.command)) allowed.push('command');
    const batch = args?.targetTools;
    if (execution.currentDelegation() || execution.currentResearch() ||
        Object.keys(args || {}).some(k => !allowed.includes(k) || typeof args[k] !== 'string' &&
            !(k === 'targetTools' && Array.isArray(batch) && batch.every(v => typeof v === 'string')))) {
        require('../../modules/toolQueryDiagnostics').count('scope_denied');
        throw require('../../core/nativeCapabilityGrants').denied();
    }
    return { access: 'read' };
};

function block(value) {
    const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    const fence = '`'.repeat(Math.max(2, ...(text.match(/`+/g) || []).map(s => s.length)) + 1);
    return `${fence}text\n${text}\n${fence}`;
}

function dedupTargets(items) {
    const seen = new Set();
    const out = [];
    for (const raw of items) {
        const clean = String(raw ?? '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
    }
    return out;
}

function normalizeTargetList(targetTools, fallbackInput) {
    if (Array.isArray(targetTools)) {
        return dedupTargets(targetTools);
    }
    if (typeof targetTools === 'string' && targetTools.trim()) {
        const raw = targetTools.trim();
        if (raw.startsWith('[')) {
            try {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    return dedupTargets(parsed);
                }
            } catch {
                // Fall through to delimiter splitting.
            }
        }
        return dedupTargets(raw.split(/[,，\n]+/));
    }
    if (typeof fallbackInput === 'string' && /[,，]/.test(fallbackInput)) {
        return dedupTargets(fallbackInput.split(/[,，]+/));
    }
    return [];
}

exports.processToolCall = ({ targetTool, toolName, toolname, targetCommand, detail, targetTools, mode, keyword, query, origin, command, deviceId }) => {
    require('../../modules/toolQueryDiagnostics').count('plugin_enter');
    const input = targetTool ?? toolName ?? toolname;
    const session=require('../../modules/requestExecutionContext').currentResearch();
    const plugins=session && !session.ownerAuthority ? session.catalog
        : (manager.requestToolScope?.() || manager).plugins;
    if(!plugins)return '本轮未提供工具目录。';
    // A personal discovery request with no target is a request for this
    // turn's directory. No host action is performed by a help lookup.
    const format=String(mode??command??'').trim().toLowerCase();
    if (format === 'devices') return desktopReport(plugins, deviceId, input);
    if (format === 'project') return projectReport(plugins);
    if(format==='list'||format==='catalog'||(!input && !targetTools && !targetCommand)){
        return compileInfCatalog(plugins.values(),{keyword:keyword??query??input,origin});
    }
    const render=name=>renderSingle(plugins,name,targetCommand,detail??(format==='full'?'full':''),format==='inf');
    const names=normalizeTargetList(targetTools,input);
    if(names.length){
        const footer=names.length>MAX_BATCH_TARGETS?'\n\n只展示前 '+MAX_BATCH_TARGETS+' 项，其余请分批查询。':'';
        return names.slice(0,MAX_BATCH_TARGETS).map(render).join('\n\n---\n\n')+footer;
    }
    if (typeof input !== 'string' || !input.trim()) {
        if(session?.toolScope)return '请用 mode=list 查看本轮目录，或用 targetTool 指定一个工具。';
        throw new Error('请指定 targetTool（插件名或 JEV 别名）');
    }
    return render(input);
};

// The caller sees only its own scoped routes. No lookup of other agents' grants.
function projectReport(plugins) {
    const execution = require('../../modules/requestExecutionContext');
    const routes = [];
    if (execution.isCoreTurn()) {
        for (const [key, manifest] of plugins) {
            if (!/^ProjectForge(?:__node_[a-f0-9]{16})?$/.test(key) || manifest.documentationOnly) continue;
            const desktop = manifest.isDistributed === true;
            routes.push({tool:key, kind:desktop ? 'desktop' : 'host',
                platform:desktop ? manifest.platform ?? null : null,
                commands:(Array.isArray(manifest.capabilities?.invocationCommands) ? manifest.capabilities.invocationCommands : [])
                    .map(c=>c?.command ?? c?.commandIdentifier).filter(v=>typeof v==='string')});
        }
    }
    return JSON.stringify({preflightOnly:true, routes, guidance:routes.length
        ? '仅表示本轮工具入口，不保证具体工程可读写。普通委托不继承设备，受托者须核对自己的入口，并原样使用 routes[].tool 完整工具名。独属工程邀请须另行接受。'
        : '本轮没有可用工程入口，未发起工程读取。请核对受托者自身设备授权或独属工程邀请。'});
}

function desktopReport(plugins, deviceId, tool) {
    const execution = require('../../modules/requestExecutionContext');
    const target = execution.currentToolTarget();
    const authority = execution.currentCoreNativeAuthority();
    const hub = manager.webSocketServer;
    const unavailable = '设备未获授权或不可用，未执行目标。';
    if (!execution.isPrivateOwnerTurn() || !execution.currentCoreClientKind() ||
        execution.currentDelegation() || execution.currentResearch() || execution.isInlineAssistant() ||
        execution.isAssistantRound() || !authority?.agentId || !target?.storageId || !hub?.coreDesktopStatus)
        return unavailable;
    authority.beginResourceRead?.();
    const allowed = authority.desktopTargets?.() ?? (target.deviceId ? [target.deviceId] : []);
    const rows = [];
    for (const id of new Set(allowed)) {
        if (deviceId !== undefined && deviceId !== id) continue;
        const row = hub.coreDesktopStatus(target,id);
        if (!row) continue;
        const live = hub.getCoreDesktopManifests({...target,deviceId:id});
        const routes = [];
        for (const [key, view] of plugins) {
            if (!view.isDistributed || view.documentationOnly || !view.registrationId) continue;
            const name = key.replace(/__node_[a-f0-9]{16}$/, '');
            if (tool && tool !== key && tool !== name) continue;
            const manifest = live?.get(name);
            if (manifest?.registrationId !== view.registrationId) continue;
            routes.push({tool:key,ready:row.state === 'online' && !manager.toolAvailability?.(manifest)?.issue});
        }
        rows.push({...row, deviceAuthorized:true, routes});
    }
    return rows.length ? JSON.stringify({preflightOnly:true,devices:rows}) : unavailable;
}

function renderSingle(plugins,input,targetCommand,detail,compact){
    const names = jev.queryToolNames(input.trim(), plugins);
    if (!names.length) {
        // An unqualified name can have visible, device-specific routes. Suggest
        // only those names, never select one or look outside the current view.
        const prefix = input.trim().toLowerCase() + '__node_';
        const peers = [];
        for (const [key, plugin] of plugins) {
            if (plugin.isDistributed && plugin.name === key && plugin.agentCallable !== false &&
                plugin.enabled !== false && key.toLowerCase().startsWith(prefix) &&
                /^[a-f0-9]{16}$/.test(key.slice(prefix.length))) {
                peers.push(key + (plugin.displayName ? ' · ' + plugin.displayName : ''));
            }
        }
        if (peers.length) return '请按目标设备选择完整名称，再用 targetTool 查询指令。\n' + peers.join('\n');
        return '本轮工具目录未找到该名称，原因尚未确认。可用 mode=list 核对当前可见的正式名称。';
    }
    if (names.length > 1) return `别名有歧义，请指定正式插件名：${names.join('、')}`;
    const plugin = plugins.get(names[0]);
    const lines = [`# ${plugin.name}${plugin.displayName ? ` · ${plugin.displayName}` : ''}`];
    const commands = plugin.capabilities?.invocationCommands;
    if (!Array.isArray(commands) || !commands.length) return `${lines[0]}\n\n该插件配置文件未暴露调用指令。`;
    if (plugin.agentCallable === false) return `${lines[0]}\n\n该插件未开放模型调用。`;
    if (compact && !targetCommand) {
        const compiled=compileInfPlugin(plugin);
        if(compiled)return compiled.infText;
    }
    const label = cmd => cmd?.commandIdentifier || cmd?.command || cmd?.name || cmd?.invocation?.command;
    const wanted = typeof targetCommand === 'string' ? targetCommand.trim().toLowerCase() : '';
    const mode = String(detail ?? '').trim().toLowerCase();
    if (mode && mode !== 'index' && mode !== 'full') return 'detail 只接受 index（目录）或 full（完整说明），也可省略。';
    const labels = [...new Set(commands.map(label).filter(v => typeof v === 'string' && v.trim()))];
    const directory = () => lines[0] + '\n指令目录：' + labels.join('、') +
        '\n只列名称。用 ToolQuery 传相同 targetTool 并加 targetCommand 查参数与示例，按指定设备和范围调用。需要全部说明时省略 targetCommand，传 detail="full"。';
    const matches = cmd => [label(cmd), cmd?.command, cmd?.invocation?.command]
        .some(value => typeof value === 'string' && value.toLowerCase() === wanted);
    if (wanted && !commands.some(matches)) {
        return '未找到该指令。\n' + directory();
    }
    if (!wanted && mode === 'index' && labels.length) {
        const index = directory();
        // For small typed catalogs the native signatures can cost less than
        // directions to make another call. Never infer arguments from prose.
        if (commands.every(c => c?.parameters)) {
            const compact = compileInfPlugin(plugin, {includeInvariants:false, fallbackExtractFromDescription:false});
            if (compact?.commands.every(c=>c.signatureLine) && compact.infText.length <= index.length)
                return compact.infText;
        }
        return index;
    }
    // Scoped catalogs synthesize a searchable description from the commands.
    // Reprinting that index defeats targetCommand and doubles the full reply.
    if (plugin.description && plugin.description !== commands.map(c=>c?.description).join(' ')) lines.push(plugin.description);
    commands.forEach((cmd, i) => {
        if (!cmd || (wanted && !matches(cmd))) return;
        lines.push(`## ${i + 1}. ${label(cmd) || '未命名指令'}`);
        if (cmd.description) lines.push(cmd.description);
        const example = cmd.example || cmd.examples;
        if (example) lines.push('**调用示例**', block(example));
        if (cmd.shortDescription && cmd.shortDescription !== cmd.description) lines.push(cmd.shortDescription);
        if (cmd.invocation) {
            const route = resolveRouteContract(plugin, cmd);
            if (route.injectCommand) {
                lines.push(`**结构化调用**：使用 ${route.routeKey}=${route.routeValue} 和业务参数。`);
            } else if (route.routeType === 'direct_no_command') {
                lines.push('**结构化调用**：直接传业务参数，无需额外的路由字段。');
            }
        }
        if (cmd.parameters) lines.push('**参数**', block(cmd.parameters));
    });
    const text = lines.join('\n\n');
    if (!wanted && !mode && labels.length > 1 && text.length > AUTO_INDEX_CHARS) {
        const index = directory();
        if (index.length < text.length) return index;
    }
    return text;
}
