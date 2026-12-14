'use strict';

// Read-only subset of the original adapter. No direct token or native-action fallback.
const commands = Object.freeze(['read_state','preview_calendar']);
const id=/^[A-Za-z0-9_-]{1,160}$/u;
const date=s=>typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/u.test(s)&&Number.isFinite(Date.parse(s))&&new Date(s).toISOString().slice(0,10)===s;
const allowed = new Set(['command', 'payload_json', 'maid', 'valet']);
function normalize(args) {
    if (!args || Object.getPrototypeOf(args) !== Object.prototype || !commands.includes(args.command) ||
        Object.keys(args).some(key => !allowed.has(key))) throw Error('INVALID_AGENT_ARGUMENTS');
    // VCP signatures are trace metadata only. They never cross the JSO boundary.
    for (const key of ['maid', 'valet']) if (Object.hasOwn(args, key)) {
        const value = args[key];
        if (typeof value !== 'string' || !value.trim() || value.length > 160 ||
            /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) throw Error('INVALID_AGENT_ARGUMENTS');
    }
    if (args.maid && args.valet && args.maid.trim() !== args.valet.trim()) throw Error('INVALID_AGENT_ARGUMENTS');
    const json = Object.hasOwn(args, 'payload_json') ? args.payload_json : '{}';
    if (typeof json !== 'string' || Buffer.byteLength(json) > 4096) throw Error('INVALID_AGENT_ARGUMENTS');
    // Known payloads contain no colon inside allowed strings. Check the
    // declared key count before normalizing away possible duplicates.
    const value = JSON.parse(json);
    if(!value||Object.getPrototypeOf(value)!==Object.prototype||
        (json.match(/:/g)||[]).length!==Object.keys(value).length)throw Error('INVALID_AGENT_ARGUMENTS');
    if(args.command==='preview_calendar'){
        if(Object.keys(value).sort().join(',')!=='endDate,resourceId,startDate'||typeof value.resourceId!=='string'||
            !id.test(value.resourceId)||!date(value.startDate)||!date(value.endDate)||
            value.endDate<value.startDate||Date.parse(value.endDate)-Date.parse(value.startDate)>30*86400000)
            throw Error('INVALID_AGENT_ARGUMENTS');
        return {command:args.command,payload_json:JSON.stringify(value)};
    }
    if (!value || Object.getPrototypeOf(value) !== Object.prototype ||
        Object.keys(value).some(key => key !== 'resourceScope')) throw Error('INVALID_AGENT_ARGUMENTS');
    if (Object.hasOwn(value, 'resourceScope')) {
        const scope = value.resourceScope;
        if (!Array.isArray(scope) || !scope.length || new Set(scope).size !== scope.length ||
            scope.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(id))) throw Error('INVALID_AGENT_ARGUMENTS');
    }
    return { command: 'read_state', payload_json: JSON.stringify(value) };
}

async function readState(input, context) {
    const args = normalize(input);
    const c = JSON.parse(context);
    if (c.protocol !== 'trusted-conversation-v1' || c.native !== false ||
        !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(c.endpoint) ||
        !/^[a-f0-9]{64}$/.test(c.capability)) throw Error('INVOCATION_CONTEXT_INVALID');
    const response = await fetch(c.endpoint, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(16000),
        headers: { authorization: 'Bearer ' + c.capability, 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'agent', args })
    });
    const result = await response.json();
    if (response.ok && result?.ok === true && result.agent?.action === args.command) return result;
    return { ok: false, code: result?.ok === false && /^[A-Z_]{2,64}$/.test(result.code)
        ? result.code : 'SERVICE_RESULT_INVALID' };
}
const pick=(obj,keys)=>Object.fromEntries(keys.filter(key=>Object.hasOwn(obj,key)).map(key=>[key,obj[key]]));
function projectRead(result,args){
    const input=JSON.parse(args.payload_json);
    const agent={action:args.command,mode:result.agent?.mode??null};
    // Never give the assistant an unsupported conclusion about availability.
    if(args.command==='preview_calendar'){
        if(result.resourceId!==input.resourceId||typeof result.businessTimeZone!=='string'||!Array.isArray(result.days)||
          result.days.length!==(Date.parse(input.endDate)-Date.parse(input.startDate))/86400000+1)throw Error('SCOPE');
        const iso=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
        const days=result.days.map((day,i)=>{
            if(day.date!==new Date(Date.parse(input.startDate)+i*86400000).toISOString().slice(0,10)||
                !Array.isArray(day.windows)||!day.windows.every(window=>iso(window.start)&&iso(window.end)&&window.start<window.end))
                throw Error('SCOPE');
            return {date:day.date,windows:day.windows.map(w=>({start:w.start,end:w.end}))};
        });
        return {ok:true,agent,resourceId:input.resourceId,businessTimeZone:result.businessTimeZone,
            configVersion:result.configVersion,days,windowKind:'business_hours_only',availabilityVerified:false};
    }
    if(![result.resources,result.sessions].every(rows=>Array.isArray(rows)&&rows.every(row=>input.resourceScope.includes(row?.resourceId))))
        throw Error('SCOPE');
    const resources=result.resources.map(row=>pick(row,['resourceId','displayName','status']));
    const sessions=result.sessions.map(row=>pick(row,['scheduleItemId','resourceId','plannedStart','plannedEnd','bufferAfterMinutes','status','lockStatus']));
    const out={ok:true,agent,resources,sessions,
        ...(result.revisions&&{revisions:pick(result.revisions,['scheduleRevision','projectionRevision'])}),
        ...(result.activeConfig&&{activeConfig:pick(result.activeConfig,['businessTimeZone','configVersion'])}),
        deliveryVerified:false,
        ordersVerified:result.businessSchemaVersion===12&&Array.isArray(result.orders),
        progressVerified:result.businessSchemaVersion===12&&Array.isArray(result.progress)};
    if(out.ordersVerified){
        if (!result.orders.every(row => typeof row?.id === 'string' && row.id)) throw Error('SCOPE');
        out.orders=result.orders.map(row=>pick(row,['id','name','kind','shootingSubtype','lifecycle','desiredDate','priority']));
        out.unassignedOrdersIncluded=result.unassignedOrdersIncluded===true;
    }
    if(out.progressVerified){
        const sessionIds=new Set(sessions.map(x=>x.scheduleItemId));
        const orders=new Set((out.orders??[]).map(x=>x.id));
        if(result.progress.some(row=>!sessionIds.has(row?.scheduleItemId)||!Array.isArray(row.requestIds)||!Array.isArray(row.runs)))
            throw Error('SCOPE');
        out.progress=result.progress.map(row=>({scheduleItemId:row.scheduleItemId,
            requestIds:row.requestIds.filter(id=>orders.has(id)),
            runs:row.runs.map(run=>pick(run,['id','status','startedAt','completedAt','runRevision']))}));
    }
    return out;
}
module.exports = { commands, normalize, readState, projectRead };
