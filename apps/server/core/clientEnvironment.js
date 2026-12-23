'use strict';

const execution = require('../modules/requestExecutionContext');

// Static values are shared across devices. Match their actual source socket,
// never a display name. Missing or old samples are not evidence of live state.
function desktopSample(pm, target, now) {
    const plugin = pm.getPlugin('ChatRoomViewer');
    if (!plugin?.isDistributed || !pm.webSocketServer?.matchesCoreDesktop?.(plugin.serverId, target)) return null;
    function read(name) {
        const record = pm.staticPlaceholderValues.get('{{'+name+'}}');
        if (record?.serverId !== plugin.serverId || typeof record.value !== 'string' || record.value.length > 2048) return {};
        try { return JSON.parse(record.value) || {}; } catch { return {}; }
    }
    const status = read('VCPChatStatus');
    const at = Date.parse(status.timestamp);
    // Plugin refresh is throttled to 10s and distributed snapshots are sent every 30s.
    const platform = {win32:'Windows',darwin:'macOS',linux:'Linux'};
    if (!Number.isFinite(at) || at > now || now-at > 90000 ||
        typeof status.platform!=='string' || !Object.hasOwn(platform,status.platform)) return null;
    const theme = read('VCPChatTheme');
    const view = { platform: platform[status.platform], observedAt: new Date(at).toISOString() };
    if (['x64','arm64','ia32'].includes(status.architecture)) view.architecture = status.architecture;
    for (const key of ['enableDistributedServer','enableVcpToolInjection','assistantEnabled','settingsUnavailable'])
        if (typeof status[key] === 'boolean') view[key] = status[key];
    const display = {};
    if (['dark','light'].includes(theme.effectiveMode)) display.effectiveMode = theme.effectiveMode;
    if (['light','dark','auto','system'].includes(theme.mode)) display.mode = theme.mode;
    if (typeof theme.currentTheme === 'string' && /^[\p{L}\d _-]{1,48}$/u.test(theme.currentTheme))
        display.currentTheme = theme.currentTheme;
    return {status:view, theme:display};
}

// Reuse the live invocation contracts. Legacy manifests often describe fields
// only in examples. Extract their names, never copy example values or owners.
function usage(plugin) {
    const memo = require('./memoryQuery').help;
    if (Object.hasOwn(memo,plugin.name)) return memo[plugin.name];
    const commands = plugin.capabilities?.invocationCommands;
    if (!Array.isArray(commands)) return;
    return commands.map(cmd=>{
        const name=cmd.command || cmd.commandIdentifier || '';
        const summary=String(cmd.description||'').split(/[\n。]|<<<|\{\{/)[0].slice(0,72);
        const params=Array.isArray(cmd.parameters) ? cmd.parameters.map(p=>p.name+(p.required?'*':'')) : [];
        if (!params.length) {
            const sample=String(cmd.example||cmd.description||'').split('<<<[END_TOOL_REQUEST]>>>')[0];
            for (const [,key] of sample.matchAll(/(?:^|[,\n])\s*([a-zA-Z_]\w*)\s*[:：]\s*「始」/g))
                if (!['tool_name','command'].includes(key)) params.push(key);
        }
        return [name,summary,params.length?'('+[...new Set(params)].join(',')+')':''].filter(Boolean).join(' ');
    }).join('；').replace(/[{}<>]/g,'');
}

function inventory(pm, target, bindings, owner) {
    const tools = [], instructions=Object.create(null);
    const authority = execution.currentCoreNativeAuthority();
    const personal = authority?.agentId === owner && Boolean(authority.personalFolder());
    const registered = new Set(['TopicMemo','DeepMemo']);
    for (const key of pm.getIndividualPluginDescriptions().keys()) {
        if (/^VCP[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(key)) registered.add(key.slice(3));
    }
    for (const name of registered) {
        const history = name === 'TopicMemo' || name === 'DeepMemo';
        if (history && !(authority?.agentId === owner && authority.allows(name,owner,{track:false}))) continue;
        if (['DailyNote','DailyNoteManager','LightMemo'].includes(name) && !personal) continue;
        const plugin = pm.getPlugin(name);
        if (!plugin || pm.toolAvailability(plugin).issue) continue;
        if (!history && name!=='TopicSponsor' && pm._toolBinding(plugin)!==bindings?.[name]) continue;
        if (plugin.isDistributed && !history && name!=='TopicSponsor' && (!plugin.registrationId ||
            !pm.webSocketServer?.matchesCoreDesktop?.(plugin.serverId,target))) continue;
        if (name==='TopicSponsor' && !execution.currentCoreSponsor()) continue;
        tools.push(name);
        const guide=usage(plugin);
        if (guide) instructions[name]=guide;
    }
    return {registered:tools, instructions, personalDiary:personal===true,
        processors:['OneRing','RAGDiaryPlugin'].filter(name=>pm.messagePreprocessors.has(name))};
}

function forOwner(core, owner) {
    return ({agentId,deviceId,history,work,config,personal=false})=>{
        if (agentId!==owner || !deviceId) return null;
        const pm=core.runner.chat.config.pluginManager;
        const target={storageId:core.store.storageId,workspace:core.workspace,deviceId};
        const now=Date.now();
        const data={};
        try { data.desktop=desktopSample(pm,target,now); } catch { data.desktop=null; }
        if (personal) return data;
        // Use only the admitted conversation, excluding the incoming turn and its drafts.
        const previous=history.filter(m=>m.sourceWorkId!==work.id && m.id!==work.user_message_id &&
            !m.contextCompaction && !m.missingReplyNotice && !m.isThinking &&
            !m.isPendingStream && ['user','assistant'].includes(m.role));
        const known=m=>Number.isSafeInteger(m?.timestamp) && m.timestamp>=1e12 && m.timestamp<=now;
        const last=previous.at(-1), first=previous[0];
        const iso=m=>known(m)?new Date(m.timestamp).toISOString():null;
        data.session={kind:'当前个人话题',previousMessages:previous.length};
        data.elapsed=last ? {
            observedAt:new Date(now).toISOString(),
            lastRole:last.role,lastAt:iso(last),lastUserAt:iso(previous.findLast(m=>m.role==='user')),
            lastAssistantAt:iso(previous.findLast(m=>m.role==='assistant')),
            sinceLastSeconds:known(last)?Math.floor((now-last.timestamp)/1000):null,
            sinceFirstSeconds:known(first)?Math.floor((now-first.timestamp)/1000):null
        } : null;
        try { data.resources=inventory(pm,target,config.toolBindings,owner); } catch { data.resources=null; }
        return data;
    };
}

function addToChat(messages, data, agentId) {
    if (!data) return;
    const values={VCPChatSessionWatcher:data.session,VCPChatSessionTimeElapsed:data.elapsed,
        VCPChatAgent:{agentId},VCPChatStatus:data.desktop?.status,VCPChatTheme:data.desktop?.theme,
        VCPChatGroupSessionWatcher:{active:false}};
    const system=messages.find(m=>m.role==='system' && typeof m.content==='string');
    if (!system) return;
    system.content=system.content.replace(/\{\{(VCPChat\w+)\}\}/g,(raw,key)=>
        Object.hasOwn(values,key)?JSON.stringify(values[key]??null):raw);
    system.content+='\n当前环境 {{Date}} {{Today}} {{Time}}。elapsed 限当前话题，排除本轮、任务提醒和压缩快照。lastAt 为上一条交流时间，lastUserAt 和 lastAssistantAt 分别为上次用户发言和助手回复时间，Z 表示 UTC。空值表示未取得。registered 是已登记工具，processors 是预处理器，均不证明本轮调用成功。VCPTaskAssistant 属于后台任务派发服务，联系伙伴用已授权的 AgentAssistant。工具说明中 * 表示必填，示例字段仅供参考。参数有误按回执纠正，权限拒绝后勿重复尝试，结果不明时不要重发。\n'+JSON.stringify(data);
}

module.exports={forOwner,addToChat};
