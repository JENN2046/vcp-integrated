'use strict';

const execution = require('../modules/requestExecutionContext');

const {formatBatchTimestamp}=require('../modules/toolResultBatch');
const {parseWeatherTime}=require('../Plugin/WeatherReporter/weather-data');
const {readWeather}=require('../Plugin/WeatherInfoNow/weather-info-now');

const zone=()=>process.env.REPORT_TIMEZONE || process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai';
const localTime=value=>formatBatchTimestamp(new Date(value),zone());
function clock(now) {
    const timeZone=zone();
    const parts=new Intl.DateTimeFormat('zh-CN',{timeZone,weekday:'long',hour:'numeric',
        hour12:true,dayPeriod:'long'}).formatToParts(now);
    return {now:localTime(now),timezone:timeZone,
        local:parts.filter(p=>['weekday','dayPeriod'].includes(p.type)).map(p=>p.value).join('')};
}

const guidance='当地时间由 Core 提供。weather 是 Core 从所列气象服务取得的城市观测，只有 desktop 来自配对客户端。空值表示未取得。区分现实、过去记录和想象，不能据此声称看见窗外或屏幕。写实日记由 DailyNote 自动落款，正文不自填时间前缀。';

// Read the same atomic cache as WeatherInfoNow. A nearby forecast is not an observation.
function weather(pm, now) {
    try {
        if (pm.getPlugin('WeatherReporter')?.pluginType!=='static' ||
            pm.getPlugin('WeatherInfoNow')?.pluginType!=='static' ||
            pm.getPlugin('WeatherReporter').isDistributed || pm.getPlugin('WeatherInfoNow').isDistributed) return null;
        const city=pm.getResolvedPluginConfigValue('WeatherReporter','VarCity');
        const provider=String(pm.getResolvedPluginConfigValue('WeatherReporter','WeatherProvider')||'auto').trim().toLowerCase();
        if (!city) return null;
        const data=readWeather({city,provider,now});
        if (!['qweather','uapi'].includes(data.provider) || !data.now ||
            typeof data.city!=='string' || typeof data.now.text!=='string' ||
            !/^[\p{L} .-]{1,48}$/u.test(data.city) || !/^[\p{L}转到、 -]{1,36}$/u.test(data.now.text) ||
            !/^-?\d{1,3}(?:\.\d+)?$/.test(data.now.temp)) return null;
        return {source:data.provider,city:data.city,observedAt:localTime(parseWeatherTime(data.now.obsTime)),
            conditions:data.now.text,celsius:Number(data.now.temp)};
    } catch { return null; }
}

function desktopSample(pm, target, now) {
    const plugin = pm.webSocketServer?.getCoreDesktopManifests?.(target)?.get('ChatRoomViewer');
    if (!plugin?.isDistributed || !pm.webSocketServer.matchesCoreDesktop(plugin.serverId, target)) return null;
    function read(name) {
        try { return JSON.parse(plugin.desktopSample?.[name]) || {}; } catch { return {}; }
    }
    const status = read('status');
    const at = Date.parse(status.timestamp);
    // Plugin refresh is throttled to 10s and distributed snapshots are sent every 30s.
    const platform = {win32:'Windows',darwin:'macOS',linux:'Linux'};
    if (!Number.isFinite(at) || at > now+5000 || now-at > 90000 ||
        typeof status.platform!=='string' || !Object.hasOwn(platform,status.platform)) return null;
    const theme = read('theme');
    const view = { platform: platform[status.platform], observedAt: localTime(at) };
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
        if (plugin.isDistributed && !history && name!=='TopicSponsor') {
            if (!plugin.registrationId) continue;
            if (pm.assertTarget) {
                try { pm.assertTarget(name); } catch { continue; }
            } else if (!pm.webSocketServer?.matchesCoreDesktop?.(plugin.serverId,target)) continue;
        }
        if (name==='TopicSponsor' && !execution.currentCoreSponsor()) continue;
        tools.push(name);
        const guide=usage(plugin);
        if (guide) instructions[name]=guide;
    }
    return {registered:tools, instructions, personalDiary:personal===true,
        processors:['OneRing','RAGDiaryPlugin'].filter(name=>pm.messagePreprocessors.has(name))};
}

function forOwner(core, owner) {
    return ({agentId,deviceId,history,work,config,personal=false,now=Date.now()})=>{
        if (agentId!==owner || !deviceId) return null;
        const pm=core.runner.chat.config.pluginManager;
        const target={storageId:core.store.storageId,workspace:core.workspace,deviceId};
        const data={...clock(now),weather:weather(pm,now)};
        try { data.desktop=desktopSample(pm,target,now); } catch { data.desktop=null; }
        if (personal) return data;
        // Use only the admitted conversation, excluding the incoming turn and its drafts.
        const previous=history.filter(m=>m.sourceWorkId!==work.id && m.id!==work.user_message_id &&
            !m.contextCompaction && !m.missingReplyNotice && !m.isThinking &&
            !m.isPendingStream && ['user','assistant'].includes(m.role));
        const known=m=>Number.isSafeInteger(m?.timestamp) && m.timestamp>=1e12 && m.timestamp<=now;
        const last=previous.at(-1), first=previous[0];
        const iso=m=>known(m)?localTime(m.timestamp):null;
        data.session={kind:'当前个人话题',previousMessages:previous.length};
        data.elapsed=last ? {
            observedAt:data.now,
            lastRole:last.role,lastAt:iso(last),lastUserAt:iso(previous.findLast(m=>m.role==='user')),
            lastAssistantAt:iso(previous.findLast(m=>m.role==='assistant')),
            sinceLastSeconds:known(last)?Math.floor((now-last.timestamp)/1000):null,
            sinceFirstSeconds:known(first)?Math.floor((now-first.timestamp)/1000):null
        } : null;
        // FC supplies its own ToolQuery catalog and on-demand command help.
        if (!config.executionPolicy?.hostedNativeFc) {
            try { data.resources=inventory(pm.requestToolScope?.() || pm,target,config.toolBindings,owner); } catch { data.resources=null; }
        }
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
    const help=data.resources?'registered 是登记的工具。参数错误按回执纠正，权限拒绝或结果不明不要重发。':'';
    system.content+='\n当前环境（Core）'+guidance+'elapsed 只统计本话题之前的交流。'+help+'\n'+JSON.stringify(data);
}

module.exports={forOwner,addToChat,clock,localTime,guidance};
