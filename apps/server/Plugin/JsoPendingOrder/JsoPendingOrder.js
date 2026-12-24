'use strict';

const { constants, openSync, fstatSync, readSync, closeSync } = require('node:fs');
const { isAbsolute } = require('node:path');
const { createHash, createPrivateKey, sign } = require('node:crypto');
const { digest } = require('../../modules/approvalReceiptAuthority');
const tool = 'JsoPendingOrder';
const intent = ({ submission, images }) => 'sha256:' + digest({ submission, images: images.map(({data,...description}) => description) });
const native = require('../../modules/requestExecutionContext');
const { denied } = require('../../core/nativeCapabilityGrants');

const write = 'CreatePendingOrder', read = 'ReadOrderReceipt', draft = 'PreparePendingOrder';
const edit='EditPendingOrder', editRead='ReadOrderEditReceipt', inspect='PrepareOrderEdit', calendar='PreviewCalendar';
const calendarRange='ReadCalendarRange';
const prepareSchedule='PrepareExactSchedule', confirmSchedule='CommitExactSchedule', scheduleReceipt='ReadExactScheduleReceipt';
const scheduleOperation=/^JSO-SCHEDULE:[a-f0-9]{64}$/u;
const scheduleFence=tool+':'+confirmSchedule;
const reschedule='PreviewReschedule',progress='ReadShootingProgress',deliver='RecordSharedDriveDelivery',deliveryRead='ReadDeliveryRegistrationReceipt';
const commands = {[write]:'create',[read]:'create',[draft]:'create',[edit]:'edit',[editRead]:'edit',[inspect]:'edit',[calendar]:'calendar',[calendarRange]:'calendar',[prepareSchedule]:'calendar',[confirmSchedule]:'schedule_exact',[scheduleReceipt]:'schedule_exact',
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

const intakeFields = Object.freeze({
    sku: 120, name: 240, requestedBy: 160, desiredDate: 10,
    coreBriefSummary: 100, lightingPreset: 120
});
const intakeOptions = Object.freeze({
    sampleStatus:['arrivedVerified','inTransit','unavailable'],
    priority:['p0','p1','p2'],
    kind:['模特','细节','场景','待定','静物'],
    shootingSubtype:['模特','细节','场景','待定','产品3D主图','细节图','功能图'],
    aspectRatio:['待定','1:1','3:4','4:5','9:16','16:9'],
    reflectivity:['unknown','low','medium','high']
});
const fieldLabel = Object.freeze({sku:'产品型号',name:'产品名称',requestedBy:'提报人',desiredDate:'期望交图日',
    coreBriefSummary:'拍摄简述',lightingPreset:'光照要求',sampleStatus:'样品状态',priority:'优先级',
    deliverableCount:'成片张数',attachmentIds:'本条消息的原始参考图',kind:'拍摄类别',shootingSubtype:'拍摄子类',
    aspectRatio:'画面比例',reflectivity:'反光程度',note:'补充要求',sampleShelfId:'样品架编号'});
const unavailableIntakeImage = error => ['CORE_NATIVE_CAPABILITY_DENIED','ATTACHMENT_NOT_ALLOWED',
    'ATTACHMENT_BLOB_MISSING','ATTACHMENT_BLOB_CORRUPT','ATTACHMENT_TYPE_REJECTED'].includes(error?.code);
const intakeAliases = Object.freeze({shootingInstructions:'coreBriefSummary',productName:'name',
    requester:'requestedBy',deliveryDate:'desiredDate',desiredDeliveryDate:'desiredDate',lighting:'lightingPreset',lightingRequirement:'lightingPreset'});
const naturalKeys = new Set(['command','attachmentIds','reusePreviousDraftPhotos',...Object.keys(intakeAliases),'deliverableCount','note','sampleShelfId',
    ...Object.keys(intakeFields),...Object.keys(intakeOptions)]);
const isNaturalCreate = args => args?.command === write &&
    !['submission_json','attachment_ids_json','operationId'].some(key=>Object.hasOwn(args,key));
const validDay = value => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
    const t = Date.parse(value+'T00:00:00Z');
    return Number.isFinite(t) && new Date(t).toISOString().slice(0,10) === value;
};
function naturalIntake(args, workId) {
    const absent=[],invalid=[];
    const why=(list,k)=>list.push({field:k,label:fieldLabel[k]});
    if (!args || Object.getPrototypeOf(args)!==Object.prototype) throw denied();
    const unsupported = Object.keys(args).filter(key=>!naturalKeys.has(key) && !(args.command===draft&&key==='referenceSelection'));
    if (unsupported.length && args.command!==draft) throw denied();
    if (unsupported.length) invalid.push({field:'unsupportedFields',label:'工具字段不匹配，请按标准字段重试',
        acceptedFields:[...Object.keys(intakeFields),...Object.keys(intakeOptions),'deliverableCount','attachmentIds','reusePreviousDraftPhotos']});
    args={...args};
    for (const [alias,key] of Object.entries(intakeAliases)) {
        if (!Object.hasOwn(args,alias)) continue;
        if (Object.hasOwn(args,key) && args[alias] !== args[key]) why(invalid,key);
        else args[key]=args[alias];
    }
    if (typeof args.priority==='string' && /^P[012]$/u.test(args.priority)) args.priority=args.priority.toLowerCase();
    if (['样品已核实到场','已核实到场','已确认到场'].includes(args.sampleStatus)) args.sampleStatus='arrivedVerified';
    const data={schemaVersion:3, productionType:'平面', uploadIds:[], note:'',
        kind:'待定',shootingSubtype:'待定',aspectRatio:'待定',reflectivity:'unknown'};
    for (const [key,max] of Object.entries(intakeFields)) {
        if (!Object.hasOwn(args,key)) why(absent,key);
        else if (!field(args[key],max) || key==='desiredDate'&&!validDay(args[key])) why(invalid,key);
        else data[key]=args[key];
    }
    for (const [key,values] of Object.entries(intakeOptions)) {
        if (!Object.hasOwn(args,key)) {
            if (key==='sampleStatus'||key==='priority') why(absent,key);
        } else if (!values.includes(args[key])) why(invalid,key);
        else data[key]=args[key];
    }
    if (Object.hasOwn(args,'note')) {
        const note=args.note;
        if (typeof note!=='string'||!note.isWellFormed()||Array.from(note).length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(note)) why(invalid,'note');
        else data.note=note;
    }
    if (Object.hasOwn(args,'sampleShelfId')) {
        if (!field(args.sampleShelfId,160)) why(invalid,'sampleShelfId');
        else data.sampleShelfId=args.sampleShelfId;
    }
    if (!Object.hasOwn(args,'deliverableCount')) why(absent,'deliverableCount');
    else {
        const count=typeof args.deliverableCount==='string'&&/^\d{1,3}$/u.test(args.deliverableCount)
            ? Number(args.deliverableCount) : args.deliverableCount;
        if (!Number.isSafeInteger(count)||count<1||count>999) why(invalid,'deliverableCount');
        else data.deliverables={type:'flat',count};
    }
    let ids=[];
    const reuse = args.reusePreviousDraftPhotos === true;
    const readyPhoto=Object.hasOwn(args,'attachmentIds');
    let availablePhotos=[];
    if (!readyPhoto || Array.isArray(args.attachmentIds)&&!args.attachmentIds.length) {
        if (args.command===draft && reuse && data.sku) {
            ids=native.readJsoPreviousDraftImages(data.sku,null) ?? [];
        } else if (args.command===draft && !reuse) {
            availablePhotos=native.listWorkImageAttachments().filter(id=>imageId.test(id)).slice(0,11)
                .flatMap(id=>{
                    try{return originals([id],false);}
                    catch(error){if(unavailableIntakeImage(error))return [];throw error;}
                });
            if (args.referenceSelection==='single_current_reference'&&availablePhotos.length===1)
                ids=[availablePhotos[0].sourceId];
            else if (args.referenceSelection==='all_current_references'&&availablePhotos.length<=10)
                ids=availablePhotos.map(photo=>photo.sourceId);
        }
        if (!ids.length) why(absent,'attachmentIds');
    }
    else {
        let incoming=args.attachmentIds;
        if (typeof incoming==='string'&&Buffer.byteLength(incoming)<1024) { try {incoming=JSON.parse(incoming);} catch { /* invalid below */ } }
        if (!Array.isArray(incoming)||incoming.length>10||new Set(incoming).size!==incoming.length||
            !incoming.every(id=>typeof id==='string'&&imageId.test(id))) why(invalid,'attachmentIds');
        else ids=[...incoming];
    }
    let photos=[];
    if (Object.hasOwn(args,'reusePreviousDraftPhotos') && !reuse) why(invalid,'attachmentIds');
    if (ids.length) {
        try { photos = originals(ids, false, reuse ? (data.sku ?? '') : undefined); }
        catch (error) {
            if (!unavailableIntakeImage(error)) throw error;
            why(invalid,'attachmentIds');
        }
    }
    return {missing:absent,invalid, photos, availablePhotos, ids, reuse, submission:{...data,
        operationId:'JSO-NATURAL:'+digest({workId,action:'create-pending-order-v1'})}};
}
function readyIntake(value) {
    if (value.missing.length||value.invalid.length)
        throw Object.assign(new Error('JSO_DRAFT_INCOMPLETE'),{code:'JSO_DRAFT_INCOMPLETE'});
}
function intakeView(value) {
    const { operationId, schemaVersion, uploadIds, ...order }=value.submission;
    return {ok:true,ready:!value.missing.length&&!value.invalid.length, state:'draft_only',
        order,photos:value.photos,availablePhotos:value.availablePhotos,missing:value.missing,invalid:value.invalid};
}

const isExactSchedule=args=>[prepareSchedule,confirmSchedule,scheduleReceipt].includes(args?.command);
function normalizeExactSchedule(args,cfg){
    const {command}=args;
    const extra=Object.hasOwn(args,'maid')?['maid']:[];
    if(extra.length&&args.maid!=='Kaka')throw denied();
    if(command===scheduleReceipt) {
        if(!exactKeys(args,['command','operationId',...extra])||typeof args.operationId!=='string'||!scheduleOperation.test(args.operationId))throw denied();
        return {wire:{command,operationId:args.operationId}};
    }
    const isWrite=command===confirmSchedule;
    if(isWrite&&native.hasWorkToolWrite(scheduleFence))throw denied();
    const common=['requestId','date','windowStart','windowEnd','timeZone'];
    const verified=['operationId','previewDigest','expectedScheduleRevision','expectedProjectionRevision','bufferAfterMinutes'];
    const includeResource=Object.hasOwn(args,'resourceId');
    if(!exactKeys(args,['command',...common,...extra,...(includeResource?['resourceId']:[]),...(isWrite?verified:[])])||
      typeof args.requestId!=='string'||!orderKey.test(args.requestId)||
      !['date','windowStart','windowEnd','timeZone'].every(k=>field(args[k],60))||
      includeResource&&(typeof args.resourceId!=='string'||!identity.test(args.resourceId))||
      isWrite&&(!includeResource||typeof args.operationId!=='string'||!scheduleOperation.test(args.operationId)||
        typeof args.previewDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(args.previewDigest)||
        !verified.slice(2).every(k=>Number.isSafeInteger(args[k])&&args[k]>=0)||
        args.bufferAfterMinutes>1440))throw denied();
    const resourceId=includeResource?args.resourceId:cfg.resourceIds.length===1?cfg.resourceIds[0]:null;
    if(!resourceId) return {issue:'JSO_CALENDAR_RESOURCE_REQUIRED'};
    if(!cfg.resourceIds.includes(resourceId))throw denied();
    return {wire:{command,...(isWrite&&{operationId:args.operationId})},
      commandBody:{...Object.fromEntries([...common,...(isWrite?verified:[])].map(k=>[k,args[k]])),resourceId}};
}

function normalize(args) {
    if (!args || !Object.hasOwn(commands,args.command)) throw denied();
    if(args.command===calendarRange){
        const mode=args.mode;
        if(!['day','week','range'].includes(mode))throw denied();
        const fields=mode==='range'?['startDate','endDate']:['date'];
        const optional=['maid','timeZone','resourceId'].filter(k=>Object.hasOwn(args,k));
        if(!exactKeys(args,['command','mode',...fields,...optional])||
          Object.hasOwn(args,'maid')&&args.maid!=='Kaka'||
          Object.hasOwn(args,'resourceId')&&(typeof args.resourceId!=='string'||!identity.test(args.resourceId))||
          Object.hasOwn(args,'timeZone')&&!field(args.timeZone,80)||
          !fields.every(k=>field(args[k],20)))throw denied();
        return {query:{mode,...Object.fromEntries(fields.map(k=>[k,args[k]])),timeZone:args.timeZone??'Asia/Shanghai',
            ...(Object.hasOwn(args,'resourceId')&&{resourceId:args.resourceId})}};
    }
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

function originals(ids, bytes, previousDraftSku) {
    let total = 0;
    const prior = previousDraftSku === undefined ? undefined : native.readJsoPreviousDraftImages(previousDraftSku, ids, bytes);
    if (prior === null) throw Object.assign(new Error('ATTACHMENT_NOT_ALLOWED'),{code:'ATTACHMENT_NOT_ALLOWED'});
    return ids.map((sourceId,index) => {
        const item = prior ? prior[index] : native.readWorkAttachment(sourceId, bytes);
        const blob = item?.blob, name = item?.attachment?.name;
        if (blob?.hash !== sourceId.slice(11) || !imageType.test(blob?.type ?? '') ||
            !Number.isSafeInteger(blob.size) || blob.size < 1 || blob.size > maxImage ||
            (total += blob.size) > maxImages || typeof name !== 'string' || !name || name.length > 240 ||
            name.trim() !== name || /[\u0000-\u001f\u007f<>:"/\\|?*]/u.test(name)) throw denied();
        if (bytes && (!Buffer.isBuffer(item.bytes) || item.bytes.length !== blob.size ||
            createHash('sha256').update(item.bytes).digest('hex') !== blob.hash)) throw denied();
        return { sourceId, name, type: blob.type, sha256: blob.hash, ...(bytes&&{data:item.bytes.toString('base64')}) };
    });
}

function checkedRange(body, query) {
    const day=86400000, offset=8*3600000;
    const localMidnight=value=>{
        if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/u.test(value))return NaN;
        const ms=Date.parse(value+'T00:00:00+08:00');
        return Number.isFinite(ms)&&new Date(ms+offset).toISOString().slice(0,10)===value?ms:NaN;
    };
    const utc=value=>{
        const ms=typeof value==='string'?Date.parse(value):NaN;
        return Number.isFinite(ms)&&new Date(ms).toISOString()===value?ms:NaN;
    };
    const observed=utc(body.observedAt), from=localMidnight(body.startDate), to=localMidnight(body.endDate);
    const n=1+(to-from)/day;
    if(body.resourceId!==query.resourceId||body.businessTimeZone!=='Asia/Shanghai'||body.mode!==query.mode||body.snapshotOnly!==true||
      !Number.isFinite(observed)||!Number.isInteger(n)||n<1||n>7||!Array.isArray(body.days)||body.days.length!==n)
        throw Error('JSO_ORDER_RESULT_UNKNOWN');
    if(query.mode==='range'){
        if(body.startDate!==query.startDate||body.endDate!==query.endDate)throw Error('JSO_ORDER_RESULT_UNKNOWN');
    }else{
        const today=Math.floor((observed+offset)/day)*day-offset;
        const dayShift=['今天','明天','后天'].indexOf(query.date);
        const weekShift=query.mode==='week'?['本周','下周'].indexOf(query.date):-1;
        const anchor=weekShift>=0?today+weekShift*7*day:dayShift>=0?today+dayShift*day:localMidnight(query.date);
        const monday=anchor-((new Date(anchor+offset).getUTCDay()+6)%7)*day;
        if(query.mode==='day'?(n!==1||from!==anchor):(n!==7||from!==monday))throw Error('JSO_ORDER_RESULT_UNKNOWN');
    }
    const days=body.days.map((entry,i)=>{
        const start=from+i*day,end=start+day;
        if(localMidnight(entry?.date)!==start||!Array.isArray(entry?.segments)||!entry.segments.length)
            throw Error('JSO_ORDER_RESULT_UNKNOWN');
        let at=start, previousKind;
        const label=ms=>ms===end?'24:00':new Date(ms+offset).toISOString().slice(11,23).replace(/:00\.000$/u,'').replace(/\.000$/u,'');
        const segments=entry.segments.map(span=>{
            const a=utc(span?.start),b=utc(span?.end),kind=span?.kind;
            if(!['booked','buffer','held','free','break','off_hours'].includes(kind)||a!==at||!Number.isFinite(b)||b<=a||b>end||kind===previousKind)
                throw Error('JSO_ORDER_RESULT_UNKNOWN');
            at=b;previousKind=kind;
            return {kind,start:label(a),end:label(b)};
        });
        if(at!==end)throw Error('JSO_ORDER_RESULT_UNKNOWN');
        return {date:entry.date,segments};
    });
    return {ok:true,mode:query.mode,businessTimeZone:body.businessTimeZone,startDate:body.startDate,endDate:body.endDate,days,
        observedAt:body.observedAt,snapshotOnly:true};
}

function scopedQuery(args,query,cfg) {
    if(args.command===calendarRange&&query.resourceId===undefined&&cfg.resourceIds.length===1)
        query={...query,resourceId:cfg.resourceIds[0]};
    if([calendar,calendarRange,reschedule].includes(args.command)&&!cfg.resourceIds.includes(query.resourceId))throw denied();
    return query;
}

function checkedExactSchedule(body,args,query){
    const unknown=()=>{throw Error('JSO_ORDER_RESULT_UNKNOWN');};
    const instant=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
    const revision=value=>Number.isSafeInteger(value)&&value>=0;
    if(args.command===prepareSchedule){
        const p=body.preview;
        const fields=['requestId','resourceId','timeZone','date','windowStart','windowEnd'];
        if(body.state!=='exact_preview'||body.requiresOwnerConfirmation!==true||!p||
            fields.some(k=>p[k]!==query[k])||typeof p.operationId!=='string'||!scheduleOperation.test(p.operationId)||
            typeof p.previewDigest!=='string'||!/^sha256:[a-f0-9]{64}$/u.test(p.previewDigest)||
            !['expectedScheduleRevision','expectedProjectionRevision','bufferAfterMinutes'].every(k=>revision(p[k]))||
            !instant(p.plannedStart)||!instant(p.plannedEnd)||p.bufferAfterMinutes>1440||
            Date.parse(p.plannedStart)!==Date.parse(query.date+'T'+query.windowStart+':00+08:00')||
            Date.parse(p.plannedEnd)!==Date.parse(query.date+'T'+query.windowEnd+':00+08:00'))return unknown();
        return {ok:true,state:'exact_preview',requiresOwnerConfirmation:true,preview:Object.fromEntries([
            ...fields,'operationId','previewDigest','expectedScheduleRevision','expectedProjectionRevision','bufferAfterMinutes'
        ].map(k=>[k,p[k]]))};
    }
    if(body.state==='not_observed')return {ok:true,confirmed:false,state:'not_observed',operationId:args.operationId};
    const r=body.receipt;
    if(body.state!=='scheduled'||body.operationId!==args.operationId||!r||
        !['resourceId','requestId','scheduleItemId'].every(k=>typeof r[k]==='string'&&orderKey.test(r[k]))||
        !['plannedStart','plannedEnd','currentStart','currentEnd','decidedAt'].every(k=>instant(r[k]))||r.plannedEnd<=r.plannedStart||
        !['bufferAfterMinutes','currentBufferAfterMinutes','scheduleRevision'].every(k=>revision(r[k]))||
        r.bufferAfterMinutes>1440||r.currentBufferAfterMinutes>1440||!['confirmed','cancelled'].includes(r.currentScheduleState)||
        query&&(r.requestId!==query.requestId||r.resourceId!==query.resourceId||r.bufferAfterMinutes!==query.bufferAfterMinutes||
          Date.parse(r.plannedStart)!==Date.parse(query.date+'T'+query.windowStart+':00+08:00')||
          Date.parse(r.plannedEnd)!==Date.parse(query.date+'T'+query.windowEnd+':00+08:00')||
          r.scheduleRevision!==query.expectedScheduleRevision+1))return unknown();
    const beijing=iso=>new Date(Date.parse(iso)+8*3600000).toISOString().slice(0,23)+'+08:00';
    return {ok:true,state:'scheduled',operationId:body.operationId,receipt:{...Object.fromEntries([
        'resourceId','requestId','scheduleItemId','plannedStart','plannedEnd','bufferAfterMinutes','scheduleRevision',
        'currentStart','currentEnd','currentBufferAfterMinutes','currentScheduleState','decidedAt'
    ].map(k=>[k,r[k]])),businessTimeZone:'Asia/Shanghai',
        localStart:beijing(r.plannedStart),localEnd:beijing(r.plannedEnd),localReservedUntil:beijing(new Date(Date.parse(r.plannedEnd)+r.bufferAfterMinutes*60000).toISOString()),
        currentLocalStart:beijing(r.currentStart),currentLocalEnd:beijing(r.currentEnd)}};

}

function checked(body, args, ownerId, query) {
    if (body?.ok === false && /^[A-Z_0-9]{3,100}$/u.test(body.code)) return { ok: false, code: body.code,
        ...(Number.isSafeInteger(body.previousUploads) && { previousUploads: body.previousUploads }) };
    if (body?.ok !== true) throw Error('JSO_ORDER_RESULT_UNKNOWN');
    const unknown = () => {throw Error('JSO_ORDER_RESULT_UNKNOWN');};
    if(isExactSchedule(args))return checkedExactSchedule(body,args,query);
    if(args.command===calendarRange)return checkedRange(body,query);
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
    const purpose=args.command===prepareSchedule?'jso-exact-schedule-preview-v1':isExactSchedule(args)?'jso-exact-schedule-v1':
        [calendar,calendarRange].includes(args.command)?'jso-calendar-preview-v1':args.command===inspect?'jso-order-inspect-v1':
        editing?'jso-order-edit-v1':args.command===reschedule?'jso-reschedule-preview-v1':
        args.command===progress?'jso-shooting-progress-v1':registering?'jso-delivery-registration-v1':'jso-pending-order-v1';
    const base='/'+encodeURIComponent(args.operationId??'calendar-preview');
    const path=args.command===prepareSchedule?'/preview_exact_schedule':isExactSchedule(args)?base+'/exact_schedule':
        [calendar,calendarRange].includes(args.command)?'/preview_calendar':args.command===progress?'/shooting_progress':
        args.command===reschedule?base+'/preview_reschedule':registering?base+'/delivery_registration':
        base+(editing||args.command===inspect?'/edit':'');
    const url=new URL(cfg.endpoint+path);
    if(query)url.searchParams.set('query',JSON.stringify(query));
    const payload = Buffer.from(JSON.stringify({ purpose, ownerId: cfg.ownerId, workId,
        operationId: args.operationId??(args.command===prepareSchedule?'exact-slot-preview':args.command===progress?'shooting-progress':args.command===calendarRange?'calendar-range':'calendar-preview'), resourceIds: cfg.resourceIds, method, intentDigest: operationIntent,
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
    describeScope() { return null; }, // A workspace grant does not include this resource.
    async assertCoreAuthority(args) {
        if(isExactSchedule(args)){
            const {cfg}=scope(args);
            normalizeExactSchedule(args,cfg);
            return;
        }
        if (args?.command===write && native.hasWorkToolWrite(tool)) throw denied();
        if (args?.command === draft || isNaturalCreate(args)) {
            const {workId}=scope(args);
            const value=naturalIntake(args,workId);
            if (args.command===write) readyIntake(value);
            return;
        }
        if (args?.command === calendar) {
            const { cfg } = scope(args);
            normalizeCalendar(args, cfg);
            return;
        }
        const { ids,query } = normalize(args);
        const {cfg}=scope(args);
        scopedQuery(args,query,cfg);
        if (ids) originals(ids, false);
    },
    async processToolCall(args, context = {}) {
        if(isExactSchedule(args))return exactScheduleCall(args,context);
        if (args?.command === draft) {
            const {workId}=scope(args);
            const value=naturalIntake(args,workId);
            native.restrictResultBroadcast();
            return {status:'success',result:intakeView(value)};
        }
        if (isNaturalCreate(args)) {
            const {workId}=scope(args);
            const value=naturalIntake(args,workId);
            readyIntake(value);
            // The trusted approval still binds original flat arguments and the Work.
            // Use the same canonical payload and operation ID for dispatch and lookup.
            native.restrictResultBroadcast();
            return executeWrite({command:write,operationId:value.submission.operationId},context,
                {submission:value.submission,ids:value.ids,previousDraftSku:value.reuse ? value.submission.sku : undefined});
        }
        if (args?.command === calendar) {
            const { cfg } = scope(args);
            const { query, issue } = normalizeCalendar(args, cfg);
            native.restrictResultBroadcast();
            if (issue) return { status: 'success', result: { ok: false, code: issue,
                ...(issue === 'JSO_CALENDAR_RESOURCE_REQUIRED' && { authorizedResourceIds: cfg.resourceIds }) } };
            return { status: 'success', result: await exchange({ command: calendar },context,undefined,digestPacket(query),query) };
        }
        const { ids, submission,query:rawQuery,change } = normalize(args);
        const {cfg}=scope(args);
        const query=scopedQuery(args,rawQuery,cfg);
        native.restrictResultBroadcast();
        if ([read,editRead,deliveryRead].includes(args.command)) return {status:'success',result:await exchange(args,context)};
        if(query)return {status:'success',result:await exchange(args,context,undefined,digestPacket(query),query)};
        return executeWrite(args,context,{submission,ids,change});
    }
};

async function exactScheduleCall(args,context){
    const {cfg}=scope(args);
    const {wire,commandBody,issue}=normalizeExactSchedule(args,cfg);
    native.restrictResultBroadcast();
    if(issue)return {status:'success',result:{ok:false,code:issue}};
    if(args.command===prepareSchedule)return {status:'success',result:await exchange(wire,context,undefined,digestPacket(commandBody),commandBody)};
    if(args.command===scheduleReceipt)return {status:'success',result:await exchange(wire,context)};
    native.assertTrustedToolApproval(tool);
    if(!native.claimWorkToolWrite(scheduleFence))throw denied();
    const approvedIntent=digestPacket(commandBody);
    try {
        return {status:'success',result:await exchange(wire,context,commandBody,approvedIntent,null,commandBody)};
    } catch {
        // A lost POST has at most one read-back with the original signed
        // intent. Never dispatch another POST, even if another model asks.
        try {
            const result=await exchange(wire,context,undefined,approvedIntent,null,commandBody);
            if(result.state==='scheduled')return {status:'success',result};
        }catch { /* no confirmed outcome */ }
        return {status:'success',result:{ok:false,state:'unknown',code:'JSO_ORDER_RESULT_UNKNOWN',
            operationId:wire.operationId,next:'read_original_receipt_only'}};
    }
}

async function executeWrite(args,context,{submission,ids,change,previousDraftSku}) {
    native.assertTrustedToolApproval(tool);
    if (args.command===write && !native.claimWorkToolWrite(tool)) throw denied();
    const packet=change??{submission,images:originals(ids,true,previousDraftSku)};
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
        if (args.command===write && args.operationId.startsWith('JSO-NATURAL:')) {
            return {status:'success',result:{ok:false,state:'unknown',code:'JSO_ORDER_RESULT_UNKNOWN',
                operationId:args.operationId, next:'read_original_receipt_only'}};
        }
        throw Error('JSO_ORDER_RESULT_UNKNOWN');
    }
}
