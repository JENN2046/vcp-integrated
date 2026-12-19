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
    if (!Number.isFinite(at) || at > now || now-at > 90000 || status.platform !== 'win32') return null;
    const theme = read('VCPChatTheme');
    const view = { platform: 'Windows', observedAt: new Date(at).toISOString() };
    if (['x64','arm64','ia32'].includes(status.architecture)) view.architecture = status.architecture;
    for (const key of ['enableDistributedServer','enableVcpToolInjection','assistantEnabled','settingsUnavailable'])
        if (typeof status[key] === 'boolean') view[key] = status[key];
    const display = {};
    if (['light','dark','auto','system'].includes(theme.mode)) display.mode = theme.mode;
    if (typeof theme.currentTheme === 'string' && /^[\p{L}\d _-]{1,48}$/u.test(theme.currentTheme))
        display.currentTheme = theme.currentTheme;
    return {status:view, theme:display};
}

function inventory(pm, target, bindings, owner) {
    const tools = [];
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
        if(name!=='TopicSponsor' || execution.currentCoreSponsor()) tools.push(name);
    }
    return {registered:tools, personalDiary:personal===true,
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
        const times=history.filter(m=>m.sourceWorkId!==work.id && m.id!==work.user_message_id &&
            !m.contextCompaction && ['user','assistant'].includes(m.role))
            .map(m=>m.timestamp).filter(t=>Number.isSafeInteger(t)&&t>0&&t<=now);
        data.session={kind:'当前个人话题',previousMessages:times.length};
        data.elapsed=times.length ? {sinceLastSeconds:Math.floor((now-times.at(-1))/1000),
            sinceFirstSeconds:Math.floor((now-times[0])/1000)} : null;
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
    system.content+='\n当前环境 {{Date}} {{Today}} {{Time}}。仅作参考，空值表示未取得，登记不代表执行授权。\n'+JSON.stringify(data);
}

module.exports={forOwner,addToChat};
