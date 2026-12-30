'use strict';

const { createWorkAuthority } = require('./nativeCapabilityGrants');

const native = require('../modules/requestExecutionContext');
const { retryContention, isContention, initialRateLimit, pendingRefusal, rateWait, canDiscuss } = require('./workRecovery');
const providerFailure = require('../modules/providerFailure');
const { CoreTurnSink } = require('./turnSink');
const { failure, isolatedStudioResponseReview } = require('./store');
const { planGroup, buildGroupPacket } = require('./group');

// Only for local SQLite contention. No retry wraps a provider or a tool.
const localDelays = [150, 500, 1500, 4000, 10000];

class CoreRunner {
    constructor({ store, chat, recoveryAdvice, continuity, delegateHighlights, resolveAcceptedTopic, buildPacket, sponsor, send, automaticCompaction, isCompacting, attachments, desktopContext, memoryTool, readNativeGrants, resolveAgentAlias, trajectory, authorizeProvider, recoverAuthority, isExternalWork, grantsForTopic, followup }) {
        this.store = store;

        this.followup = followup;
        if (continuity === true) this.continuity = new (require('./invocationContinuity').InvocationContinuity)(this);
        if (recoveryAdvice === true) this.advice = new (require('./recoveryAdvice').RecoveryAdvice)(this);
        this.trajectory = trajectory;
        this.chat = chat;
        this.attachments = attachments;
        this.desktopContext = desktopContext;
        this.readNativeGrants = readNativeGrants;
        this.resolveAgentAlias = resolveAgentAlias;
        this.memoryTool = memoryTool;
        this.resolveAcceptedTopic = resolveAcceptedTopic;
        this.recoverAuthority = recoverAuthority || (work => Boolean(resolveAcceptedTopic(work)));
        this.isExternalWork = isExternalWork || (() => false);
        this.grantsForTopic = grantsForTopic || (() => readNativeGrants);
        this.buildPacket = buildPacket;
        this.authorizeProvider = authorizeProvider;
        this.sponsor = sponsor;
        this.automaticCompaction = automaticCompaction;
        this.running = new Map();
        // Isolated delegation shares the real Core queue. A congested provider
        // must not monopolize it or cause a new attempt for the failed Work.
        this.backgroundDelay = new Map();
        this.observers = new Map();
        const { CoreAgentAssistant } = require('./agentAssistant');
        const publish = (key, type, value) => this.publish(key, type, value);
        this.agentAssistant = new CoreAgentAssistant({ store, chat, resolveAcceptedTopic, publish, readNativeGrants, grantsForTopic: this.grantsForTopic, resolveAgentAlias, trajectory, memoryTool });
        if (this.continuity && delegateHighlights === true)
            this.agentAssistant.highlights = new (require('./delegationHighlights').DelegationHighlights)(this);
        const { CoreFlowlock } = require('./flowlock');
        this.flowlock = new CoreFlowlock({ store, resolveTopic: resolveAcceptedTopic, send, publish, isCompacting });
    }

    assistantContext(work, topic, signal, fence) {
        return {
            assertAllowed: (args, baseName) => this.agentAssistant.assertAllowed(args, baseName),
            session: sessionId => JSON.stringify([topic.workspace, work.principal, topic.key,
                native.currentCoreNativeAuthority()?.agentId || topic.ownerId, sessionId]),
            contact: (invocation, packet, agent) => this.agentAssistant.contact(work, invocation, packet, agent, signal, fence),
            accept: (identity, alias, collaboration) => this.agentAssistant.accept(work, identity, alias, collaboration),
            control: (taskId, action) => this.agentAssistant.controlOwnedTask(work, taskId, action)
        };
    }

    persistenceStatus(key,work) {
        const pending=this.store.pendingRecovery.get(key) || this.store.pendingRecovery.get(null) ||
            (work.status==='queued' && this.claimRetry);
        if (!pending || (pending.id && pending.id!==work.id) ||
            !['running','queued','waiting_approval','cancelling'].includes(work.status)) return undefined;
        return {phase:pending.phase,state:pending.timer?'retrying':'stalled'};
    }

    deferRecovery(work,error,attempt=0) {
        const key=work?.conversation_id??null;
        const prior=this.store.pendingRecovery.get(key);
        if (this.draining || prior?.timer) return;
        const delay=localDelays[attempt];
        const entry={id:work?.id,phase:!work?'startup':work.pending_final_json?'archive':'settlement'};
        this.store.pendingRecovery.set(key,entry);
        entry.contended=isContention(error);
        if (entry.contended && delay!==undefined) {
            entry.timer=setTimeout(()=>{
                entry.timer=null;
                if (!this.draining) this.recover(work,attempt+1);
            },delay);
            entry.timer.unref();
        }
        if (work) this.publish(key,'persistence_error',{workId:work.id,
            ...(work.principal==='jsostudio:coordination' && {errorCode:'CORE_FINAL_ARCHIVE_FAILED'})});
        else for (const topic of this.observers.keys()) this.publish(topic,'persistence_error',{});
    }

    // A later authenticated send can recheck a stalled local settlement.
    // Never invoke this from status reads or a replayed request.
    recheckPersistence(key) {
        if(this.draining || this.store.db.isTransaction)return;
        const pending=this.store.pendingRecovery;
        const entry=pending.get(null) || pending.get(key);
        if(!entry?.contended || entry.timer || this.running.has(key))return;
        const target=entry.id ? this.store.work(entry.id) : null;
        if(entry.id && target?.conversation_id!==key)return;
        this.recover(target, localDelays.length);
    }

    recover(target=null,attempt=0) {
        const {db,pendingRecovery}=this.store;
        const key=target?.conversation_id??null;
        const notify=pendingRecovery.has(key);
        const affected=[];
        let reviews;
        // Do not hold the event loop for SQLite's normal 5s busy timeout on
        // each retry. No async operations run while the connection is scoped.
        const timeout=db.prepare('PRAGMA busy_timeout').get().timeout;
        try {
            db.exec('PRAGMA busy_timeout=25');
            reviews=this.store.recover(this.recoverAuthority,
                (work,content)=>!work.principal.startsWith('r3:') && !JSON.parse(work.frozen_config_json).reviewDiscussion && this.flowlock.afterFinal(work,content),work=>{
                    if (target && target.id!==work.id) return false;
                    if (this.running.has(work.conversation_id)) return false;
                    if (notify) affected.push(work);
                    return true;
                }, work=>{
                    if (!work.principal.startsWith('r3:') && !JSON.parse(work.frozen_config_json).reviewDiscussion) this.flowlock.endWork(work);
                }, id=>this.store.publishMissingReply(id, work=>this.resolveAcceptedTopic(work)?.ownerType==='agent'));
        } catch(error) {
            if (!isContention(error) && !notify) throw error;
            this.deferRecovery(target,error,attempt);
            return;
        } finally { db.exec('PRAGMA busy_timeout='+timeout); }
        pendingRecovery.delete(key);
        for (const old of affected) {
            const work=this.store.work(old.id);
            this.publish(old.conversation_id,'work_state',{workId:work.id,status:work.status,replyId:work.reply_message_id});
            if (old.pending_final_json || work.reply_message_id !== old.reply_message_id) {
                this.publish(old.conversation_id,'change_seq',{seq:this.store.head(old.conversation_id)});
                this.publish(old.conversation_id,'flowlock_state',{});
            }
        }
        for (const id of reviews) {
            const work=this.store.work(id);
            if (work && !work.reply_message_id && !work.principal.startsWith('r3:')) {
                this.advice?.start(id);
                this.agentAssistant.highlights?.start(id);
            }
        }
        if (target) {
            const work=this.store.work(target.id);
            if (work?.status==='completed') this.activateSponsored(work);
            this.wake();
            return;
        }
        const parents = this.store.db.prepare(`SELECT p.* FROM works p
            WHERE p.status='completed' AND EXISTS(SELECT 1 FROM works c
                WHERE json_extract(c.frozen_config_json, '$.sponsoredByWorkId')=p.id
                AND json_type(c.frozen_config_json, '$.sponsoredFlowlock')='object')`).all();
        for (const parent of parents) this.activateSponsored(parent);
        this.wake();
    }

    recoverExternal() {
        if (this.store.pendingRecovery.has(null)) return;
        const finalized = [];
        this.store.recover(this.recoverAuthority, (work, content) => {
            if (!work.principal.startsWith('r3:')) this.flowlock.afterFinal(work, content);
            finalized.push(work);
        }, work => this.isExternalWork(work) && !this.running.has(work.conversation_id));
        for (const work of finalized) {
            this.publish(work.conversation_id, 'change_seq', { seq: this.store.head(work.conversation_id) });
            this.publish(work.conversation_id, 'work_state', { workId: work.id, status: 'completed' });
        }
        this.wake();
    }

    activateSponsored(work) {
        try { this.flowlock.activateSponsored?.(work); }
        catch (error) { console.warn('[Core] Sponsored Flowlock:', error.code || error.name); }
    }

    publish(key, type, data) {
        for (const listener of this.observers.get(key) || []) {
            try { listener(type, data); }
            catch (error) { console.warn('[Core] observation failed', error.code || error.name); }
        }
    }

    observe(key, listener) {
        if (!this.observers.has(key)) this.observers.set(key, new Set());
        const observers = this.observers.get(key);
        observers.add(listener);
        const current = this.running.get(key);
        if (current) {
            listener('work_preview', { workId: current.id, text: current.text, ...current.speaker });
            for (const approval of current.approvals.values()) listener('approval_requested', approval);
            for (const [type, presentation] of current.presentations) listener(type, presentation);
        }
        return () => {
            observers.delete(listener);
            if (!observers.size) this.observers.delete(key);
        };
    }

    backgroundUntil(model) {
        const state=this.backgroundDelay.get(model);
        return state?.until>Date.now()?state.until:null;
    }

    deferModel(model) {
        const prior=this.backgroundDelay.get(model);
        const failures=prior && Date.now()-prior.until<300000 ? prior.failures+1 : 1;
        const delay=Math.min(300000,15000*2**Math.min(5,failures-1));
        if(prior)clearTimeout(prior.timer);
        const timer=setTimeout(()=>this.wake(),delay);
        timer.unref();
        this.backgroundDelay.set(model,{until:Date.now()+delay,failures,timer});
    }

    wake() {
        if (this.draining || this.store.pendingRecovery.has(null)) return;
        this.flowlock.schedule();
        if (this.scheduled || this.draining) return;
        this.scheduled = true;
        setImmediate(() => {
            this.scheduled = false;
            if (this.draining || this.store.pendingRecovery.has(null)) return;
            let claiming;
            try {
                const queue = this.store.db.prepare(`SELECT q.* FROM works q WHERE q.status='queued'
                    AND NOT EXISTS(SELECT 1 FROM works b WHERE b.conversation_id=q.conversation_id
                        AND (b.status IN ('running','waiting_approval','cancelling') OR
                            (b.status='review_required'
                            AND NOT (json_extract(q.frozen_config_json,'$.reviewDiscussion') IS 1
                                AND (q.principal GLOB 'desktop:*' OR q.principal GLOB 'mobile:*'))
                            AND NOT (q.principal='jsostudio:coordination' AND (${isolatedStudioResponseReview})))))
                    ORDER BY (q.principal GLOB 'r3:*'),
                        CASE WHEN q.principal GLOB 'r3:*' THEN q.rowid ELSE q.admitted_seq END,q.rowid`).all();
                let background=[...this.running.values()].filter(runtime=>runtime.background).length;
                for (const work of queue) {
                    if (this.store.pendingRecovery.has(work.conversation_id) || this.running.has(work.conversation_id) || this.isExternalWork(work) && this.recoverAuthority(work) === undefined) continue;
                    const delegated=work.principal.startsWith('r3:');
                    if(delegated && (background>=2 || this.backgroundUntil(JSON.parse(work.frozen_config_json).model)) &&
                        this.recoverAuthority(work)===true)continue;
                    claiming = work;
                    const claimed = this.store.db.prepare("UPDATE works SET status='running' WHERE id=? AND status='queued' AND (dispatched=0 OR error_code='UPSTREAM_RATE_WAIT')").run(work.id);
                    claiming = undefined;
                    if (!claimed.changes) continue;
                    const controller = new AbortController();
                    if(delegated)background++;
                    const runtime = { id: work.id, background:delegated, controller, text: '', approvals: new Map(), presentations: new Map() };
                    this.running.set(work.conversation_id, runtime);
                    runtime.done = this.run(work, runtime).catch(error => {
                        console.error('[Core] Work state could not be saved', work.id, error.code || error.name);
                        const current=this.store.work(work.id);
                        if (current && ['running','waiting_approval','cancelling'].includes(current.status))
                            this.deferRecovery(current,error);
                    }).finally(() => {
                        this.running.delete(work.conversation_id);
                        this.wake();
                        this.followup?.()?.hintReadyEvidence?.(work.conversation_id,work.id);
                    });
                }
                clearTimeout(this.claimRetry?.timer);
                this.claimRetry=undefined;
            } catch (error) {
                // Admission has already committed. On a locked claim, re-read the
                // real queue and its permissions, never call run() on a stale row.
                if (claiming && isContention(error)) {
                    const prior=this.claimRetry;
                    if (prior?.timer) return;
                    const attempt=prior?.id===claiming.id ? prior.attempt+1 : 0;
                    const delay=localDelays[attempt];
                    const entry=this.claimRetry={id:claiming.id,phase:'claim',attempt};
                    if(delay!==undefined) {
                        entry.timer=setTimeout(()=>{entry.timer=null;this.wake();},delay);
                        entry.timer.unref();
                    }
                    this.publish(claiming.conversation_id,'persistence_error',{workId:claiming.id});
                    return;
                }
                console.error('[Core] Work queue unavailable', error.code || error.name);
            }
        });
    }

    cancel(key, id) {
        const runtime = this.running.get(key);
        if (runtime?.id === id) runtime.controller.abort();
    }

    async run(work, runtime) {
        const { id, conversation_id: key } = work;
        const { signal } = runtime.controller;
        const config = JSON.parse(work.frozen_config_json);
        const followup = work.principal.startsWith('r3:');
        const temporary=followup && work.principal.startsWith('r3:activity:');
        const discussion = config.reviewDiscussion === 1;
        const delegated = followup && config.nativeWorkspace === true;
        const coordination = work.principal === 'jsostudio:coordination';
        const jsoDingTalk = work.principal.startsWith('jso-dingtalk:');
        const external = coordination || jsoDingTalk || work.principal.startsWith('order:');
        const observe = (type, data) => {
            if(temporary)return;
            if ((config.game || followup && config.privateResult) && ['delta','tool_display','work_preview'].includes(type)) return;
            const payload = { ...data, workId: id };
            if (type === 'delta') runtime.text = (runtime.text + data.text).slice(-256 * 1024);
            if (type === 'approval_requested') {
                runtime.approvals.set(data.hostApprovalRequestId, payload);
                if (this.store.work(id)?.status === 'running') this.store.setState(id, 'waiting_approval');
            }
            if (type === 'approval_settled') {
                runtime.approvals.delete(data.hostApprovalRequestId);
                if (!runtime.approvals.size && this.store.work(id)?.status === 'waiting_approval') this.store.setState(id, 'running');
            }
            this.publish(key, type, payload);
        };
        const fence = () => {
            signal.throwIfAborted();
            if (this.isExternalWork(work) && this.recoverAuthority(work) === undefined) throw failure('WORK_AUTHORITY_PENDING', 503);
            if (!this.resolveAcceptedTopic(work, runtime.speaker?.speaker) || !['running', 'waiting_approval'].includes(this.store.work(id)?.status)) throw failure('WORK_FENCED');
        };
        const bridge = {
            ...(this.continuity && { reserveObservation: (invocation,requestId,kind) =>
                this.continuity.reserve(work,invocation,requestId,kind) }),
            onToolDispatch: event => {
                fence();
                const { invocationId, pluginName } = event;
                try { require('./fileEffectFence').record(this.store, work, event, this.followup?.()); }
                catch(error){
                    if(temporary && error.code==='FILE_WRITE_REVIEW_REQUIRED')research?.noteWriteRefusal();
                    throw error;
                }
                observe('tool', { invocationId, pluginName, status: 'dispatched' });
            },
            onToolSettled: ({ invocationId, pluginName, outcome, value, errorCode, evidenceVersion, fileEffect }) => {
                const noEffect = evidenceVersion===1 && (outcome==='returned' ? errorCode==='TOOL_READ_RETURNED' :
                    outcome==='error' && errorCode!=='TOOL_PARTIAL');
                if(temporary){
                    value=undefined;
                    if(!research?.ownerAuthority){
                        fileEffect=undefined;
                        errorCode=outcome==='returned'?'TOOL_READ_RETURNED':'ACTIVITY_READ_FAILED';
                    }
                }
                const serialized = value === undefined ? null : JSON.stringify(value);
                const saved = retryContention(() => this.store.db.prepare("UPDATE work_invocations SET status=?,result_json=?,error_code=?,effect_evidence=?,effect_scope_json=coalesce(?,effect_scope_json) WHERE id=? AND work_id=? AND status='dispatched'")
                    .run(outcome, serialized, errorCode, noEffect ? 1 : null, fileEffect ? JSON.stringify(fileEffect) : null, invocationId, id), () => {
                        fence();
                        return !this.draining && !this.store.db.isTransaction;
                    });
                if (saved.changes !== 1) throw failure('TOOL_SETTLEMENT_FENCED');
                observe('tool', { invocationId, pluginName, status: outcome });
            }
        };
        let research;
        let stagingFailed = false;
        let archiveError;
        let continuation;
        let previousTurn;
        let includedCount;
        let step = work;
        const group = work.group_ordinal !== null;
        const createSink = () => new CoreTurnSink({
            signal, observe, replyDiagnostics: config.replyRecovery === 'daily-receipt-notice-v1',
            ...(followup && config.r3ProviderReceipt===1 && {providerFailure: issue => {
                fence();
                const candidates = issue.fallback ? null : native.currentDelegation()?.modelFailover?.candidates();
                this.store.recordProviderIssue(work, providerFailure.safeTracking({ ...issue, fallback: issue.fallback ||
                    (candidates ? candidates.length === 1 ? 'exhausted' : 'withheld' : 'not_authorized') },this.chat.config.apiKey));
            }}),
            present: (type, presentation) => {
                if (config.game || followup && config.privateResult) return;
                const payload = { ...presentation, workId: id };
                runtime.presentations.set(type, payload);
                this.publish(key, type, payload);
            },
            commit: content => {
                fence();
                if ((!config.game && (typeof content !== 'string' || !content.trim())) || this.store.unresolved(id)) throw failure('WORK_FINAL_UNSETTLED');
                if (discussion && /<<<\s*\[TOOL_REQUEST\]/i.test(content)) throw failure('DISCUSSION_TOOL_REQUEST_DENIED');
                if (this.store.work(id).steering_count > includedCount) {
                    continuation = { content, includedCount };
                    return false;
                }
                const checkWrite = staged => {
                    if (this.draining || this.store.db.isTransaction) return false;
                    fence();
                    const current = this.store.work(id);
                    return current.status === 'running' && current.group_step === step.group_step &&
                        !!current.pending_final_json === staged && !this.store.unresolved(id);
                };
                try {
                    if(delegated)this.followup().recordWorkspace(work,content);
                    if(temporary)content=research.record(content);
                    else research?.record(content);
                    retryContention(() => this.store.saveFinal(step, config.game ? null : content), () => checkWrite(false));
                } catch (error) {
                    stagingFailed = true;
                    throw error;
                }
                let flowlockChanged;
                let result;
                try {
                    result = retryContention(() => this.store.transaction(() => {
                        flowlockChanged = false;
                        const receipt = this.store.finish(id);
                        if (!config.game && !followup && !discussion) {
                            if (receipt.status === 'completed') flowlockChanged = this.flowlock.afterFinal(work, content);
                            else if (receipt.status === 'failed' || receipt.status === 'review_required') {
                                this.flowlock.endWork(work);
                                flowlockChanged = true;
                            }
                        }
                        return receipt;
                    }), () => checkWrite(true));
                } catch(error) {
                    archiveError=error;
                    throw error;
                }
                if (result.status === 'completed') this.activateSponsored(work);
                if (flowlockChanged) this.publish(key, 'flowlock_state', {});
                if (Number.isSafeInteger(result.seq)) this.publish(key, 'change_seq', { seq: result.seq });
                observe('work_state', result);
            }
        });
        let sink;
        let errorCode;
        const runTurn = (body, policy = config.executionPolicy) => {
            if (!config.game && policy?.hostedNativeFc !== undefined) {
                body = {...body};
                if (policy.hostedNativeFc) require('../modules/hostedNativeFc').applyHostedNativeFc(body, policy.hostedNativeFc);
                else body.vcpchatExtensions = {...body.vcpchatExtensions, hostedNativeFc:false};
            } else if (policy?.enableVcpToolInjection && !config.game) {
                // Already admitted work retains the old tool injection contract.
                const { hostedNativeToolFields } = require('../modules/nativeToolDebug');
                const fields = hostedNativeToolFields();
                body = { ...body, ...fields, vcpchatExtensions: { ...body.vcpchatExtensions, ...fields.vcpchatExtensions } };
            }
            sink = createSink();
            if (!group && !external && /^(desktop|mobile):/.test(work.principal) && !previousTurn &&
                (work.error_code===rateWait || !this.store.work(id).dispatched))
                sink.initialRateLimit = initialRateLimit(this,work,fence);
            if (followup && config.r3ProviderReceipt===1)
                sink.initialRateLimit = this.followup().initialRateLimit(work);
            if (followup && !delegated) return this.chat.executeTurn({body,signal,clientIp:null,
                authorizeTextAttempt:(url,payload)=>{
                    fence();
                    if(research) return research.seal(url,payload);
                    else this.followup().seal(work,url,payload);
                }
            },sink);
            return this.chat.executeTurn({ body, signal, clientIp: null, ...(external && {
                ...(coordination && { studioCoordination: true }),
                ...(jsoDingTalk && { jsoDingTalk: true }),
                authorizeProvider: async () => {
                    const topic = this.resolveAcceptedTopic(work);
                    if (!topic || config.agentAlias !== (coordination ? 'Kaka' : 'JSOBoard')) throw failure('WORK_AUTHORITY_REVOKED', 403);
                    const facts = await this.authorizeProvider(topic, work, signal);
                    fence();
                    return facts;
                }
            }) }, sink);
        };
        observe('work_state', { status: 'running' });
        try {
            const topic = this.resolveAcceptedTopic(work);
            if (!topic) throw failure(this.isExternalWork(work) && this.recoverAuthority(work) === undefined ? 'WORK_AUTHORITY_PENDING' : 'WORK_AUTHORITY_REVOKED');
            if (work.error_code===rateWait) {
                const saved=pendingRefusal(this.store,this.store.work(id));
                if (!saved || !canDiscuss(topic,topic.actor)) throw failure('REFUSAL_SOURCE_CHANGED');
                await require('node:timers/promises').setTimeout(Math.max(0,saved.notBefore-Date.now()),null,{signal});
                fence();
                if (!pendingRefusal(this.store,this.store.work(id))) throw failure('REFUSAL_SOURCE_CHANGED');
            }
            if (discussion) {
                sink = createSink();
                const { discuss } = require('./recoveryAdvice');
                await discuss({ runner:this, topic, work, config, signal, fence, sink });
                if (this.store.work(id).status==='completed') return;
                throw failure(sink.errorCode || 'UPSTREAM_INCOMPLETE');
            }
            if (followup && !delegated) {
                if(temporary){
                    const {PersonalTurn}=require('../modules/commitments/personalTurn');
                    research=new PersonalTurn(this.followup(),work,signal,fence);
                    research.bindOwner();
                }else if (config.research) {
                    const {Investigation}=require('../modules/commitments/investigation');
                    research=new Investigation(this.followup(),work,signal,fence);
                }
                const packet=()=>research?research.packet():this.followup().packet(work);
                const body=research?.ownerAuthority?undefined:await packet();
                fence();
                await native.runCoreTurn({workId:id,workspace:topic.workspace,signal,fence,observe,
                    trajectory:this.trajectory?.scope(topic,work,{},temporary?undefined:'reply_'+id),
                    ...(temporary?{research,bridge,...(research.ownerAuthority && {
                        coreNativeAuthority:research.ownerAuthority,
                        ...(research.current().setting && research.projectSpace() && {
                            coreAA:this.assistantContext(work,topic,signal,fence)
                        }),
                        toolBindings:this.chat.config.pluginManager.captureToolBindings?.(),
                        ...(research.current().policy.contact==='owner-topic' && {
                            coreSponsor:(invocation,args)=>{
                                research.checkNoteHead(args);
                                return research.engine.activity.deliverNote(work,invocation,args);
                            },
                            ...(this.scheduleTimed && {scheduleTimed:(task,requestId)=>{
                                research.claim(task.tool_call.tool_name,task.tool_call.arguments);
                                if(task.tool_call.tool_name==='TopicSponsor')research.checkNoteHead(task.tool_call.arguments);
                                return this.scheduleTimed(work,task,requestId);
                            }})
                        }),
                        coreMemory:(name,args,cfg)=>this.memoryTool(research.historyTopic(),name,{...args,rerank:false},{...cfg,DeepMemoExcludeCurrentTopic:false})
                    })}:research?{research,bridge,coreAA:this.assistantContext(work,topic,signal,fence),
                        coreMemory:(name,args)=>research.recall(name,args)}:{textOnly:true})},
                    async()=>{
                        const request=body??await packet();
                        fence();
                        return runTurn(request,{});
                    });
                if (this.store.work(id).status==='completed') return;
                throw failure(sink?.errorCode || 'UPSTREAM_INCOMPLETE');
            }
            if (config.game) this.desktopContext.gameNode(topic);
            if (work.error_code!==rateWait && !followup && !external && !config.game && !config.regenerateReply) await this.automaticCompaction(topic, work, config, signal, fence);
            const execute = async (agent, turn) => {
                // Admission fixed this Work's identity and prompt together. Native
                // persona edits affect later Work, not this Work's stable authority.
                const persona = { kind: 'owner', deviceScopeRequired:config.deviceScopeRequired === true,
                    ...(agent.promptPolicy === 'native-alias-snapshot' &&
                    agent.agentAlias && { alias: agent.agentAlias }) };
                const progress=this.followup?.();
                let ownerProject;
                if (!followup && !external && !group && !config.game && !config.sponsoredByWorkId &&
                    ['desktop','mobile'].includes(topic.actor?.kind) && progress?.spaceOwner===topic.ownerId) {
                    try {
                        const identity=progress.spaceIdentity();
                        ownerProject=()=>progress.ownerProject(topic.ownerId,id,identity);
                    } catch { /* Loading chat remains independent of the workspace. */ }
                }
                fence();
                return native.runCoreTurn({
                    ownerProject, workId: id, workspace: topic.workspace, clientKind: topic.actor?.kind, signal, fence, observe,
                    // A phone may select a tool recipient. It never becomes the notification desktop.
                    ...(topic.actor?.kind === 'mobile' && {toolTarget:{
                        storageId:this.store.storageId,workspace:topic.workspace,deviceId:null
                    }}),
                    toolBindings:config.toolBindings,
                    privateOwnerTurn: !followup && !external && !group,
                    // Use the same owner overrides frozen at admission as the native prompt.
                    ...(!followup && !external && !config.game && !config.sponsoredByWorkId && {
                        serverAuthRules: config.tavernRules, serverAuthScope: group ? 'group' : 'agent'
                    }),
                    ...(topic.actor?.kind === 'desktop' && {
                        notificationTarget: {
                            storageId: this.store.storageId, workspace: topic.workspace, deviceId: topic.actor.deviceId
                        }
                    }),
                    ...((external || config.proposalOnly) && { textOnly: true }),
                    ...(config.readOnlyNow && {readOnlyNow:true}),
                    ...(delegated && {delegation:this.followup().delegation(work)}),
                    trajectory: !external && this.trajectory?.scope(topic, work, {
                        kind: group ? 'group' : 'main', agentId: group ? agent.id : topic.ownerId, agentName: agent.name
                    }, config.game ? undefined : 'reply_' + id + (group ? '_' + step.group_step : '')),
                    coreNativeAuthority: createWorkAuthority(this.grantsForTopic(topic), topic.workspace, group ? agent.id : topic.ownerId, fence, persona),
                    ...(!followup && this.sponsor && !config.game && !config.sponsoredByWorkId && { coreSponsor: (invocation, args) => this.sponsor(work, invocation, args, agent) }),
                    ...(!followup && !external && !group && !config.game && !config.sponsoredByWorkId &&
                        this.timedTasks && { timed: {tasks:this.timedTasks,topic:{key:work.conversation_id},
                            actor:{principal:work.principal}} }),
                    ...(!followup && this.scheduleTimed && { scheduleTimed: (task, requestId) => this.scheduleTimed(work, task, requestId) }),
                    coreMemory: (name, args, pluginConfig) => this.memoryTool(topic, name, args, pluginConfig),
                    ...(!external && !group && ['desktop','mobile'].includes(topic.actor?.kind) && {
                        listWorkImageAttachments: () => {
                            fence();
                            // No caller-selected message ID: use only this Work's admitted submission.
                            const row = this.store.db.prepare(
                                "SELECT * FROM messages WHERE conversation_id=? AND id=? AND role='user' AND deleted=0"
                            ).get(key, work.user_message_id);
                            return row ? (this.store.message(row).attachments || []).map(item => item.id) : [];
                        },
                        readJsoPreviousDraftImages: (sku, ids, bytes) => {
                            fence();
                            const current = this.store.db.prepare(
                                "SELECT ordinal,attachments_json FROM messages WHERE conversation_id=? AND id=? AND role='user' AND deleted=0"
                            ).get(key, work.user_message_id);
                            // Never mix old references with new ones or step past an intervening user message.
                            if (!current || current.attachments_json !== '[]') return null;
                            const previous = this.store.db.prepare(
                                "SELECT id,rev,deleted FROM messages WHERE conversation_id=? AND ordinal<? AND role='user' ORDER BY ordinal DESC LIMIT 1"
                            ).get(key, current.ordinal);
                            if (!previous || previous.deleted || previous.rev !== 1) return null;
                            const candidates = this.store.db.prepare(
                                "SELECT id FROM works WHERE user_message_id=? AND conversation_id=? AND principal=? AND status='completed' AND created_at>=? LIMIT 2"
                            ).all(previous.id, key, work.principal, work.created_at - 86400000);
                            if (candidates.length !== 1) return null;
                            const invocations = this.store.db.prepare(
                                "SELECT result_json FROM work_invocations WHERE work_id=? AND plugin_name='JsoPendingOrder' ORDER BY rowid DESC LIMIT 20"
                            ).all(candidates[0].id);
                            let results;
                            try { results = invocations.map(row => JSON.parse(row.result_json)); }
                            catch { return null; }
                            // Only a previous draft, never a previously submitted or uncertain order.
                            if (!results.length || results.length === 20 || results.some(result => result?.state !== 'draft_only')) return null;
                            const draft = results[0];
                            if (draft.ok !== true || draft.order?.sku !== sku || !Array.isArray(draft.photos) ||
                                draft.photos.length < 1 || draft.photos.length > 10) return null;
                            const selected = draft.photos.map(photo => photo?.sourceId);
                            if (ids === null) return bytes ? null : selected;
                            if (selected.length !== ids.length || !ids.every((id,index) => selected[index] === id)) return null;
                            return ids.map(id => this.attachments.locate(key, previous.id, id, bytes));
                        },
                        readWorkAttachment: (attachmentId, bytes) => {
                            fence();
                            // Native ownership lookup is pinned to this Work's admitted user
                            // message. No path, topic, old message or blob URL comes from a tool.
                            return this.attachments.locate(key, work.user_message_id, attachmentId, bytes);
                        }
                    }),
                    authorizeToolRecords: ids => {
                        fence();
                        if (ids.some(id => id.startsWith('tcr-core-'))) {
                            return ids.length === 1 && require('./workRecovery').interruptedReceipt(this.store, work, ids[0]);
                        }
                        return ids.every(recordId => this.store.db.prepare(
                            `SELECT 1 FROM work_invocations i JOIN works w ON w.id=i.work_id
                            WHERE w.principal=? AND w.conversation_id=? AND i.record_id=?`
                        ).get(work.principal, key, recordId));
                    },
                    ...(config.game && { coreGame: args => this.desktopContext.gameTool(topic, config.game, agent.name, args) }),
                    coreAA: this.assistantContext(work, topic, signal, fence),
                    agentAlias: agent.agentAlias, agentPrompt: agent.systemPrompt,
                    phase: () => this.store.db.prepare('UPDATE works SET dispatched=1 WHERE id=? AND dispatched=0').run(id),
                    bridge
                }, turn);
            };
            if (group) {
                let plan = step.group_plan_json && JSON.parse(step.group_plan_json);
                if (!plan) {
                    plan = planGroup(config, this.store.history(work), work.user_message_id, signal);
                    fence();
                    this.store.db.prepare('UPDATE works SET group_plan_json=? WHERE id=?').run(JSON.stringify(plan), id);
                }
                if (!plan.length) {
                    observe('work_state', this.store.setState(id, 'completed'));
                    return;
                }
                for (const memberId of plan.slice(step.group_step)) {
                    step = this.store.work(id);
                    const member = config.agents.find(agent => agent.id === memberId);
                    runtime.text = '';
                    runtime.speaker = { step: step.group_step, speaker: memberId, speakerName: member.name || member.id };
                    fence();
                    observe('work_preview', { text: '', ...runtime.speaker });
                    await execute(member, async () => {
                        do {
                            continuation = null;
                            includedCount = this.store.work(id).steering_count;
                            let history = this.store.history(work);
                            if (config.regenerateReply) {
                                const index = history.findIndex(message => message.id === config.regenerateReply.id);
                                if (index < 0 || this.store.head(key) !== work.admitted_seq) throw failure('CORE_REGENERATION_HISTORY_CHANGED');
                                history = history.slice(0, index);
                            }
                            const view = require('../modules/nodeToolScope').withToolGuides(config, this.chat.config?.pluginManager);
                            const packet = await buildGroupPacket(topic, step, view, member, history, this.attachments, this.desktopContext);
                            fence();
                            await runTurn(packet.body);
                            if (continuation) {
                                runtime.text = '';
                                observe('work_preview', { text: '', ...runtime.speaker });
                            }
                        } while (continuation);
                    });
                    if (this.store.work(id).group_step === step.group_step) break;
                }
            } else await execute(config, async () => {
                do {
                    continuation = null;
                    includedCount = this.store.work(id).steering_count;
                    const packet = await this.buildPacket(topic, work, config, previousTurn);
                    fence();
                    await require('../modules/toolQueryDiagnostics').run(packet, () => runTurn(packet));
                    if (continuation) {
                        previousTurn = continuation;
                        runtime.text = '';
                        observe('work_preview', { text: '' });
                    }
                } while (continuation);
            });
        } catch (error) {
            errorCode = error.code || 'TURN_FAILED';
        }
        errorCode ??= sink?.errorCode;
        if (coordination && sink?.archiveFailed) errorCode = 'CORE_FINAL_ARCHIVE_FAILED';
        const state = this.store.work(id);
        if (['completed','review_required'].includes(state.status) || (state.status === 'failed' && config.regenerateReply?.expectedTail)) return;
        if (state.pending_final_json && state.status === 'running') {
            this.deferRecovery(state,archiveError);
            return;
        }
        const settle = () => {
            if (state.error_code===rateWait && state.status==='running' && (!signal.aborted || this.draining) &&
                (this.draining || work.error_code!==rateWait) && pendingRefusal(this.store,state))
                return this.store.setState(id,'queued',rateWait);
            if (errorCode === 'WORK_AUTHORITY_PENDING' && !state.dispatched && !signal.aborted) return this.store.setState(id, 'queued');
            if (followup && state.dispatched) {
                if (this.draining && state.status==='running' && config.r3ProviderReceipt===1)
                    this.store.recordProviderIssue(state,providerFailure.interrupted());
                return this.store.review(id,errorCode||'EXECUTION_UNCONFIRMED');
            }
            if (!config.game && !followup && !discussion) this.flowlock.endWork(work);
            if (state.error_code===rateWait && state.status==='running' && !this.store.hasEffects(id))
                return this.store.setState(id,'failed',signal.aborted ? 'REFUSAL_SOURCE_CHANGED' : errorCode || 'REFUSAL_SOURCE_CHANGED');
            if (errorCode === 'WORK_AUTHORITY_PENDING' && state.dispatched) return this.store.review(id, 'EXECUTION_UNCONFIRMED');
            if (this.store.unresolved(id)) return this.store.review(id, 'TOOL_EXECUTION_UNCONFIRMED');
            if (['CORE_PROVIDER_OUTCOME_UNKNOWN', 'CORE_COMPACTION_OUTCOME_UNKNOWN'].includes(errorCode)) return this.store.review(id, errorCode);
            if (state.status === 'cancelling') return this.store.finishCancellation(id);
            if (signal.aborted && state.dispatched) return this.store.review(id, 'EXECUTION_UNCONFIRMED');
            if (signal.aborted) return this.store.finishCancellation(id);
            if (coordination && state.dispatched && (errorCode === 'CORE_FINAL_ARCHIVE_FAILED' || errorCode?.startsWith('UPSTREAM_NONSTREAM_'))) {
                return this.store.review(id, errorCode);
            }
            if (state.dispatched && !errorCode) {
                if (group || external || !/^(desktop|mobile):/.test(work.principal)) return this.store.review(id,'UPSTREAM_INCOMPLETE');
                errorCode = 'UPSTREAM_INCOMPLETE';
            }
            return this.store.finishIncomplete(id, errorCode || 'TURN_FAILED', {stagingFailed});
        };
        const result = this.store.transaction(() => {
            const outcome = settle();
            if (state.status==='running' && (!signal.aborted || this.draining) && !followup && !external) {
                const reply=this.store.publishMissingReply(id, work=>this.resolveAcceptedTopic(work)?.ownerType==='agent', undefined, sink?.replyDiagnostic);
                if (reply) return reply;
            }
            return outcome;
        });
        if(followup && state.dispatched && !signal.aborted &&
            ['UPSTREAM_ERROR','CORE_PROVIDER_OUTCOME_UNKNOWN','UPSTREAM_INCOMPLETE'].includes(errorCode))
            this.deferModel(config.model);
        if (Number.isSafeInteger(result.seq)) this.publish(key, 'change_seq', { seq: result.seq });
        this.publish(key, 'flowlock_state', {});
        observe('work_state', result);
        if (!followup && !result.replyId && result.status === 'review_required' && !signal.aborted && state.status !== 'cancelling') {
            this.advice?.start(id);
            this.agentAssistant.highlights?.start(id);
        }
    }

    beginDrain() {
        this.draining = true;
        for(const delay of this.backgroundDelay.values())clearTimeout(delay.timer);
        this.backgroundDelay.clear();
        clearTimeout(this.claimRetry?.timer);
        for (const entry of this.store.pendingRecovery.values()) clearTimeout(entry.timer);
        this.continuity?.unsubscribe();
        this.flowlock.beginDrain();
        this.advice?.drain();
        this.highlightsClosed ??= this.agentAssistant.highlights?.close();
    }
    async close() {
        this.beginDrain();
        this.agentAssistant.close();
        await this.advice?.closed;
        await this.highlightsClosed;
        await this.flowlock.close();
        for (const runtime of this.running.values()) runtime.controller.abort();
        await Promise.allSettled([...this.running.values()].map(runtime => runtime.done));
    }
}

module.exports = { CoreRunner };
