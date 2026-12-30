'use strict';

const native = require('../modules/requestExecutionContext');
const { CoreTurnSink } = require('./turnSink');
const { hasUnresolvedAttempt } = require('./aaAttemptState');
const { failure } = require('./store');
const { createWorkAuthority } = require('./nativeCapabilityGrants');

const plugin = 'AgentAssistant';
const active = new Set(['accepted', 'waiting', 'running', 'cancelling']);
const terminal = new Set(['completed', 'failed', 'cancelled', 'stopped']);

// Only the async AA path consumes these events. Never forward bodies, prompts,
// arbitrary error messages, or tool values into a report or diagnostic.
const diagnosticCodes = new Set(['CORE_AA_SHUTDOWN', 'CORE_AA_REQUEST_FENCED', 'CORE_AA_REQUEST_UNCONFIRMED',
    'NATIVE_TASK_RESULT_REQUIRES_REVIEW', 'NATIVE_TOOL_RESULT_UNCONFIRMED',
    'NATIVE_TOOL_SETTLEMENT_UNCONFIRMED', 'NATIVE_EXECUTION_CANCELLED',
    'TURN_CANCELLED', 'CORE_PROVIDER_OUTCOME_UNKNOWN', 'UPSTREAM_ERROR', 'CONTEXT_BUDGET_EXCEEDED', 'TURN_FAILED']);

const diagnosticAliases = new Map([
    ['UPSTREAM_NONSTREAM_BODY_READ_FAILED','UPSTREAM_BODY_READ_FAILED'],
    ['UPSTREAM_NONSTREAM_INVALID_JSON','UPSTREAM_RESPONSE_INVALID'],
    ['UPSTREAM_NONSTREAM_INVALID_MESSAGE','UPSTREAM_RESPONSE_INVALID'],
    ['UPSTREAM_NONSTREAM_TRUNCATED','MODEL_OUTPUT_INCOMPLETE'],
    ['UPSTREAM_NONSTREAM_NOT_STOPPED','MODEL_OUTPUT_INCOMPLETE'],
    ['R3_INCOMPLETE_TOOL_TURN','TOOL_PROTOCOL_INCOMPLETE'],
    ['CORE_NATIVE_CAPABILITY_DENIED','AUTHORITY_REVOKED']
]);

function roundDiagnostics() {
    const data = { phase: 'request_prepare', dispatchBoundary: false, fetchStarted: false,
        responseReceived: false, toolDispatched: false, auxiliary: 'unknown' };
    let upstream = false, budget;
    function observe(type, details) {
        if (type === 'auxiliary_started') data.auxiliary = 'request_observed';
        if (type === 'auxiliary_cache' && data.auxiliary !== 'request_observed') data.auxiliary = 'cache_hit';
        if (type === 'preprocessing') {
            data.phase = type;
            if (data.auxiliary === 'unknown') data.auxiliary = 'none_observed';
        }
        if (type === 'provider_timeout') data.timeout = true;
        if (type === 'provider_attempt') {
            data.phase = 'dispatch_boundary';
            data.dispatchBoundary = true;
            data.fetchStarted = false;
            data.responseReceived = false;
            delete data.statusClass;
            upstream = false;
        } else if (type === 'fetch_started') {
            data.phase = 'provider_attempt';
            data.fetchStarted = true;
        } else if (type === 'provider_response' || type === 'upstream_error') {
            data.phase = 'provider_response';
            data.responseReceived = true;
            if (type === 'upstream_error') upstream = true;
            const status = details?.status;
            if (Number.isInteger(status) && status >= 100 && status < 600) data.statusClass = Math.floor(status / 100) + 'xx';
        } else if (type === 'tool_execution') {
            data.phase = type;
            data.toolDispatched = true;
        } else if (type === 'result_commit') data.phase = type;
    }
    function capture(error) {
        if (error?.name !== 'ContextBudgetExceededError') return;
        data.phase = 'context_budget';
        const { estimated, limit, stage } = error.budget || {};
        if (stage === 'outbound' && Number.isFinite(estimated) && Number.isFinite(limit)) {
            budget = { stage, estimated, limit };
        }
    }
    function describe(code, unconfirmed) {
        let errorCode = diagnosticCodes.has(code) ? code : diagnosticAliases.get(code) || 'TURN_FAILED';
        if (data.timeout && errorCode === 'CORE_PROVIDER_OUTCOME_UNKNOWN') errorCode = 'UPSTREAM_CONNECTION_TIMEOUT';
        if (errorCode === 'TURN_FAILED') {
            if (budget) errorCode = 'CONTEXT_BUDGET_EXCEEDED';
            else if (upstream) errorCode = 'UPSTREAM_ERROR';
            else if (data.phase === 'request_prepare') errorCode = 'REQUEST_PREPARATION_FAILED';
        }
        return { errorCode, aaBudget: budget, aaDiagnostic: { ...data, errorCode, unconfirmed } };
    }
    return { observe, capture, describe };
}

class CoreAgentAssistant {
    constructor({ store, chat, resolveAcceptedTopic, publish, readNativeGrants, grantsForTopic, resolveAgentAlias, trajectory, memoryTool }) {
        Object.assign(this, { store, chat, resolveAcceptedTopic, publish, readNativeGrants, grantsForTopic, resolveAgentAlias, trajectory, memoryTool });
        store.independentHandoff = (id,invocationId) => {
            const row=store.db.prepare('SELECT * FROM core_aa_tasks WHERE work_id=? AND invocation_id=?').get(id,invocationId);
            if (!row || !(active.has(row.state) || terminal.has(row.state))) return false;
            let identity;
            try { identity=JSON.parse(row.identity_json); } catch { return false; }
            return !!identity && this.validLink({id},row,identity);
        };
        this.attempts = new Map();
        this.closed = false;
        store.db.exec(`
            CREATE TABLE IF NOT EXISTS core_aa_tasks (
                id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES works(id),
                invocation_id TEXT NOT NULL UNIQUE REFERENCES work_invocations(id),
                identity_json TEXT NOT NULL, state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS core_aa_work ON core_aa_tasks(work_id);
            CREATE TABLE IF NOT EXISTS core_aa_attempts (
                id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES core_aa_tasks(id), state TEXT NOT NULL
            );
        `);
    }

    assertAllowed(args, baseName) {
        if (!args || args.timely_contact !== undefined || !baseName ||
            !native.hasNativeTaskProvider(plugin)) throw failure('CORE_AA_DELEGATION_REQUIRED');
    }

    // Freeze the child's own registrations once. A nested call has no implicit
    // desktop. Re-read granted devices on discovery and dispatch, never on behalf
    // of the originating Agent. R3 review/research retains its text-only scope.
    resources(topic, authority) {
        const paired = ['desktop','mobile'].includes(topic.actor?.kind);
        const toolTarget = { workspace:topic.workspace, storageId:this.store.storageId, deviceId:null,
            devices:paired ? authority.desktopTargets() ?? [] : [] };
        const toolBindings = this.chat.config?.pluginManager?.captureToolBindings?.(toolTarget,authority.agentId);
        return { toolBindings, toolTarget, readOnlyNow:native.readOnlyNow(),
            ...(this.memoryTool && topic.ownerType==='agent' && {
                coreMemory:(name,args,config)=>this.memoryTool(topic,name,args,config)
            }) };
    }

    async contact(work, identity, packet, agent, signal, parentFence) {
        const topic = this.resolveAcceptedTopic(work);
        if (!topic) throw failure('CORE_AA_REQUEST_FENCED');
        const persona = { kind: 'aa', name: agent.name, alias: agent.configuredPersonaAlias };
        const fence = () => {
            parentFence();
            if (this.closed || !this.resolveAcceptedTopic(work)) throw failure('CORE_AA_REQUEST_FENCED');
        };
        const research=native.currentResearch();
        const body = structuredClone(packet);
        if (research) {
            research.assertPeer(agent);
            body.max_tokens=Math.min(body.max_tokens,3200);
            body.stream=false;
        }
        fence();
        const config = createWorkAuthority(this.grantsForTopic?.(topic) || this.readNativeGrants, topic.workspace,
            'aa:' + agent.baseName, fence, persona);
        let committed;
        const sink = new CoreTurnSink({ signal, observe() {}, present() {}, commit: value => {
            fence();
            committed = value;
        } });
        return native.runInlineAssistant({
            workId: work.id, requestId: identity.invocationId, workspace: topic.workspace,
            clientKind: topic.actor?.kind, signal, fence, coreNativeAuthority: config,
            ...(!research && !native.currentDelegation() && this.resources(topic,config)),
            trajectory: this.trajectory?.scope(topic, work, {
                kind: 'agentAssistant', agentId: 'aa:' + agent.baseName, agentName: agent.name, invocationId: identity.invocationId
            })
        }, async () => {
            await this.chat.executeTurn({ body, signal, clientIp: null, admittedAgentAssistant: true,
                ...(research&&{authorizeTextAttempt:(url,raw)=>{fence();research.assertPeer(agent);research.seal(url,raw,true);}})
            }, sink);
            if (typeof committed !== 'string') throw failure(sink.errorCode || 'CORE_AA_REQUEST_UNCONFIRMED');
            return { data: { model: packet.model, choices: [{ message: { content: committed } }] } };
        });
    }

    row(id) {
        return this.store.db.prepare('SELECT * FROM core_aa_tasks WHERE id=?').get(id);
    }

    link(work, pluginName, id) {
        if (pluginName !== plugin) return null;
        const row = this.row(id);
        return row?.work_id === work.id ? { workId: work.id, identity: JSON.parse(row.identity_json) } : null;
    }

    ownedTask(work, taskId) {
        const row = this.row(taskId);
        const source = row && this.store.work(row.work_id);
        if (!source || source.principal !== work.principal) return null;
        const current = this.resolveAcceptedTopic(work);
        const origin = source.id === work.id ? current : this.resolveAcceptedTopic(source);
        if (!current || !origin || current.workspace !== origin.workspace ||
            current.ownerType !== origin.ownerType || !current.ownerId || current.ownerId !== origin.ownerId ||
            (current.ownerType !== 'agent' && current.key !== origin.key)) return null;
        const identity = JSON.parse(row.identity_json);
        return this.validLink(source, row, identity) ? { work: source, identity } : null;
    }

    async controlOwnedTask(work, taskId, action) {
        const target = this.ownedTask(work, taskId);
        if (!target) throw failure('NATIVE_TASK_NOT_FOUND', 404);
        if (action === 'stop') return this.stop(target.work, taskId);
        const result = await native.queryNativeTask(plugin, target.identity);
        if (!this.ownedTask(work, taskId)) throw failure('NATIVE_TASK_NOT_FOUND', 404);
        this.update(target.work, target.identity, result);
        return result;
    }

    async accept(work, identity, alias, collaboration) {
        const invitation=collaboration?.invitation;
        if (this.closed || identity.pluginName !== plugin || identity.requestId !== work.id && !/^core-timed-[a-f0-9]{64}$/.test(identity.requestId) ||
            typeof identity.nativeTaskId !== 'string' || typeof identity.agentBaseName !== 'string' ||
            typeof identity.agentName !== 'string') {
            throw failure('CORE_AA_TASK_IDENTITY_INVALID');
        }
        // Resolve the native configured alias once at acceptance. All rounds retain
        // this persona; diary authority depends on stable identity, not its text.
        const persona = { kind: 'aa', name: identity.agentName };
        if (alias) {
            if (typeof this.resolveAgentAlias !== 'function') throw failure('CONFIG_PROMPT_SNAPSHOT_UNAVAILABLE');
            Object.assign(persona, { alias, prompt: await this.resolveAgentAlias(alias) });
        }
        Object.freeze(persona);
        native.currentSignal()?.throwIfAborted();
        const topic = this.resolveAcceptedTopic(work);
        if (this.closed || !topic) {
            throw failure('CORE_AA_REQUEST_FENCED');
        }
        // Pin the binding selection for the entire accepted task, including later rounds.
        // The returned reader still checks live operator revocation before resource use.
        const scoped = this.grantsForTopic?.(topic) || this.readNativeGrants;
        const grantReader = scoped?.forExecution?.(topic.workspace,
            'aa:' + identity.agentBaseName, persona) || scoped;
        if (invitation) {
            if (topic.actor?.kind!=='activity' || invitation.owner!==topic.ownerId ||
                invitation.agentId!=='aa:'+identity.agentBaseName || invitation.taskId!==identity.nativeTaskId)
                throw failure('CORE_AA_REQUEST_FENCED');
            invitation.check();
        }
        const delegation=native.currentDelegation();
        const resources = delegation ? {delegation,textOnly:true} :
            this.resources(topic,createWorkAuthority(grantReader,topic.workspace,
                'aa:' + identity.agentBaseName,native.assertWorkCurrent,persona));
        const invocation = this.store.db.prepare("SELECT 1 FROM work_invocations WHERE id=? AND work_id=? AND plugin_name=? AND status='dispatched'")
            .get(identity.invocationId, work.id, plugin);
        if (!invocation) throw failure('CORE_AA_INVOCATION_REQUIRED');
        this.store.db.prepare("INSERT INTO core_aa_tasks(id,work_id,invocation_id,identity_json,state) VALUES(?,?,?,?,'accepted')")
            .run(identity.nativeTaskId, work.id, identity.invocationId, JSON.stringify(identity));
        this.update(work, identity, { state: 'accepted' });
        const reports = new WeakMap();
        const control = { cancelled: false, resources, invitation, parent:collaboration?.bridge };
        return {
            identity, core: true,
            cancel: () => {
                control.cancelled = true;
                this.attempts.get(identity.nativeTaskId)?.abort();
            },
            observe: value => {
                this.update(work,identity,value);
                if (value.state==='completed') this.highlights?.start(work.id);
            },
            requests: {
                execute: body => this.runRound(work, identity, body, persona, grantReader, delegation, reports, control),
                explain: error => reports.get(error),
                confirmFinal: (requestId, status) => {
                    const task = identity.nativeTaskId;
                    const missingRound = !requestId && (status === 'Succeed' || this.store.db.prepare(
                        'SELECT 1 FROM core_aa_attempts WHERE task_id=?'
                    ).get(task));
                    if (this.attempts.has(task) || missingRound) throw failure('NATIVE_TASK_RESULT_REQUIRES_REVIEW');
                    const unresolved = hasUnresolvedAttempt(this.store.db, task);
                    const last = requestId && this.store.db.prepare(
                        'SELECT state FROM core_aa_attempts WHERE task_id=? AND id=?'
                    ).get(task, requestId);
                    const safeFailure = ['Failed', 'Cancelled', 'Stopped'].includes(status) && last?.state === 'not_dispatched';
                    if (unresolved || (requestId && last?.state !== 'settled' && !safeFailure)) {
                        throw failure('NATIVE_TASK_RESULT_REQUIRES_REVIEW');
                    }
                    return 0;
                }
            }
        };
    }

    update(work, identity, observation) {
        const row = this.row(identity.nativeTaskId);
        if (!row || row.work_id !== work.id || terminal.has(row.state)) return;
        let { state } = observation;
        if (row.state === 'cancelling' && active.has(state)) return;
        if (!active.has(state) && state !== 'unknown') state = native.verifyNativeTaskArchive(plugin, identity)?.state || 'unknown';
        const revision = terminal.has(state) ? 1 : 0;
        this.store.db.prepare('UPDATE core_aa_tasks SET state=?, revision=? WHERE id=?').run(state, revision, row.id);
        if (row.state !== state) this.publish(work.conversation_id, 'native_task', { workId: work.id, taskId: row.id, state });
    }

    async runRound(work, identity, packet, persona, grantReader, delegation, reports, control) {
        const taskId = identity.nativeTaskId, id = packet.requestId;
        if (typeof id !== 'string' || !id.startsWith(taskId + '-round-')) throw failure('CORE_AA_REQUEST_IDENTITY_INVALID');
        const controller = new AbortController();
        const { signal } = controller;
        let topic, entered = false;
        const fence = () => {
            signal.throwIfAborted();
            // A retained async context must not dispatch after its own round exits.
            if (entered ? this.attempts.get(taskId) !== controller : this.attempts.has(taskId)) {
                throw failure('CORE_AA_REQUEST_FENCED');
            }
            // Once accepted, the native task has its own lifecycle and stop command.
            topic = this.resolveAcceptedTopic(work);
            control?.invitation?.check();
            if (this.closed || control?.cancelled || !topic || this.row(taskId)?.state !== 'running') {
                throw failure('CORE_AA_REQUEST_FENCED');
            }
        };
        try {
            fence();
            const saved = this.store.db.prepare("INSERT INTO core_aa_attempts VALUES(?,?,'prepared')").run(id, taskId);
            if (saved.changes !== 1) throw failure('CORE_AA_REQUEST_UNCONFIRMED');
        } catch (error) {
            if (error.code === 'CORE_AA_REQUEST_FENCED') throw error;
            throw failure('CORE_AA_REQUEST_UNCONFIRMED');
        }
        this.attempts.set(taskId, controller);
        entered = true;
        const diagnostics = roundDiagnostics();
        const { observe } = diagnostics;
        let dispatched = false, committed, confirmedModel;
        const transition = (from, to) => {
            const saved = this.store.db.prepare(
                'UPDATE core_aa_attempts SET state=? WHERE id=? AND task_id=? AND state=?'
            ).run(to, id, taskId, from);
            if (saved.changes !== 1) throw failure('CORE_AA_REQUEST_UNCONFIRMED');
        };
        try {
            const sink = new CoreTurnSink({ signal, observe, captureExecutionError: diagnostics.capture, present() {}, commit: value => {
                fence();
                observe('result_commit');
                if (typeof value !== 'string') throw failure('CORE_AA_REQUEST_UNCONFIRMED');
                if (this.store.db.prepare("SELECT 1 FROM core_aa_attempts WHERE task_id=? AND id<>? AND state='dispatched'")
                    .get(taskId, id)) throw failure('NATIVE_TASK_RESULT_REQUIRES_REVIEW');
                // onModelFinal is the positive proof for a local, transport-free result.
                transition(dispatched ? 'dispatched' : 'prepared', 'settled');
                committed = value;
            } });
            // Preference is private to this accepted task. Only the host's fresh
            // route, never response JSON or a client field, supplies candidates.
            if (!delegation && control) {
                sink.orderAssistantModels = candidates => {
                    const index = candidates.indexOf(control.model);
                    if (index < 0) control.model = undefined;
                    if (index <= 0) return candidates;
                    return [control.model, ...candidates.filter(name => name !== control.model)];
                };
                sink.acceptAssistantResponse = (response, candidates) => {
                    confirmedModel = response.ok && !response.redirected && candidates?.includes(response.vcpAttemptModel)
                        ? response.vcpAttemptModel : undefined;
                };
            }
            const body = structuredClone(packet);
            const outcome = await native.runCoreTurn({
                ...control.resources, projectInvitation:control.invitation,
                coreNativeAuthority: createWorkAuthority(grantReader, topic.workspace,
                    'aa:' + identity.agentBaseName, fence, persona),
                ...(persona?.prompt !== undefined && { agentAlias: persona.alias, agentPrompt: persona.prompt }),
                workId: work.id, workspace: topic.workspace, clientKind: topic.actor?.kind, requestId: id, signal, fence, observe, assistantTransport: observe,
                trajectory: this.trajectory?.scope(topic, work, {
                    kind: 'agentAssistant', agentId: 'aa:' + identity.agentBaseName, agentName: identity.agentName,
                    invocationId: identity.invocationId, nativeTaskId: taskId
                }),
                bridge: {
                    onToolDispatch: event => {
                        fence();
                        const { invocationId, effectScope }=event;
                        const record=()=>{
                            const saved = this.store.db.prepare("INSERT INTO core_aa_attempts VALUES(?,?,'dispatched')")
                                .run(invocationId, taskId);
                            if (saved.changes !== 1) throw failure('CORE_AA_REQUEST_UNCONFIRMED');
                        };
                        if (control.invitation && event.pluginName==='ProjectForge') {
                            // Same invocation ID in the AA attempt and the ordinary
                            // file fence. Neither can be committed without the other.
                            this.store.transaction(()=>{
                                control.parent.onToolDispatch(event);
                                record();
                            });
                        } else {
                            if (effectScope) require('./fileEffectFence').check(this.store, effectScope);
                            record();
                        }
                        observe('tool_execution');
                    },
                    onToolSettled: event => {
                        const { invocationId, outcome, pluginName }=event;
                        if (outcome === 'unknown') return; // retain the task's original dispatched attempt
                        const settle=()=>{
                            const saved = this.store.db.prepare(
                                "UPDATE core_aa_attempts SET state='settled' WHERE id=? AND task_id=? AND state='dispatched'"
                            ).run(invocationId, taskId);
                            if (saved.changes !== 1) throw failure('CORE_AA_REQUEST_UNCONFIRMED');
                        };
                        if (control.invitation && pluginName==='ProjectForge') {
                            this.store.transaction(()=>{
                                settle();
                                control.parent.onToolSettled(event);
                            });
                        } else settle();
                    }
                },
                phase: phase => {
                    if (phase !== 'provider_attempt') return;
                    fence();
                    // Retries and tool follow-ups share a single round receipt.
                    if (committed !== undefined) throw failure('CORE_AA_REQUEST_FENCED');
                    if (!dispatched) {
                        transition('prepared', 'dispatched');
                        dispatched = true;
                    }
                    observe(phase);
                }
            }, () => this.chat.executeTurn({ body, clientIp: null, signal }, sink));
            if (typeof committed !== 'string') throw failure(sink.errorCode || outcome?.errorCode || 'CORE_AA_REQUEST_UNCONFIRMED');
            if (control && !delegation) control.model = confirmedModel;
            return { data: { model: confirmedModel || packet.model, choices: [{ message: { content: committed } }] } };
        } catch (error) {
            try { diagnostics.capture(error); } catch { /* diagnostic only */ }
            let code = error?.name === 'AbortError' ? 'TURN_CANCELLED' : error?.code;
            if (signal.aborted && this.closed) code = 'CORE_AA_SHUTDOWN';
            let unconfirmed = true;
            try {
                // Only this live invocation can attest that it never crossed the fence.
                // Never reconcile historical rows or downgrade dispatched evidence here.
                if (!dispatched && committed === undefined) transition('prepared', 'not_dispatched');
                unconfirmed = hasUnresolvedAttempt(this.store.db, taskId);
            } catch { code = 'CORE_AA_REQUEST_UNCONFIRMED'; }
            const result = diagnostics.describe(code, unconfirmed);
            const safe = Object.assign(failure(result.errorCode), result);
            const round = id.slice(taskId.length + '-round-'.length);
            result.aaDiagnostic.round = /^\d{1,9}$/.test(round) ? Number(round) : 0;
            reports?.set(safe, { diagnostic: result.aaDiagnostic, budget: result.aaBudget });
            // An unconfirmed attempt blocks archiving. Correlate without any request payload.
            if (/^aa-delegation-\d+-[a-f0-9]{8}$/.test(taskId)) {
                try { console.warn('[AgentAssistant] round failed', taskId, result.aaDiagnostic); }
                catch { /* diagnostic only */ }
            }
            throw safe;
        } finally {
            if (this.attempts.get(taskId) === controller) this.attempts.delete(taskId);
        }
    }

    async list(work,{verify=false}={}) {
        const failed=await this.refreshTasks(work,{verify});
        return this.taskSnapshot(work,{verify,failed});
    }

    // Only live tasks need a provider lookup on a directory refresh. Older
    // unknowns retain their original identity for explicit receipt lookup.
    async refreshTasks(work,{verify,indexOnly=false}) {
        const rows=this.store.db.prepare('SELECT * FROM core_aa_tasks WHERE work_id=? AND revision=0').all(work.id);
        const failed=new Set();
        await Promise.all(rows.map(async row=>{
            if (terminal.has(row.state) || (indexOnly && !active.has(row.state))) return;
            const identity=JSON.parse(row.identity_json);
            if ((verify || indexOnly) && !this.validLink(work,row,identity)) return;
            let projection;
            try { projection=await native.queryNativeTask(plugin,identity); }
            catch { projection={state:'unknown'}; }
            if (this.closed) return;
            try { this.update(work,identity,projection); }
            catch (error) {
                if (!(verify || indexOnly) || !(error.code?.startsWith('NATIVE_RESULT_') || error.code==='ENOENT')) throw error;
                failed.add(row.id);
            }
        }));
        return failed;
    }

    // Read after the last await, together with the matching parent and tool
    // receipts. A task can arrive or finish while another lookup is pending.
    taskSnapshot(work,{verify,indexOnly=false,failed}) {
        const rows=this.store.db.prepare('SELECT * FROM core_aa_tasks WHERE work_id=? ORDER BY rowid').all(work.id);
        return rows.map(row=>{
            const identity=JSON.parse(row.identity_json);
            const link={id:row.id, invocationId:row.invocation_id, agent:identity.agentBaseName};
            const unverified={...link,state:'unknown',revision:0,archive:'unverified'};
            if (this.closed || (failed?.has(row.id) && !terminal.has(row.state)) ||
                ((verify || indexOnly) && !this.validLink(work,row,identity))) return unverified;
            const task={...link,state:row.state,revision:row.revision};
            if (indexOnly) return {...task,archive:'on-demand'};
            if (!verify || !terminal.has(row.state)) return task;
            // A prior terminal projection is not proof that the archive is
            // still readable. Never replace the durable state on a bad read.
            let archive;
            try { archive = this.checkedArchive(work,row); } catch { return unverified; }
            if (!archive || archive.state!==row.state || archive.revision!==row.revision) return unverified;
            // Generate the excerpt from the hash-verified body, not a mutable
            // summary field or an invented parent reply.
            const text = archive.resultContent.replace(/\s+/gu,' ').trim();
            const highlight=this.highlights?.excerpt(work,row.id,archive);
            return { ...task, archive:'verified', ...(highlight&&{highlight}), ...(row.state==='completed'&&text&&{
                summary:text.length>240?text.slice(0,240)+'…':text
            }) };
        });
    }

    checkedArchive(work,row) {
        const identity=JSON.parse(row.identity_json);
        if (!this.validLink(work,row,identity)) return null;
        return native.verifyNativeTaskArchive(plugin,identity);
    }

    validLink(work,row,identity) {
        return identity.nativeTaskId===row.id && identity.invocationId===row.invocation_id &&
            identity.pluginName===plugin && (identity.nativeRequestId===work.id ||
                /^core-timed-[a-f0-9]{64}$/.test(identity.nativeRequestId)) &&
            !!this.store.db.prepare(`SELECT 1 FROM work_invocations WHERE id=? AND work_id=? AND plugin_name=?
                AND record_id IS ?`).get(row.invocation_id,work.id,plugin,identity.recordId??null);
    }

    async stop(work, taskId) {
        const link = this.link(work, plugin, taskId);
        if (!link) throw failure('NATIVE_TASK_NOT_FOUND', 404);
        const state = await native.controlNativeTask(plugin, link.identity, { action: 'stop' });
        this.update(work, link.identity, state);
        if (['cancelling', 'cancelled', 'stopped'].includes(state.state)) this.attempts.get(taskId)?.abort();
        return { id: taskId, state: this.row(taskId).state };
    }

    result(work, taskId) {
        const link = this.link(work, plugin, taskId);
        if (!link) throw failure('NATIVE_TASK_NOT_FOUND', 404);
        let archive;
        try { archive = this.checkedArchive(work,this.row(taskId)); }
        catch { throw failure('NATIVE_TASK_RESULT_UNCONFIRMED'); }
        if (!archive) throw failure('NATIVE_TASK_RESULT_UNCONFIRMED');
        this.update(work, link.identity, archive);
        return { id: taskId, state: archive.state, revision: archive.revision, content: archive.resultContent };
    }

    expandResults(key, messages) {
        for (const message of messages) {
            const expand = text => text.replace(/\{\{VCP_ASYNC_RESULT::AgentAssistant::(aa-delegation-[a-zA-Z0-9-]+)\}\}/g,
                (_placeholder, taskId) => {
                    const task = this.row(taskId);
                    if (!task || this.store.work(task.work_id)?.conversation_id !== key) return '[AgentAssistant 报告不可用]';
                    try {
                        const result = this.result(this.store.work(task.work_id), taskId);
                        return '[AgentAssistant 原生报告]\n' + result.content + '\n[/AgentAssistant 原生报告]';
                    } catch {
                        return '[AgentAssistant 委托 ' + taskId + ' · ' + task.state + ']';
                    }
                });
            if (typeof message.content === 'string') message.content = expand(message.content);
            else if (Array.isArray(message.content)) {
                for (const part of message.content) if (part.type === 'text') part.text = expand(part.text);
            }
        }
    }

    close() {
        this.closed = true;
        for (const controller of this.attempts.values()) controller.abort();
    }
}

module.exports = { CoreAgentAssistant };
