'use strict';

const { createWorkAuthority } = require('./nativeCapabilityGrants');

const native = require('../modules/requestExecutionContext');
const { retryContention } = require('./workRecovery');
const { CoreTurnSink } = require('./turnSink');
const { failure, isolatedStudioResponseReview } = require('./store');
const { planGroup, buildGroupPacket } = require('./group');

class CoreRunner {
    constructor({ store, chat, recoveryAdvice, continuity, delegateHighlights, resolveAcceptedTopic, buildPacket, sponsor, send, automaticCompaction, isCompacting, attachments, desktopContext, memoryTool, readNativeGrants, resolveAgentAlias, trajectory, authorizeProvider, recoverAuthority, isExternalWork, grantsForTopic }) {
        this.store = store;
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
        this.observers = new Map();
        const { CoreAgentAssistant } = require('./agentAssistant');
        const publish = (key, type, value) => this.publish(key, type, value);
        this.agentAssistant = new CoreAgentAssistant({ store, chat, resolveAcceptedTopic, publish, readNativeGrants, grantsForTopic: this.grantsForTopic, resolveAgentAlias, trajectory });
        if (this.continuity && delegateHighlights === true)
            this.agentAssistant.highlights = new (require('./delegationHighlights').DelegationHighlights)(this);
        const { CoreFlowlock } = require('./flowlock');
        this.flowlock = new CoreFlowlock({ store, resolveTopic: resolveAcceptedTopic, send, publish, isCompacting });
    }

    assistantContext(work, topic, signal, fence) {
        return {
            assertAllowed: (args, baseName) => this.agentAssistant.assertAllowed(args, baseName),
            session: sessionId => JSON.stringify([topic.workspace, work.principal, sessionId]),
            contact: (invocation, packet, agent) => this.agentAssistant.contact(work, invocation, packet, agent, signal, fence),
            accept: (identity, alias) => this.agentAssistant.accept(work, identity, alias),
            control: (taskId, action) => this.agentAssistant.controlOwnedTask(work, taskId, action)
        };
    }

    recover() {
        const reviews = this.store.recover(this.recoverAuthority,
            (work, content) => this.flowlock.afterFinal(work, content));
        for (const id of reviews) {
            this.advice?.start(id);
            this.agentAssistant.highlights?.start(id);
        }
        const parents = this.store.db.prepare(`SELECT p.* FROM works p
            WHERE p.status='completed' AND EXISTS(SELECT 1 FROM works c
                WHERE json_extract(c.frozen_config_json, '$.sponsoredByWorkId')=p.id
                AND json_type(c.frozen_config_json, '$.sponsoredFlowlock')='object')`).all();
        for (const parent of parents) this.activateSponsored(parent);
        this.wake();
    }

    recoverExternal() {
        const finalized = [];
        this.store.recover(this.recoverAuthority, (work, content) => {
            this.flowlock.afterFinal(work, content);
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

    wake() {
        this.flowlock.schedule();
        if (this.scheduled || this.draining) return;
        this.scheduled = true;
        setImmediate(() => {
            this.scheduled = false;
            if (this.draining) return;
            try {
                const queue = this.store.db.prepare(`SELECT q.* FROM works q WHERE q.status='queued'
                    AND NOT EXISTS(SELECT 1 FROM works b WHERE b.conversation_id=q.conversation_id
                        AND (b.status IN ('running','waiting_approval','cancelling') OR
                            (b.status='review_required'
                            AND NOT (q.principal='jsostudio:coordination' AND (${isolatedStudioResponseReview})))))
                    ORDER BY admitted_seq,q.rowid`).all();
                for (const work of queue) {
                    if (this.running.has(work.conversation_id) || this.isExternalWork(work) && this.recoverAuthority(work) === undefined) continue;
                    const claimed = this.store.db.prepare("UPDATE works SET status='running' WHERE id=? AND status='queued' AND dispatched=0").run(work.id);
                    if (!claimed.changes) continue;
                    const controller = new AbortController();
                    const runtime = { id: work.id, controller, text: '', approvals: new Map(), presentations: new Map() };
                    this.running.set(work.conversation_id, runtime);
                    runtime.done = this.run(work, runtime).catch(error => {
                        console.error('[Core] Work state could not be saved', work.id, error.code || error.name);
                        this.publish(work.conversation_id, 'persistence_error', { workId: work.id });
                    }).finally(() => {
                        this.running.delete(work.conversation_id);
                        this.wake();
                    });
                }
            } catch (error) {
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
        const coordination = work.principal === 'jsostudio:coordination';
        const jsoDingTalk = work.principal.startsWith('jso-dingtalk:');
        const external = coordination || jsoDingTalk || work.principal.startsWith('order:');
        const observe = (type, data) => {
            if (config.game && ['delta','tool_display'].includes(type)) return;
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
        let stagingFailed = false;
        let continuation;
        let previousTurn;
        let includedCount;
        let step = work;
        const group = work.group_ordinal !== null;
        const createSink = () => new CoreTurnSink({
            signal, observe,
            present: (type, presentation) => {
                if (config.game) return;
                const payload = { ...presentation, workId: id };
                runtime.presentations.set(type, payload);
                this.publish(key, type, payload);
            },
            commit: content => {
                fence();
                if ((!config.game && (typeof content !== 'string' || !content.trim())) || this.store.unresolved(id)) throw failure('WORK_FINAL_UNSETTLED');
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
                    retryContention(() => this.store.saveFinal(step, config.game ? null : content), () => checkWrite(false));
                } catch (error) {
                    stagingFailed = true;
                    throw error;
                }
                let flowlockChanged;
                const result = retryContention(() => this.store.transaction(() => {
                    flowlockChanged = false;
                    const receipt = this.store.finish(id);
                    if (!config.game) {
                        if (receipt.status === 'completed') flowlockChanged = this.flowlock.afterFinal(work, content);
                        else if (receipt.status === 'failed') {
                            this.flowlock.endWork(work);
                            flowlockChanged = true;
                        }
                    }
                    return receipt;
                }), () => checkWrite(true));
                if (result.status === 'completed') this.activateSponsored(work);
                if (flowlockChanged) this.publish(key, 'flowlock_state', {});
                if (Number.isSafeInteger(result.seq)) this.publish(key, 'change_seq', { seq: result.seq });
                observe('work_state', result);
            }
        });
        let sink;
        let errorCode;
        const runTurn = (body, policy = config.executionPolicy) => {
            if (policy?.enableVcpToolInjection && !config.game) {
                const { hostedNativeToolFields } = require('../modules/nativeToolDebug');
                const fields = hostedNativeToolFields();
                body = { ...body, ...fields, vcpchatExtensions: { ...body.vcpchatExtensions, ...fields.vcpchatExtensions } };
            }
            sink = createSink();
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
            if (config.game) this.desktopContext.gameNode(topic);
            if (!external && !config.game && !config.regenerateReply) await this.automaticCompaction(topic, work, config, signal, fence);
            const execute = async (agent, turn) => {
                // Admission fixed this Work's identity and prompt together. Native
                // persona edits affect later Work, not this Work's stable authority.
                const persona = { kind: 'owner', ...(agent.promptPolicy === 'native-alias-snapshot' &&
                    agent.agentAlias && { alias: agent.agentAlias }) };
                fence();
                return native.runCoreTurn({
                    workId: id, workspace: topic.workspace, clientKind: topic.actor?.kind, signal, fence, observe,
                    ...(topic.actor?.kind === 'desktop' && {
                        notificationTarget: {
                            storageId: this.store.storageId, workspace: topic.workspace, deviceId: topic.actor.deviceId
                        }
                    }),
                    ...(external && { textOnly: true }),
                    trajectory: !external && this.trajectory?.scope(topic, work, {
                        kind: group ? 'group' : 'main', agentId: group ? agent.id : topic.ownerId, agentName: agent.name
                    }, config.game ? undefined : 'reply_' + id + (group ? '_' + step.group_step : '')),
                    coreNativeAuthority: createWorkAuthority(this.grantsForTopic(topic), topic.workspace, group ? agent.id : topic.ownerId, fence, persona),
                    ...(this.sponsor && !config.game && !config.sponsoredByWorkId && { coreSponsor: (invocation, args) => this.sponsor(work, invocation, args, agent) }),
                    ...(this.scheduleTimed && { scheduleTimed: (task, requestId) => this.scheduleTimed(work, task, requestId) }),
                    coreMemory: (name, args, pluginConfig) => this.memoryTool(topic, name, args, pluginConfig),
                    authorizeToolRecords: ids => {
                        fence();
                        return ids.every(recordId => this.store.db.prepare(
                            `SELECT 1 FROM work_invocations i JOIN works w ON w.id=i.work_id
                            WHERE w.principal=? AND w.conversation_id=? AND i.record_id=?`
                        ).get(work.principal, key, recordId));
                    },
                    ...(config.game && { coreGame: args => this.desktopContext.gameTool(topic, config.game, agent.name, args) }),
                    coreAA: this.assistantContext(work, topic, signal, fence),
                    agentAlias: agent.agentAlias, agentPrompt: agent.systemPrompt,
                    phase: () => this.store.db.prepare('UPDATE works SET dispatched=1 WHERE id=? AND dispatched=0').run(id),
                    bridge: {
                        ...(this.continuity && { reserveObservation: (invocation,requestId,kind) =>
                            this.continuity.reserve(work,invocation,requestId,kind) }),
                        onToolDispatch: ({ invocationId, pluginName, recordId }) => {
                            fence();
                            this.store.db.prepare("INSERT INTO work_invocations (id,work_id,plugin_name,record_id,status) VALUES(?,?,?,?,'dispatched')")
                                .run(invocationId, id, pluginName, recordId);
                            observe('tool', { invocationId, pluginName, status: 'dispatched' });
                        },
                        onToolSettled: ({ invocationId, pluginName, outcome, value, errorCode }) => {
                            const serialized = value === undefined ? null : JSON.stringify(value);
                            const saved = retryContention(() => this.store.db.prepare("UPDATE work_invocations SET status=?,result_json=?,error_code=? WHERE id=? AND work_id=? AND status='dispatched'")
                                .run(outcome, serialized, errorCode, invocationId, id), () => {
                                    fence();
                                    return !this.draining && !this.store.db.isTransaction;
                                });
                            if (saved.changes !== 1) throw failure('TOOL_SETTLEMENT_FENCED');
                            observe('tool', { invocationId, pluginName, status: outcome });
                        }
                    }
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
                            const packet = await buildGroupPacket(topic, step, config, member, history, this.attachments, this.desktopContext);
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
                    await runTurn(packet);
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
        if (state.status === 'completed' || (state.status === 'failed' && config.regenerateReply?.expectedTail)) return;
        if (state.pending_final_json && state.status === 'running') {
            this.publish(key, 'persistence_error', { workId: id, ...(coordination && { errorCode }) });
            return;
        }
        const result = this.store.transaction(() => {
            if (errorCode === 'WORK_AUTHORITY_PENDING' && !state.dispatched && !signal.aborted) return this.store.setState(id, 'queued');
            if (!config.game) this.flowlock.endWork(work);
            if (errorCode === 'WORK_AUTHORITY_PENDING' && state.dispatched) return this.store.review(id, 'EXECUTION_UNCONFIRMED');
            if (this.store.unresolved(id)) return this.store.review(id, 'TOOL_EXECUTION_UNCONFIRMED');
            // A returned tool can already have changed external state. Failure
            // to stage the reply must not make a fresh submission look safe.
            if (stagingFailed && this.store.db.prepare('SELECT 1 FROM work_invocations WHERE work_id=? LIMIT 1').get(id)) {
                return this.store.review(id, 'CORE_FINAL_NOT_STORED');
            }
            if (['CORE_PROVIDER_OUTCOME_UNKNOWN', 'CORE_COMPACTION_OUTCOME_UNKNOWN'].includes(errorCode)) return this.store.review(id, errorCode);
            if (state.status === 'cancelling' || signal.aborted) return this.store.setState(id, 'cancelled');
            if (coordination && state.dispatched && (errorCode === 'CORE_FINAL_ARCHIVE_FAILED' || errorCode?.startsWith('UPSTREAM_NONSTREAM_'))) {
                return this.store.review(id, errorCode);
            }
            if (state.dispatched && !errorCode) return this.store.review(id, 'UPSTREAM_INCOMPLETE');
            return this.store.setState(id, 'failed', errorCode || 'TURN_FAILED');
        });
        this.publish(key, 'flowlock_state', {});
        observe('work_state', result);
        if (result.status === 'review_required' && !signal.aborted && state.status !== 'cancelling') {
            this.advice?.start(id);
            this.agentAssistant.highlights?.start(id);
        }
    }

    beginDrain() {
        this.draining = true;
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
