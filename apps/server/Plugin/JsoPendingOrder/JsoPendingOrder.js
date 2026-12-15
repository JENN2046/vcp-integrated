'use strict';

const { constants, openSync, fstatSync, readSync, closeSync } = require('node:fs');
const { isAbsolute } = require('node:path');
const { createHash, createPrivateKey, sign } = require('node:crypto');
const { digest } = require('../../modules/approvalReceiptAuthority');
const tool = 'JsoPendingOrder';
const intent = ({ submission, images }) => 'sha256:' + digest({ submission, images: images.map(({data,...description}) => description) });
const native = require('../../modules/requestExecutionContext');
const { denied } = require('../../core/nativeCapabilityGrants');

const write = 'CreatePendingOrder', read = 'ReadOrderReceipt';
const edit='EditPendingOrder', editRead='ReadOrderEditReceipt', inspect='PrepareOrderEdit', calendar='PreviewCalendar';
const reschedule='PreviewReschedule',progress='ReadShootingProgress',deliver='RecordSharedDriveDelivery',deliveryRead='ReadDeliveryRegistrationReceipt';
const commands = {[write]:'create',[read]:'create',[edit]:'edit',[editRead]:'edit',[inspect]:'edit',[calendar]:'calendar',
    [reschedule]:'reschedule_preview',[progress]:'progress',[deliver]:'record_delivery',[deliveryRead]:'record_delivery'};
const deliveryOperation=/^JSO-DELIVERY:[A-Za-z0-9_-]{8,100}$/u;
const orderKey=/^[A-Za-z0-9][A-Za-z0-9._:-]{1,159}$/u;
const field=(value,max)=>typeof value==='string'&&value.trim()===value&&value.length>0&&value.length<=max&&value.isWellFormed()&&!/[\u0000-\u001f\u007f]/u.test(value);
const digestPacket=packet=>'sha256:'+digest(packet);
const operation = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u;
const identity = /^[A-Za-z0-9_-]{1,160}$/u;
const imageId = /^attachment_[a-f0-9]{64}$/u;
const imageType = /^image\/(jpeg|png|gif|webp|heic)$/u;
const maxImage = 12 * 1024 * 1024;
const maxImages = 40 * 1024 * 1024;
const exactKeys = (value, keys) => value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

function binding() {
    const file = process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE;
    let fd;
    try {
        if (!file || !isAbsolute(file) || !process.getuid) throw denied();
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || ![0, process.getuid()].includes(stat.uid) ||
            (stat.mode & 0o027) || stat.size > 16384) throw denied();
        const buffer = Buffer.alloc(16385);
        const size = readSync(fd, buffer, 0, buffer.length, 0);
        if (size > 16384) throw denied();
        const data = JSON.parse(buffer.subarray(0, size));
        const capabilities=Object.hasOwn(data??{},'capabilities')?data.capabilities:['create'];
        if (!exactKeys(data, ['ownerId', 'endpoint', 'privateKeyPkcs8', 'resourceIds', 'expiresAt',
            ...(Object.hasOwn(data??{},'capabilities')?['capabilities']:[])]) ||
            !Array.isArray(capabilities)||!capabilities.length||new Set(capabilities).size!==capabilities.length||
            !capabilities.every(x=>Object.values(commands).includes(x))||
            typeof data.ownerId !== 'string' || !identity.test(data.ownerId) ||
            typeof data.privateKeyPkcs8 !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(data.privateKeyPkcs8) ||
            !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now() ||
            !Array.isArray(data.resourceIds) || !data.resourceIds.length ||
            !data.resourceIds.every(x => typeof x === 'string' && identity.test(x)) ||
            new Set(data.resourceIds).size !== data.resourceIds.length) throw denied();
        const endpoint = new URL(data.endpoint);
        if (endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
            endpoint.pathname !== '/api/v3/agent/order-intake' || endpoint.username || endpoint.password ||
            endpoint.search || endpoint.hash) throw denied();
        const der = Buffer.from(data.privateKeyPkcs8, 'base64url');
        const key = createPrivateKey({ key: der, type: 'pkcs8', format: 'der' });
        if (key.asymmetricKeyType !== 'ed25519' || der.toString('base64url') !== data.privateKeyPkcs8) throw denied();
        return { ownerId:data.ownerId, resourceIds:data.resourceIds, endpoint:endpoint.href, expiresAt:data.expiresAt, capabilities, key };
    } catch { throw denied(); }
    finally { if (fd !== undefined) closeSync(fd); }
}

function scope(args) {
    const scoped = native.currentCoreNativeAuthority();
    const workId = native.currentWork();
    if (!native.currentCoreClientKind() || !native.isPrivateOwnerTurn() || !workId || !scoped || native.isInlineAssistant()) throw denied();
    const cfg = binding();
    if (cfg.ownerId !== process.env.VCP_JSO_KAKA_OWNER || scoped.agentId !== cfg.ownerId || !identity.test(workId) || !cfg.capabilities.includes(commands[args.command])) throw denied();
    native.assertWorkCurrent();
    scoped.beginResourceRead();
    scoped.assert('jsoResources', cfg.resourceIds);
    return { cfg, workId };
}

// Match VCP's ordinary flat tool arguments. Old clients can still send query_json,
// but a mixed envelope cannot silently override an explicitly chosen target or time.
function normalizeCalendar(args, cfg) {
    const keys = ['date', 'windowStart', 'windowEnd', 'durationMinutes', 'mode'];
    const optional = ['resourceId', 'timeZone'];
    const outer = ['command', ...(Object.hasOwn(args, 'maid') ? ['maid'] : [])];
    if (Object.hasOwn(args, 'maid') && args.maid !== 'Kaka') throw denied();
    // PreviewCalendar never uses an operation ID to sign or look up a mutation.
    // A harmless legacy correlation ID can be discarded for this read alone.
    if (Object.hasOwn(args, 'operationId')) {
        if (typeof args.operationId !== 'string' || !operation.test(args.operationId)) throw denied();
        outer.push('operationId');
    }
    let query;
    if (Object.hasOwn(args, 'query_json')) {
        if (!exactKeys(args, [...outer, 'query_json'])) throw denied();
        query = parseSmall(args.query_json);
    } else {
        if (!exactKeys(args, [...outer, ...keys, ...optional.filter(key => Object.hasOwn(args, key))]))
            return { issue: 'JSO_CALENDAR_INPUT_INVALID' };
        query = Object.fromEntries([...keys, ...optional].filter(key => Object.hasOwn(args, key)).map(key => [key, args[key]]));
    }
    if (!query || !exactKeys(query, [...keys, ...optional.filter(key => Object.hasOwn(query, key))]) ||
        !['date', 'windowStart', 'windowEnd'].every(key => typeof query[key] === 'string') ||
        (Object.hasOwn(query, 'timeZone') && (typeof query.timeZone !== 'string' || !query.timeZone.trim())) ||
        !['exact', 'find'].includes(query.mode)) return { issue: 'JSO_CALENDAR_INPUT_INVALID' };
    if (Object.hasOwn(query, 'resourceId') &&
        (typeof query.resourceId !== 'string' || !identity.test(query.resourceId) || !cfg.resourceIds.includes(query.resourceId))) throw denied();
    const durationMinutes = typeof query.durationMinutes === 'string' && /^\d{1,4}$/u.test(query.durationMinutes)
        ? Number(query.durationMinutes) : query.durationMinutes;
    if (!Number.isSafeInteger(durationMinutes) || durationMinutes < 1) return { issue: 'JSO_CALENDAR_INPUT_INVALID' };
    if (!Object.hasOwn(query, 'resourceId') && cfg.resourceIds.length !== 1)
        return { issue: 'JSO_CALENDAR_RESOURCE_REQUIRED' };
    return { query: {
        ...query, durationMinutes,
        resourceId: query.resourceId ?? cfg.resourceIds[0],
        timeZone: query.timeZone ?? 'Asia/Shanghai'
    } };
}

function normalize(args) {
    if (!args || !Object.hasOwn(commands,args.command)) throw denied();
    const base=['command',...(![calendar,progress].includes(args.command)?['operationId']:[]),...(Object.hasOwn(args,'maid')?['maid']:[])];
    const more=args.command===write?['submission_json','attachment_ids_json']:[calendar,reschedule].includes(args.command)?['query_json']:
        args.command===edit?['edit_json']:[inspect,progress].includes(args.command)?['requestId']:args.command===deliver?['delivery_json']:[];
    if(!exactKeys(args,[...base,...more]) || Object.hasOwn(args,'maid')&&args.maid!=='Kaka' ||
        ![calendar,progress].includes(args.command)&&(typeof args.operationId!=='string'||!operation.test(args.operationId)||args.operationId.startsWith('jso-intake-attempt:')||
          ([deliver,deliveryRead].includes(args.command)?!deliveryOperation.test(args.operationId):args.operationId.startsWith('JSO-DELIVERY:'))))throw denied();
    if(args.command===read||args.command===editRead||args.command===deliveryRead)return {};
    if(args.command===progress){
        if(typeof args.requestId!=='string'||!orderKey.test(args.requestId))throw denied();
        return {query:{requestId:args.requestId}};
    }
    if(args.command===reschedule){
        const query=parseSmall(args.query_json);
        const shifting=Object.hasOwn(query??{},'shiftMinutes');
        if(!exactKeys(query,['operationId','resourceId','scheduleItemId',...(shifting?['shiftMinutes']:['date','windowStart','windowEnd','timeZone'])])||
          query.operationId!==args.operationId||typeof query.resourceId!=='string'||!identity.test(query.resourceId)||
          typeof query.scheduleItemId!=='string'||!orderKey.test(query.scheduleItemId)||
          (shifting?!Number.isSafeInteger(query.shiftMinutes):!['date','windowStart','windowEnd','timeZone'].every(k=>typeof query[k]==='string')))throw denied();
        return {query};
    }
    if(args.command===deliver){
        const change=parseSmall(args.delivery_json);
        if(!exactKeys(change,['operationId','orderId','sku','color','version','path'])||change.operationId!==args.operationId||
          typeof change.orderId!=='string'||!orderKey.test(change.orderId)||!field(change.sku,120)||!field(change.color,60)||
          !Number.isSafeInteger(change.version)||change.version<1||change.version>999||!field(change.path,1000)||
          !(change.path.startsWith('smb://')||change.path.startsWith('\\\\')))throw denied();
        return {change};
    }
    if(args.command===inspect){
        if(typeof args.requestId!=='string'||!operation.test(args.requestId))throw denied();
        return {query:{requestId:args.requestId}};
    }
    if(args.command===edit){
        const change=parseSmall(args.edit_json);
        const keys=['operationId','requestId','expectedScheduleRevision','expectedProjectionRevision'];
        if(!change||!(Object.hasOwn(change,'shootingInstructions')||Object.hasOwn(change,'deliverableCount'))||
          !exactKeys(change,[...keys,...['shootingInstructions','deliverableCount'].filter(k=>Object.hasOwn(change,k))])||
          change.operationId!==args.operationId||typeof change.requestId!=='string'||!operation.test(change.requestId)||
          !['expectedScheduleRevision','expectedProjectionRevision'].every(k=>Number.isSafeInteger(change[k])&&change[k]>=0)||
          Object.hasOwn(change,'shootingInstructions')&&(typeof change.shootingInstructions!=='string'||
            !change.shootingInstructions.trim()||Array.from(change.shootingInstructions).length>100)||
          Object.hasOwn(change,'deliverableCount')&&(!Number.isSafeInteger(change.deliverableCount)||
            change.deliverableCount<1||change.deliverableCount>999))throw denied();
        return {change};
    }
    try {
        if (typeof args.submission_json !== 'string' || Buffer.byteLength(args.submission_json) > 8192 ||
            typeof args.attachment_ids_json !== 'string' || args.attachment_ids_json.length > 1024) throw denied();
        const submission = JSON.parse(args.submission_json);
        const ids = JSON.parse(args.attachment_ids_json);
        if (!submission || Object.getPrototypeOf(submission) !== Object.prototype ||
            submission.operationId !== args.operationId || submission.productionType !== '平面' ||
            !Array.isArray(submission.uploadIds) || submission.uploadIds.length || Object.hasOwn(submission, 'heroAssetId') ||
            !Array.isArray(ids) || !ids.length || ids.length > 10 ||
            !ids.every(x => typeof x === 'string' && imageId.test(x)) || new Set(ids).size !== ids.length) throw denied();
        return { submission, ids };
    } catch { throw denied(); }
}

function parseSmall(value){
    try{
        if(typeof value!=='string'||Buffer.byteLength(value)>4096)throw denied();
        return JSON.parse(value);
    }catch{throw denied();}
}

function originals(ids, bytes) {
    let total = 0;
    return ids.map(sourceId => {
        const item = native.readWorkAttachment(sourceId, bytes);
        const blob = item?.blob, name = item?.attachment?.name;
        if (blob?.hash !== sourceId.slice(11) || !imageType.test(blob?.type ?? '') ||
            !Number.isSafeInteger(blob.size) || blob.size < 1 || blob.size > maxImage ||
            (total += blob.size) > maxImages || typeof name !== 'string' || !name || name.length > 240 ||
            name.trim() !== name || /[\u0000-\u001f\u007f<>:"/\\|?*]/u.test(name)) throw denied();
        if (bytes && (!Buffer.isBuffer(item.bytes) || item.bytes.length !== blob.size ||
            createHash('sha256').update(item.bytes).digest('hex') !== blob.hash)) throw denied();
        return bytes ? { sourceId, name, type: blob.type, sha256: blob.hash, data: item.bytes.toString('base64') } : null;
    });
}

function checked(body, args, ownerId, query) {
    if (body?.ok === false && /^[A-Z_0-9]{3,100}$/u.test(body.code)) return { ok: false, code: body.code,
        ...(Number.isSafeInteger(body.previousUploads) && { previousUploads: body.previousUploads }) };
    if (body?.ok !== true) throw Error('JSO_ORDER_RESULT_UNKNOWN');
    const unknown = () => {throw Error('JSO_ORDER_RESULT_UNKNOWN');};
    if (args.command===calendar){
        if(body.resourceId!==query.resourceId||body.businessTimeZone!=='Asia/Shanghai'||body.estimated!==true||
          typeof body.feasible!=='boolean'||!/^\d{4}-\d{2}-\d{2}$/u.test(body.date)||
          body.requested?.mode!==query.mode||body.requested.windowStart!==query.windowStart||
          body.requested.windowEnd!==query.windowEnd||body.requested.durationMinutes!==query.durationMinutes||
          (body.feasible ? !body.slot||!['start','end','reservedUntil'].every(k=>typeof body.slot[k]==='string') : body.slot!==null))
          return unknown();
        return {ok:true,...body};
    }
    if (args.command===inspect){
        if(body.requestId!==query.requestId||!['expectedProjectionRevision','expectedScheduleRevision'].every(k=>Number.isSafeInteger(body[k])))
          return unknown();
        return {ok:true,requestId:body.requestId,shootingInstructions:body.shootingInstructions,deliverableCount:body.deliverableCount,
            expectedProjectionRevision:body.expectedProjectionRevision,expectedScheduleRevision:body.expectedScheduleRevision};
    }
    if(args.command===reschedule){
        if(body.proposed!==true||body.applied!==false||body.resourceId!==query.resourceId||body.scheduleItemId!==query.scheduleItemId||
          ![body.before,body.after].every(x=>typeof x?.start==='string'&&typeof x?.end==='string'&&Number.isSafeInteger(x?.bufferMinutes)))
          return unknown();
        return {ok:true,...body};
    }
    if(args.command===progress){
        if(body.requestId!==query.requestId||!body.shooting||!body.delivery||
          !['shooting_completed','order_closed','shooting_in_progress','scheduled','unscheduled'].includes(body.shooting.state))
          return unknown();
        return {ok:true,requestId:body.requestId,shooting:body.shooting,delivery:body.delivery};
    }
    if (body.state === 'not_observed') return { ok: true, confirmed: false, state: body.state, operationId: args.operationId };
    if (body.state === 'reconciliation_required' && Array.isArray(body.persistedUnclaimedAttachments) &&
        body.persistedUnclaimedAttachments.length <= 10 && body.persistedUnclaimedAttachments.every(x => typeof x === 'string'))
        return { ok: true, confirmed: false, state: body.state, operationId: args.operationId, persistedUnclaimedAttachments: body.persistedUnclaimedAttachments };
    const r = body.receipt;
    if(args.command===deliver||args.command===deliveryRead){
        if(body.state!=='registered'||body.operationId!==args.operationId||!r||r.notification!=='not_requested'||
          r.shareAccess!=='not_verified'||typeof r.orderId!=='string'||typeof r.path!=='string'||
          (query&&['orderId','sku','color','version','path'].some(k=>query[k]!==r[k])))return unknown();
        return {ok:true,state:'registered',operationId:body.operationId,receipt:r};
    }
    if (args.command===edit||args.command===editRead){
        if(body.state!=='edited'||body.operationId!==args.operationId||typeof body.requestId!=='string'||
          r?.ok!==true||r.actor!=='vcp-kaka:'+ownerId||r.operationId!==args.operationId||r.requestId!==body.requestId||
          !r.changes||!Object.keys(r.changes).length||Object.keys(r.changes).some(k=>!['shootingInstructions','deliverableCount'].includes(k))||
          query&&(query.requestId!==r.requestId||['shootingInstructions','deliverableCount'].some(k=>query[k]!==r.changes[k])))return unknown();
        return {ok:true,state:'edited',operationId:r.operationId,requestId:r.requestId,changes:r.changes,
            receipt:{operationId:r.operationId,requestId:r.requestId,actor:r.actor,createdAt:r.createdAt,
                projectionRevision:r.projectionRevision,scheduleRevision:r.scheduleRevision}};
    }
    if (body.state !== 'created' || typeof body.currentState !== 'string' ||
        body.operationId !== args.operationId || !/^REQ-[a-f0-9-]{36}$/u.test(body.requestId || '') ||
        r?.ok !== true || r.actor !== 'vcp-kaka:' + ownerId || r.operationId !== args.operationId || r.requestId !== body.requestId ||
        !Array.isArray(body.attachments) || !body.attachments.length || body.attachments.length > 10 ||
        !body.attachments.every(a => /^UP-[A-Za-z0-9-]{8,160}$/u.test(a?.id || '') && typeof a?.name === 'string'))
        throw Error('JSO_ORDER_RESULT_UNKNOWN');
    return { ok: true, state: body.state, currentState: body.currentState, operationId: args.operationId,
        requestId: body.requestId, attachments: body.attachments.map(({id,name}) => ({id,name})),
        receipt: { operationId:r.operationId, requestId:r.requestId, actor:r.actor,
            ...(typeof r.createdAt === 'string' && {createdAt:r.createdAt}),
            ...(Number.isSafeInteger(r.projectionRevision) && {projectionRevision:r.projectionRevision}),
            ...(Number.isSafeInteger(r.scheduleRevision) && {scheduleRevision:r.scheduleRevision}) } };
}

async function exchange(args, context, packet, operationIntent = null, query = null, expected = null) {
    const { cfg, workId } = scope(args);
    if (packet) native.assertTrustedToolApproval(tool);
    const method = packet ? 'POST' : 'GET';
    const editing=args.command===edit||args.command===editRead;
    const registering=args.command===deliver||args.command===deliveryRead;
    const purpose=args.command===calendar?'jso-calendar-preview-v1':args.command===inspect?'jso-order-inspect-v1':
        editing?'jso-order-edit-v1':args.command===reschedule?'jso-reschedule-preview-v1':
        args.command===progress?'jso-shooting-progress-v1':registering?'jso-delivery-registration-v1':'jso-pending-order-v1';
    const base='/'+encodeURIComponent(args.operationId??'calendar-preview');
    const path=args.command===calendar?'/preview_calendar':args.command===progress?'/shooting_progress':
        args.command===reschedule?base+'/preview_reschedule':registering?base+'/delivery_registration':
        base+(editing||args.command===inspect?'/edit':'');
    const url=new URL(cfg.endpoint+path);
    if(query)url.searchParams.set('query',JSON.stringify(query));
    const payload = Buffer.from(JSON.stringify({ purpose, ownerId: cfg.ownerId, workId,
        operationId: args.operationId??(args.command===progress?'shooting-progress':'calendar-preview'), resourceIds: cfg.resourceIds, method, intentDigest: operationIntent,
        expiresAt: Math.min(cfg.expiresAt, Date.now() + 60000) }));
    const proof = payload.toString('base64url') + '.' + sign(null, payload, cfg.key).toString('base64url');
    const response = await fetch(url, {
        method, redirect: 'error',
        signal: AbortSignal.any([context.signal, native.currentSignal(), AbortSignal.timeout(packet ? 30000 : 5000)].filter(Boolean)),
        headers: { authorization: 'Bearer ' + proof, ...(packet && { 'content-type': 'application/json' }) },
        ...(packet && { body: JSON.stringify(packet) })
    });
    if (response.status >= 500) throw Error('JSO_ORDER_RESULT_UNKNOWN');
    const parsed = await response.json();
    scope(args);
    return checked(parsed, args, cfg.ownerId, expected??query);
}

module.exports = {
    async assertCoreAuthority(args) {
        if (args?.command === calendar) {
            const { cfg } = scope(args);
            normalizeCalendar(args, cfg);
            return;
        }
        const { ids,query } = normalize(args);
        const {cfg}=scope(args);
        if(args.command===reschedule&&!cfg.resourceIds.includes(query.resourceId))throw denied();
        if (ids) originals(ids, false);
    },
    async processToolCall(args, context = {}) {
        if (args?.command === calendar) {
            const { cfg } = scope(args);
            const { query, issue } = normalizeCalendar(args, cfg);
            native.restrictResultBroadcast();
            if (issue) return { status: 'success', result: { ok: false, code: issue,
                ...(issue === 'JSO_CALENDAR_RESOURCE_REQUIRED' && { authorizedResourceIds: cfg.resourceIds }) } };
            return { status: 'success', result: await exchange({ command: calendar },context,undefined,digestPacket(query),query) };
        }
        const { ids, submission,query,change } = normalize(args);
        const {cfg}=scope(args);
        if(args.command===reschedule&&!cfg.resourceIds.includes(query.resourceId))throw denied();
        native.restrictResultBroadcast();
        if ([read,editRead,deliveryRead].includes(args.command)) return {status:'success',result:await exchange(args,context)};
        if(query)return {status:'success',result:await exchange(args,context,undefined,digestPacket(query),query)};
        native.assertTrustedToolApproval(tool);
        const packet=change??{submission,images:originals(ids,true)};
        const approvedIntent=change?digestPacket(packet):intent(packet);
        try {
            return { status: 'success', result: await exchange(args, context, packet, approvedIntent, null, change) };
        } catch {
            // Never repeat a POST. A missing response permits one read-only
            // reconciliation, and an unreachable/empty read is not proof of failure.
            try {
                const result = await exchange(args, context, undefined, approvedIntent, null, change);
                if (['created', 'edited', 'registered', 'reconciliation_required'].includes(result.state))
                    return { status: 'success', result };
            } catch { /* no known outcome */ }
            throw Error('JSO_ORDER_RESULT_UNKNOWN');
        }
    }
};
