'use strict';
const {validSignedModel}=require('@vcp/core-rules/signed-model');

const {digest}=require('../approvalReceiptAuthority');
const {fail}=require('./store');
const inbox=require('./inbox');
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const requireValid=(ok,code='ACTIVITY_FENCED')=>{if(!ok)throw fail(code);};
const active=new Set(['queued','running','waiting_approval','cancelling']);
// Only stable pre-dispatch codes may cross the private turn boundary.
const safeBlocks=new Set(['ACTIVITY_PERSONA_UNAVAILABLE','ACTIVITY_PERSONA_CHANGED',
    'ACTIVITY_CHANNEL_CHANGED','ACTIVITY_FENCED','RESPONSIBILITY_RECEIPT_UNCONFIRMED',
    'WRITE_AUTHORITY_RECEIPT_INVALID']);
const blockCode=code=>safeBlocks.has(code)?code:'ACTIVITY_PREFLIGHT_FAILED';
const day=86400000;
// TimeGrain leisure floor. On the continuous switch, quiet ends this turn,
// not the setting. A signed opening keeps its original stop semantics.
const floorInterval=48*3600000;
const busyChat=15*60000;
function floorEvent(item) {
    if(!item.policy.nativeOwner || item.policy.until!==8640000000000000 ||
        item.state!=='enabled' || item.pending || item.event ||
        !(item.outcome==='done' || (item.setting===true && item.outcome==='quiet')) ||
        item.last?.choice!==item.outcome || !item.last.work || !Number.isSafeInteger(item.last.at))return;
    return {key:digest(['floor',item.id,item.last.work]),at:item.last.at+floorInterval,cause:'floor'};
}
const principal=id=>'r3:activity:'+id;
const keyFor=(storage,owner,id)=>'private_'+digest([storage,owner,id]);
// Legacy setting pins one provider. Additional recipients require live grants.
const publicSearchOrigin='https://api.anysearch.com';
const operations={
    activityWeb:['enabled','paused'],activityShare:['enabled','paused'],
    activityGrant:['off','revoked'],activityPause:['enabled'],activityResume:['paused'],
    activityRevoke:['enabled','paused'],activityRenew:['enabled','paused'],activityWindow:['enabled']
};

// One scope per Owner in this isolated edition. The signed route identifies
// the desktop ingress only. Neither the trigger nor the Work needs a Topic.
class Activity {
    constructor(engine){
        this.engine=engine;
        this.store=engine.store;
        this.core=engine.core;
        this.domain=engine.domain;
        // A failed preflight is not consumption. Retry only on restart or
        // a newer control revision, or once the signed model is restored.
        this.blocked=new Map();
    }
    modelChanged(owner,model){
        if(this.engine.closed || owner!==this.engine.spaceOwner || !this.blocked.has(owner))return;
        try{
            const item=this.get(owner);
            if(!item || this.blocked.get(owner)!==item.version || item.outcome!=='blocked' ||
                !item.event || item.pending || (!item.setting && item.policy.model!==model) || item.event.at>=item.policy.until)return;
            // This is a hint, never an admission. Recheck the signer, grant, deadline,
            // endpoint and owner here and again in advance() with the original key.
            this.check(item);
            this.blocked.delete(owner);
            this.engine.schedule();
        }catch{
            // A failed check must not undo the saved Agent definition or create a new event.
        }
    }
    get(owner){
        const row=this.store.db.prepare('SELECT body FROM activity WHERE owner=?').get(owner);
        return row && JSON.parse(row.body);
    }
    save(item){
        const write=()=>this.store.db.prepare('INSERT INTO activity VALUES (?,?) ON CONFLICT(owner) DO UPDATE SET body=excluded.body')
            .run(item.owner,JSON.stringify(item));
        if(this.store.db.isTransaction)write();
        else this.store.write(write);
    }
    memoryAccess(owner,fence){
        const {createWorkAuthority}=require('../../core/nativeCapabilityGrants');
        const {core}=this;
        const {agentAlias}=this.owner(owner);
        const authority=createWorkAuthority(core.readNativeGrants,core.workspace,owner,fence,
            {kind:'owner',...(agentAlias && {alias:agentAlias})});
        // A readable/shared folder is not proof of personal ownership.
        const folder=authority.personalFolder();
        if(!folder || !authority.ownsDiary(folder))return;
        const pm=core.runner.chat.config.pluginManager;
        const rag=pm.messagePreprocessors.get('RAGDiaryPlugin');
        if(!rag || !pm.plugins.has('RAGDiaryPlugin') ||
            rag!==require.cache[require.resolve('../../Plugin/RAGDiaryPlugin/RAGDiaryPlugin')]?.exports)return;
        const reader=rag.directDiaryTextProcessor;
        const root=reader.personalRoot();
        if(!root)return;
        return {authority,reader,folder,binding:digest(['own-last-read-v1',core.workspace,owner,folder,root])};
    }
    memoryOffer(owner){
        try{return this.memoryAccess(owner,()=>{})?.binding;}catch{return undefined;}
    }
    projectOffer(owner){
        if(!this.engine.space || this.engine.spaceOwner!==owner)return;
        const service=this.core.runner.chat.config.pluginManager.scopedRoute?.('ProjectForge')?.service;
        if(service?.personalWorkspace===this.engine.space && service.personalOwner===owner &&
            service===require.cache[require.resolve('../../Plugin/ProjectForge/index.cjs')]?.exports)
            return this.engine.space;
    }
    webOffer(owner){
        const pm=this.core.runner.chat.config.pluginManager;
        if(pm.publicReadAvailable?.(publicSearchOrigin)) return publicSearchOrigin;
        const allowed=owner && this.core.readNativeGrants?.(this.core.workspace,owner)?.publicOrigins;
        if(Array.isArray(allowed) && pm.publicReadOrigins?.().some(origin=>allowed.includes(origin))) return true;
    }
    // Use the same paired desktop authority as an Agent configuration edit.
    // No trusted-client session, prompt-supplied capability or recipient.
    canConfigure(actor,topic){
        if(actor.kind!=='desktop' || topic.game || topic.ownerId!==this.engine.spaceOwner)return false;
        try{
            this.core.remote.live(actor.principal,'config');
            return this.domain.permitted(actor,topic);
        }catch{return false;}
    }
    toggle(actor,topic,request){
        requireValid(this.canConfigure(actor,topic) && !this.engine.closed,'ACTIVITY_UNAVAILABLE');
        requireValid(request && Object.keys(request).sort().join()==='enabled,expected,operationId' &&
            uuid.test(request.operationId) && typeof request.enabled==='boolean' &&
            Number.isSafeInteger(request.expected),'ACTIVITY_INVALID');
        const owner=topic.ownerId,{enabled,expected,operationId}=request;
        const base={kind:'activityToggle',scope:'agent-setting',operationId,expected,enabled,owner,
            topic:topic.key,principal:actor.principal,domain:this.store.id,
            storageId:this.core.store.storageId,workspace:this.core.workspace};
        const prior=this.store.prior(operationId);
        if(prior){
            requireValid(Object.entries(base).every(([k,v])=>prior[k]===v),'COMMITMENT_COMMAND_CONFLICT');
            return this.store.receipt(prior);
        }
        const old=this.get(owner);
        requireValid((old?.version??0)===expected,'ACTIVITY_CHANGED');
        const on=old?.state==='enabled' && old.policy.until>Date.now();
        requireValid(enabled!==on,'ACTIVITY_CHANGED');
        // Stopping must work even if the model or plugin is unavailable.
        if(!enabled)return this.apply({...base,id:old.id});
        requireValid(!old?.pending && old?.outcome!=='unknown','ACTIVITY_PENDING');
        const resume=old && old.state!=='revoked';
        const id=resume?old.id:operationId;
        const policy=this.policy(owner,id,8640000000000000,undefined,true,undefined,
            topic.key,this.projectOffer(owner),undefined,this.webOffer(owner),operationId);
        return this.apply({...base,id,controller:actor.principal,policy,share:true,
            // A future rest keeps its original key and time, including across restart.
            ...(!resume || !old.event ? {at:Date.now()+1000} : {})});
    }
    // Read only the latest matching wake. Never project its prompt, tool
    // arguments/results, grant, private conversation, or an unverified goal.
    receipt(item){
        const ref=item?.pending || item?.last;
        if(!ref?.work)return;
        const db=this.core.store.db, topic=this.topic(item);
        const work=db.prepare(`SELECT status FROM works WHERE id=? AND principal=? AND conversation_id=?
            AND request_id=? AND json_extract(frozen_config_json,'$.activity')=?
            AND json_extract(frozen_config_json,'$.owner')=? AND json_extract(frozen_config_json,'$.privateResult')=1`)
            .get(ref.work,topic.actor.principal,topic.key,ref.key,item.id,item.owner);
        if(!work)return;
        const actions=db.prepare('SELECT plugin_name AS name,status FROM work_invocations WHERE work_id=? ORDER BY rowid')
            .all(ref.work).map(({name,status})=>{
                const device=/__node_([a-f0-9]{16})$/.exec(name);
                const target=device?'设备 '+device[1]:'Core';
                const label=({returned:'已返回',error:'出错',dispatched:'已派发',unknown:'结果待核'})[status]||'待核';
                return {name,status,target,label};
            });
        const decision=!item.pending && ({quiet:'保持安静',rest:'选择休息',done:'本轮结束',invalid:'未确认结束方式'})[ref.choice];
        return {status:work.status,actions,...(decision && {decision})};
    }
    view(actor,topic){
        if(!['desktop','mobile'].includes(actor.kind)||this.engine.spaceOwner!==topic.ownerId)return;
        const item=this.get(topic.ownerId);
        if(this.domain.daily || item?.setting){
            const enabled=item?.state==='enabled' && item.policy.until>Date.now();
            const stopped=item?.outcome==='blocked';
            const unknown=item?.outcome==='unknown';
            const next=unknown?'等待核对，不自动重做':!enabled?(item?.pending?'正在结束本轮活动':'已关闭'):
                stopped?'派工前检查受阻':item?.pending?'正在活动':item?.event?'等待唤醒':
                item?.outcome==='failed'?'上次失败，暂无安排':'暂无唤醒安排';
            return {toggle:true,version:item?.version??0,enabled,canConfigure:this.canConfigure(actor,topic),
                next,receipt:this.receipt(item),
                waiting:!!item?.event && enabled && !stopped && !unknown && !item.pending,
                at:item?.event?.at,running:!!item?.pending && !unknown,
                ...(stopped && {blockedReason:blockCode(item.blockedReason)}),
                blocked:stopped || unknown,unknown,
                outcome:item?.outcome,lastAt:item?.last?.at,
                ...(actor.kind==='desktop' && {contact:item?.policy.contact==='owner-topic',web:!!item?.policy.publicWeb})};
        }
        if(actor.kind!=='desktop')return;
        const memoryOffer=this.memoryOffer(topic.ownerId);
        const projectOffer=this.projectOffer(topic.ownerId);
        const webOffer=this.webOffer();
        if(!item)return {webOffer,state:'off',version:0,ownerModeAvailable:true,...(projectOffer && {projectOffer}),...(memoryOffer && {memoryOffer})};
        const {state,id,version,policy}=item;
        // Explain only a pre-admission mismatch to the owner's desktop.
        // Never expose the endpoint, selected model, titles, or a private result.
        let modelMismatch=false;
        if(state==='enabled' && item.outcome==='blocked' && !item.pending && item.event && policy.until>Date.now()){
            try{modelMismatch=this.owner(item.owner).model!==policy.model;}catch{}
        }
        return {state,id,version,...(!item.pending && {webOffer}),
            ...(policy.nativeOwner && !item.pending && state!=='revoked' && policy.until>Date.now() && (!topic.game || policy.contact==='owner-topic') && {shareOffer:true}),
            ...(policy.publicWeb && state!=='revoked' && {publicWeb:policy.publicWeb}),...(state==='revoked'?{ownerModeAvailable:true,...(projectOffer && {projectOffer})}:policy.nativeOwner?{nativeOwner:true,...(policy.project && {project:policy.project})}:{}),until:policy.until,directory:policy.directory,
            ...(modelMismatch && {modelMismatch}),
            ...(state!=='revoked' && policy.contact==='owner-topic' && {shareTopic:policy.recipient}),
            ...(state==='revoked' && memoryOffer && {memoryOffer}),
            ...(state!=='revoked' && policy.memory && {memoryEnabled:true,memoryAvailable:policy.memory===memoryOffer}),
            waiting:Boolean(item.event && !['unknown','blocked'].includes(item.outcome) && state==='enabled' && policy.until>Date.now() && item.event.at<policy.until),
            needsRenewal:!!item.event && item.event.at>=policy.until,
            failed:item.outcome==='failed' && !item.event,
            blocked:['unknown','blocked'].includes(item.outcome)};
    }
    owner(id){
        const row=this.core.local.ownerRecord('agent',id);
        requireValid(row && !row.deleted && id===this.engine.spaceOwner);
        const config=JSON.parse(row.configuration);
        requireValid(typeof config.systemPrompt==='string' && !config.unavailable &&
            (!config.agentAlias || (config.promptPolicy==='native-alias-snapshot' &&
                typeof config.agentAlias==='string' && !/[\p{Cc}\p{Cf}]/u.test(config.agentAlias))),'ACTIVITY_PERSONA_UNAVAILABLE');
        return config;
    }
    // An alias is live in AgentManager. The owner row only contains the
    // prompt that happened to be current when its configuration was saved.
    async nativePersona(owner){
        const config=this.owner(owner);
        const current=await this.core.local.configValidator.refreshNativePersonas(config);
        requireValid(current.agentAlias && current.agentAlias===this.owner(owner).agentAlias,'ACTIVITY_PERSONA_CHANGED');
        return current;
    }
    workPersona(item){
        return item.policy.persona?.snapshot ?? digest(this.owner(item.owner).systemPrompt);
    }
    policy(owner,id,until,memory,nativeOwner,persona,shareTopic,project,spaceIdentity,publicWeb,shareGrant,frozenModel){
        requireValid(shareGrant===undefined || (nativeOwner && shareTopic && uuid.test(shareGrant)));
        requireValid(!publicWeb || (nativeOwner && (publicWeb===publicSearchOrigin || publicWeb===true)));
        const agent=this.owner(owner);
        const {agentAlias}=agent,model=frozenModel??agent.model;
        const host=this.core.runner.chat.config;
        const api=new URL(host.apiUrl+'/v1/chat/completions');
        requireValid(!api.username&&!api.password&&!api.search&&!api.hash&&
            (api.protocol==='https:'||api.protocol==='http:'&&api.hostname==='127.0.0.1')&&
            validSignedModel(model)&&!host.semanticModelRouter?.isRoutingModel?.(model)&&
            host.modelRedirectHandler.redirectModelForBackend(model)===model,'ACTIVITY_CHANNEL_CHANGED');
        // Preserve old decisions byte-for-byte. A desktop-persona grant cannot
        // silently pick up an alias, even when both prompts happen to match.
        return {purpose:'personal',...(publicWeb && {publicWeb}),access:nativeOwner?'owner':'read',tool:nativeOwner?'native':'R3Source',...(nativeOwner&&{nativeOwner:true}),...(project&&{project,spaceIdentity:spaceIdentity??this.engine.spaceIdentity()}),...(!nativeOwner&&{directory:inbox.directory(this.engine.root,id)}),
            ...(memory && {memory}),
            ...(agentAlias && {persona:{alias:agentAlias,...(persona?.snapshot!==undefined && {snapshot:persona.snapshot})}}),
            ...(shareGrant && {shareGrant}),recipient:shareTopic||'self',contact:shareTopic?'owner-topic':false,retention:'choice-only',model,endpoint:api.href,until};
    }
    prepare(actor,topic,request,controller){
        requireValid(!this.domain.daily && !this.get(topic.ownerId)?.setting,'ACTIVITY_USE_SWITCH');
        const {kind,operationId,expected,at,until}=request;
        const owner=topic.ownerId;
        const web=kind==='activityWeb',sharing=kind==='activityShare';
        const grant=kind==='activityGrant', renewal=kind==='activityRenew', window=kind==='activityWindow';
        requireValid(Object.hasOwn(operations,kind) && actor.kind==='desktop' && this.domain.permitted(actor,topic) &&
            uuid.test(operationId) && Number.isSafeInteger(expected) && (grant || uuid.test(request.id)) &&
            Object.keys(request).sort().join()===['kind','operationId','expected',...(!grant?['id']:[]),...(grant&&request.nativeOwner===true?['nativeOwner']:[]),
                ...(web||grant&&request.nativeOwner===true&&request.publicWeb===publicSearchOrigin?['publicWeb']:[]),
                ...(grant&&request.nativeOwner===true&&typeof request.project==='string'?['project']:[]),
                ...(sharing||grant&&request.nativeOwner===true&&request.share===true?['share']:[]),...(grant&&Object.hasOwn(request,'memory')?['memory']:[]),
                ...(grant||window?['at']:[]),...(grant||renewal?['until']:[])].sort().join(),'ACTIVITY_INVALID');
        const id=grant?operationId:request.id;
        const base={...request,id,owner,controller,topic:topic.key,workspace:this.core.workspace,storageId:this.core.store.storageId,
            domain:this.store.id,principal:actor.principal,scope:'personal-activity-v1'};
        const prior=this.store.prior(operationId);
        if(prior){
            requireValid(prior.publicWeb===request.publicWeb && prior.project===request.project && prior.share===request.share && prior.nativeOwner===request.nativeOwner && prior.memory===request.memory && Object.entries(base).every(([k,v])=>prior[k]===v),'COMMITMENT_COMMAND_CONFLICT');
            return prior;
        }
        const old=this.get(owner),now=Date.now();
        requireValid((old?.version??0)===expected && operations[kind].includes(old?.state||'off') &&
            (!old || this.domain.canManage(old,base) && (grant||old.id===id)),'ACTIVITY_CHANGED');
        if(grant)requireValid(!old?.pending,'ACTIVITY_PENDING');
        if(sharing)requireValid((!request.share || !topic.game) && !old.pending && old.policy.nativeOwner && old.policy.until>now &&
            typeof request.share==='boolean' && request.share!==(old.policy.contact==='owner-topic'),'ACTIVITY_PENDING');
        if(web)requireValid(!old.pending && old.policy.nativeOwner && old.policy.until>now &&
            (request.publicWeb===false?!!old.policy.publicWeb:!old.policy.publicWeb),'ACTIVITY_PENDING');
        if((web && request.publicWeb!==false) || (grant && request.publicWeb))
            requireValid(request.publicWeb===publicSearchOrigin && request.publicWeb===this.webOffer(),'ACTIVITY_WEB_UNAVAILABLE');
        if(request.nativeOwner)requireValid(!Object.hasOwn(request,'memory'),'ACTIVITY_INVALID');
        if(grant && request.project!==undefined)
            requireValid(request.project && request.project===this.projectOffer(owner),'ACTIVITY_PROJECT_UNAVAILABLE');
        const standing=grant && request.nativeOwner && until===8640000000000000;
        if((grant||renewal) && !standing)requireValid(Number.isSafeInteger(until)&&until>now&&until<=now+30*day&&
            (grant||until>old.policy.until),'ACTIVITY_DEADLINE');
        if(grant||window)requireValid(grant&&at===null || Number.isSafeInteger(at)&&at>now&&at<(until??old.policy.until),'ACTIVITY_WINDOW');
        if(window)requireValid(!old.event && !old.pending && !['unknown','blocked'].includes(old.outcome),'ACTIVITY_PENDING');
        if(grant && Object.hasOwn(request,'memory'))
            requireValid(typeof request.memory==='string' && request.memory===this.memoryOffer(owner),'ACTIVITY_MEMORY_UNAVAILABLE');
        const policy=grant?this.policy(owner,id,until,request.memory,request.nativeOwner,undefined,request.share?topic.key:undefined,request.project,undefined,request.publicWeb):{...old.policy,...(renewal&&{until})};
        if(web){
            if(request.publicWeb)policy.publicWeb=request.publicWeb;
            else delete policy.publicWeb;
        }
        if(sharing){
            policy.contact=request.share?'owner-topic':false;
            policy.recipient=request.share?topic.key:'self';
            if(request.share)policy.shareGrant=operationId;
            else delete policy.shareGrant;
        }
        if(web||sharing||renewal||window||kind==='activityResume')
            requireValid(digest(this.policy(owner,id,policy.until,policy.memory,policy.nativeOwner,policy.persona,policy.contact==='owner-topic'?policy.recipient:undefined,policy.project,policy.spaceIdentity,policy.publicWeb,policy.shareGrant))===digest(policy),'ACTIVITY_CHANNEL_CHANGED');
        return {...base,policy};
    }
    apply(d){
        let cancel;
        const receipt=this.store.command(d,()=>{
            const {owner,id,kind,operationId,controller,policy}=d;
            const toggle=kind==='activityToggle';
            const item=kind==='activityGrant' || (toggle && d.enabled && id===operationId)
                ? {id,owner,controller,state:'enabled',policy,grant:operationId}:this.get(owner);
            if(toggle){
                item.setting=true;
                if(d.enabled){
                    Object.assign(item,{controller,policy,state:'enabled',grant:operationId});
                    if(item.outcome==='blocked')delete item.outcome;
                    delete item.blockedReason;
                }
            }
            if(kind==='activityGrant' && !policy.nativeOwner)inbox.ensure(this.engine.root,id);
            // A newly signed window can bind updated text for the same alias.
            // Never mutate the original decision or revive its consumed event.
            if(kind==='activityWeb'||kind==='activityShare'||kind==='activityRenew'||(kind==='activityWindow' && policy.persona?.snapshot!==item.policy.persona?.snapshot)){
                item.policy=policy;item.grant=operationId;item.controller=controller;
            }
            if(d.at!=null){
                item.event={key:digest([owner,id,operationId]),at:d.at,cause:kind==='activityGrant'?'first':'window'};
                delete item.outcome;
            }
            if(kind==='activityResume')item.state='enabled';
            if(kind==='activityPause'||kind==='activityRevoke'||(toggle && !d.enabled)){
                item.state=kind==='activityRevoke'?'revoked':'paused';
                if(item.pending){
                    item.pending.stopped=true;
                    // A damaged receipt must not disable the stop control.
                    try{cancel=this.lookup(item);}catch{item.outcome='unknown';}
                }
                if(item.state==='revoked')delete item.event;
            }
            item.version=d.expected+1;
            this.save(item);
            return {id,operationId,state:item.state,version:item.version};
        },d.kind==='activityToggle' && d.enabled ? ()=>{
            // Read back BOTH rows in the same transaction. Never dispatch here.
            try {
                const saved=this.get(d.owner);
                this.check(saved);
                this.workPersona(saved);
            } catch(error) {
                if(error.code?.startsWith('SQLITE'))throw error;
                throw fail(blockCode(error.code));
            }
        } : undefined);
        if(cancel)this.core.runner.cancel(cancel.conversation_id,cancel.id);
        this.engine.schedule();
        return receipt;
    }
    check(item){
        requireValid(!this.engine.closed && item?.state==='enabled' && item.policy.until>Date.now());
        const d=this.store.prior(item.grant);
        // Existing daily records keep their original scope and exact wake. Their
        // anchored receipts remain evidence even without an active signing key.
        const valid=d?.scope==='agent-setting'
            ? item.setting && d.kind==='activityToggle' && d.enabled && d.controller===d.principal
            : d?.scope==='personal-activity-v1' && (this.domain.daily ?
                item.owner===this.domain.daily.ownerId : this.domain.validSigner(d.controller,d.principal,item.owner));
        requireValid(valid &&
            d.owner===item.owner && d.controller===item.controller && d.id===item.id && d.domain===this.store.id &&
            d.storageId===this.core.store.storageId && d.workspace===this.core.workspace &&
            digest(d.policy)===digest(item.policy));
        const p=item.policy;
        const current=this.policy(item.owner,item.id,p.until,p.memory,p.nativeOwner,p.persona,
            p.contact==='owner-topic'?p.recipient:undefined,p.project,p.spaceIdentity,p.publicWeb,p.shareGrant,
            item.setting && item.pending ? item.pending.model??p.model : undefined);
        requireValid(current.persona?.alias===p.persona?.alias,'ACTIVITY_PERSONA_CHANGED');
        // Only the switch follows the owner's validated model on a new wake.
        // The endpoint, signed grants and in-flight requests remain pinned.
        requireValid(digest(d.scope==='agent-setting'?{...current,model:p.model}:current)===digest(p),'ACTIVITY_CHANNEL_CHANGED');
        this.store.receipt(d);
        return current.model;
    }
    // Bind delivery to the enabling chat. A later enable must not revive
    // a timer from a prior setting, even for the same recipient.
    shareTarget(work){
        const cfg=JSON.parse(work.frozen_config_json);
        const item=this.get(cfg.owner);
        this.check(item);
        const shareGrant=item.policy.shareGrant;
        const grant=this.store.prior(shareGrant??item.id);
        const origin=this.topic(item);
        requireValid(item.policy.nativeOwner && item.policy.contact==='owner-topic' && grant?.share===true &&
            grant.id===item.id && grant.operationId===(shareGrant??item.id) &&
            (shareGrant ? (grant.kind==='activityShare' || grant.kind==='activityToggle' && grant.enabled) && grant.policy.shareGrant===shareGrant &&
                Number.isSafeInteger(cfg.version) && cfg.version>grant.expected : grant.kind==='activityGrant') &&
            grant.owner===item.owner && (grant.controller===item.controller || this.domain.recordedDecision(grant,item)) &&
            grant.topic===item.policy.recipient && grant.policy.recipient===grant.topic &&
            grant.policy.contact===item.policy.contact && grant.workspace===this.core.workspace &&
            grant.storageId===this.core.store.storageId && grant.domain===this.store.id &&
            cfg.activity===item.id && cfg.privateResult===true && cfg.persona===this.workPersona(item) &&
            work.conversation_id===origin.key && work.principal===origin.actor.principal);
        this.store.receipt(grant);
        const authority=this.domain.daily ? this.store.prior(item.grant) : grant;
        const actor=this.core.liveActor(authority.principal,'execute');
        const target=this.core.topic(actor,grant.workspace,grant.topic,'execute');
        requireValid(actor.kind==='desktop' && target.ownerType==='agent' && target.ownerId===item.owner &&
            !target.game && this.domain.permitted(actor,target));
        return {...target,actor};
    }
    // A ToolBox timed call can outlive the private Work. Bind its exact payload
    // to the admission receipt and check the live grant again at delivery.
    timedTarget(work,task,admit=false){
        const target=this.shareTarget(work);
        const {tool_name:name,arguments:args}=task.tool_call;
        const item=this.get(target.ownerId);
        requireValid(name==='TopicSponsor' && Date.parse(task.scheduledLocalTime)<item.policy.until &&
            task.principal===work.principal && task.conversation===work.conversation_id && task.workId===work.id);
        this.noteText(args,target);
        const input={task,target:target.key};
        const key='schedule_'+task.requestId;
        if(admit){
            this.load(work);
            this.core.store.command(work.principal,key,input,()=>({accepted:true}));
        }else requireValid(work.status==='completed' && this.core.store.replay(work.principal,key,input)?.accepted);
        return target;
    }
    noteText(args,target){
        requireValid(args?.command==='ReplyToTopic' && typeof args.message==='string' &&
            args.message.trim() && args.message.length<=12000 &&
            (args.topic_id===undefined || args.topic_id===target.key) &&
            Object.keys(args).every(k=>['command','message','topic_id','timely_contact','maid','__vcp_timed_call','project_file','project_sha256'].includes(k)) &&
            (args.project_file===undefined || !args.timely_contact && !args.__vcp_timed_call),
            'ACTIVITY_NOTE_INVALID');
        return args.message.trim();
    }
    deliverNote(work,invocation,args,task){
        const {store,runner}=this.core;
        const live=store.work(work.id);
        if(!task)this.load(live);
        const target=task?this.timedTarget(live,task):this.shareTarget(live);
        const content=this.noteText(args,target);
        if(args.project_file!==undefined){
            const turn=require('../requestExecutionContext').currentResearch();
            return require('../projectArtwork').post(this.core,work,invocation,args,target,()=>{
                const current=store.work(work.id);
                this.load(current);
                requireValid(!runner.draining && current.status==='running' && !task && store.db.prepare(
                    "SELECT 1 FROM work_invocations WHERE id=? AND work_id=? AND plugin_name='TopicSponsor' AND status='dispatched'"
                ).get(invocation.invocationId,work.id));
                turn.checkNoteHead(args);
                return this.shareTarget(current);
            });
        }
        const {key,ownerId}=target;
        const id='note_'+digest([work.id,content,task?.taskId||'now']);
        const receipt=store.command(work.principal,id,{key,content},()=>{
            requireValid(!runner.draining && (task || live.status==='running') &&
                store.db.prepare("SELECT 1 FROM work_invocations WHERE id=? AND work_id=? AND plugin_name='TopicSponsor' AND status='dispatched'")
                    .get(invocation.invocationId,work.id));
            store.ensureConversation(target);
            // Native self-post: one assistant entry, no synthetic user or new Work.
            const seq=store.insertMessage({id,key,role:'assistant',content,
                senderName:this.owner(ownerId).name,historyMetadata:{sponsorId:ownerId,isPluginReply:true}});
            return {messageId:id,seq};
        });
        runner.publish(key,'change_seq',{seq:receipt.seq});
        return {status:'success',result:{...receipt,delivered:true,triggerPolicy:'none'}};
    }
    topic(item){
        return {key:keyFor(this.core.store.storageId,item.owner,item.id),ownerId:item.owner,workspace:this.core.workspace,
            ownerType:'agent',actor:{kind:'activity',ownerId:item.owner,principal:principal(item.id)}};
    }
    matches(item,work){
        const topic=this.topic(item),config=JSON.parse(work.frozen_config_json);
        return work.principal===topic.actor.principal && work.conversation_id===topic.key && work.user_message_id===null &&
            work.group_ordinal===null && work.request_id===item.pending?.key && config.activity===item.id &&
            config.owner===item.owner && config.version===item.pending.version && config.privateResult===true &&
            config.model===(item.pending.model??item.policy.model) && config.persona===item.pending.persona;
    }
    load(work){
        const item=this.get(JSON.parse(work.frozen_config_json).owner);
        this.check(item);
        requireValid(this.matches(item,work)&&!item.pending.stopped && item.pending.key===item.event?.key &&
            this.workPersona(item)===item.pending.persona);
        const topic=this.topic(item);
        // Switches bind diagnostics to the enabling chat. A legacy renewal
        // keeps its original chat even if it was renewed from another tab.
        try {
            const grant=this.store.prior(item.setting ? item.grant : item.id);
            if((grant?.kind==='activityGrant' || grant?.kind==='activityToggle') && grant.owner===item.owner && grant.id===item.id &&
                (grant.controller===item.controller || this.domain.recordedDecision(grant,item)) && grant.storageId===this.core.store.storageId &&
                grant.workspace===this.core.workspace && grant.domain===this.store.id) topic.grantTopic=grant.topic;
        } catch { /* Diagnostics never gate an authorized turn. */ }
        return {topic,item};
    }
    lookup(item){
        const {store}=this.core;
        const p=principal(item.id),key=item.pending.key;
        const receipt=store.replay(p,key,{key:this.topic(item).key,op:'send',input:{event:key}});
        if(!receipt){
            requireValid(!item.pending.work && !store.db.prepare('SELECT 1 FROM works WHERE principal=? AND request_id=?').get(p,key));
            return;
        }
        const work=store.work(receipt.workId);
        requireValid(work && this.matches(item,work) && (!item.pending.work || item.pending.work===work.id));
        return work;
    }
    // Operator-reviewed protocol stop only. The release is a Core receipt;
    // if the process exits before the anchored save, resume from that exact
    // receipt. No ordinary restart, timeout or model text can release a hold.
    resumeProtocol(version){
        const owner=this.engine.spaceOwner;
        if(!owner || !/^[0-9a-f]{64}$/.test(version))return false;
        const item=this.get(owner);
        if(!item?.policy.nativeOwner || item.state!=='enabled' || item.outcome!=='unknown' ||
            item.pending || item.event || !item.last?.work || item.last.choice || item.owner!==owner)return false;
        this.check(item);
        const {store}=this.core;
        const pending={key:item.last.key,work:item.last.work,version:item.version,persona:this.workPersona(item)};
        const work=this.lookup({...item,pending});
        if(!work || !['R3_INCOMPLETE_TOOL_TURN','ACTIVITY_NO_PROGRESS'].includes(work.error_code) || !work.dispatched ||
            work.pending_final_json || work.reply_message_id || work.external_source_json ||
            !['review_required','review_released'].includes(work.status))return false;
        const calls=store.db.prepare('SELECT id,status,error_code,effect_scope_json FROM work_invocations WHERE work_id=?').all(work.id);
        if(!calls.length || calls.some(c=>c.status!=='returned' || c.error_code ||
            (c.effect_scope_json!=null && c.effect_scope_json!=='false') ||
            store.commandReceipt(work.principal,'schedule_'+c.id)) ||
            store.db.prepare('SELECT 1 FROM core_aa_tasks WHERE work_id=?').get(work.id))return false;
        const op='protocol_review_'+work.id;
        if(work.status==='review_released' && !store.commandReceipt(work.principal,op))return false;
        const result=store.control(work.conversation_id,work.principal,op,work.id,'release',version);
        requireValid(result.status==='review_released' && result.workId===work.id && result.evidenceVersion===version);
        item.event={key:digest([op,version]),at:result.reviewedAt,cause:'protocol-review'};
        delete item.outcome;
        this.save(item);
        this.engine.schedule();
        return true;
    }
    // No R3 timer or execution queue of our own. A claimed event remains
    // recoverable by its exact Core admission key even before Work backfill.
    // Recover an already settled pre-upgrade turn without changing its Work.
    restoreFloor(){
        const item=this.engine.spaceOwner && this.get(this.engine.spaceOwner);
        if(!item || (!item.setting && !this.domain.daily))return;
        const next=floorEvent(item);
        if(!next)return;
        this.check(item);
        const pending={key:item.last.key,work:item.last.work,version:item.version,persona:this.workPersona(item)};
        const work=this.lookup({...item,pending});
        if(work?.status!=='completed')return;
        const choice=JSON.parse(this.core.store.privateOutput(work).content);
        if(choice.choice!==item.last.choice || choice.next || choice.at!==item.last.at)return;
        item.event=next;
        this.save(item);
    }
    deferForChat(item){
        const now=Date.now();
        if(item.event?.cause!=='floor' || item.event.at>now || item.pending)return false;
        const row=this.core.store.db.prepare(`SELECT max(w.created_at) latest,
            max(w.status IN ('queued','running','waiting_approval','cancelling')) busy
            FROM works w JOIN core_topics t ON t.id=w.conversation_id
            WHERE t.owner_type='agent' AND t.owner_id=? AND t.deleted=0
            AND w.user_message_id IS NOT NULL AND (w.principal GLOB 'desktop:*' OR w.principal GLOB 'mobile:*')
            AND (w.created_at>? OR w.status IN ('queued','running','waiting_approval','cancelling'))`)
            .get(item.owner,now-busyChat);
        if(!row.busy && !row.latest)return false;
        item.event.at=Math.max(row.latest+busyChat,row.busy?now+busyChat:0);
        this.save(item);
        return true;
    }
    rows(){
        return this.store.db.prepare("SELECT body FROM activity WHERE json_type(body,'$.pending')='object' OR json_type(body,'$.event')='object'")
            .all().map(row=>JSON.parse(row.body));
    }
    next(){
        let next=Infinity;
        for(const item of this.rows()){
            if(this.blocked.get(item.owner)===item.version)continue;
            if(item.pending)next=Math.min(next,this.pollAt||0);
            else if(item.state==='enabled'&&item.event.at<item.policy.until)next=Math.min(next,item.event.at);
        }
        return next;
    }
    backgroundUntil(){
        let until=0;
        for(const item of this.rows()){
            if(this.blocked.get(item.owner)===item.version)continue;
            if(item.state!=='enabled'||!item.event||item.event.at>=item.policy.until)continue;
            try{this.check(item);until=Math.max(until,item.policy.until);}catch{}
        }
        return until;
    }
    tick(){
        this.pollAt=Date.now()+750;
        for(const item of this.rows()){
            if(this.blocked.get(item.owner)===item.version)continue;
            if(!item.pending && (item.state!=='enabled'||item.event.at>Date.now()||item.event.at>=item.policy.until))continue;
            try{this.advance(item);}
            catch(e){
                if(e.code?.startsWith('SQLITE'))throw e;
                this.blocked.set(item.owner,item.version);
                item.outcome=item.pending?'unknown':'blocked';
                if(!item.pending)item.blockedReason=blockCode(e.code);
                this.save(item);
            }
        }
    }
    advance(item){
        const store=this.core.store;
        if(item.pending){
            const work=this.lookup(item);
            if(work){
                if(active.has(work.status)){
                    if(item.state!=='enabled'||item.policy.until<=Date.now())this.core.runner.cancel(work.conversation_id,work.id);
                    return;
                }
                const key=item.pending.key;
                if(work.status==='completed'){
                    const choice=JSON.parse(store.privateOutput(work).content);
                    item.last={key,work:work.id,choice:choice.choice,at:choice.at};
                    item.outcome=choice.choice==='invalid'?'failed':choice.choice;
                    if(item.state==='enabled'&&!item.pending.stopped&&choice.next)
                        item.event={key:digest([key,work.id]),at:choice.next,cause:'rest'};
                    else delete item.event;
                }else{
                    item.outcome=work.status==='review_required'?'unknown':'failed';
                    item.last={key,work:work.id};
                    delete item.event;
                }
                const stopped=item.pending.stopped;
                delete item.pending;
                if(!stopped && (item.setting || this.domain.daily)){
                    const next=floorEvent(item);
                    if(next)item.event=next;
                }
                this.save(item);
                return;
            }
            if(item.state!=='enabled'||item.pending.stopped){
                delete item.pending;
                this.save(item);
                return;
            }
        }
        const model=this.check(item);
        if(!item.pending && item.event.cause==='floor' && this.deferForChat(item))return;
        delete item.outcome;
        delete item.blockedReason;
        if(!item.pending){
            item.pending={key:item.event.key,version:item.version,persona:this.workPersona(item),...(item.setting&&{model})};
            this.save(item);
        }
        const topic=this.topic(item),request=item.pending.key;
        let result;
        try{
            result=store.admit(topic,topic.actor.principal,request,{event:request},()=>{
                this.check(item);
                // A private wake has an owner, never a chat topic. Do not
                // inherit topic-only overrides or upgrade an old read grant.
                const rules=this.core.local.ruleAuthoring;
                const fc=item.setting && item.policy.nativeOwner && item.event.cause!=='protocol-review'
                    && rules.fcFor('agent',item.owner,rules.state());
                return {config:{activity:item.id,owner:item.owner,version:item.pending.version,model,
                    ...(fc && {executionPolicy:{hostedNativeFc:fc}}),
                    persona:item.pending.persona,privateResult:true},attachments:[]};
            });
        }catch(error){
            const admitted=this.lookup(item);
            if(!admitted)throw error;
            result={workId:admitted.id};
        }
        item.pending.work=result.workId;
        this.save(item);
        this.core.runner.wake();
    }
}
module.exports={Activity};
