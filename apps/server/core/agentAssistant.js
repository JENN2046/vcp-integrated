'use strict';

const native = require('../modules/requestExecutionContext');
const { CoreTurnSink } = require('./turnSink');
const { failure } = require('./store');
const { createWorkAuthority } = require('./nativeCapabilityGrants');

const plugin = 'AgentAssistant';
const active = new Set(['accepted', 'waiting', 'running', 'cancelling']);
const terminal = new Set(['completed', 'failed', 'cancelled', 'stopped']);

class CoreAgentAssistant {
    constructor({ store, chat, resolveAcceptedTopic, publish, readNativeGrants, grantsForTopic, resolveAgentAlias, trajectory }) {
        Object.assign(this, { store, chat, resolveAcceptedTopic, publish, readNativeGrants, grantsForTopic, resolveAgentAlias, trajectory });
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
        if (!source || source.principal !== work.principal ||
            !this.resolveAcceptedTopic(work) ||
            (source.id !== work.id && !this.resolveAcceptedTopic(source))) return null;
        return { work: source, identity: JSON.parse(row.identity_json) };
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

    async accept(work, identity, alias) {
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
        const invocation = this.store.db.prepare("SELECT 1 FROM work_invocations WHERE id=? AND work_id=? AND plugin_name=? AND status='dispatched'")
            .get(identity.invocationId, work.id, plugin);
        if (!invocation) throw failure('CORE_AA_INVOCATION_REQUIRED');
        this.store.db.prepare("INSERT INTO core_aa_tasks(id,work_id,invocation_id,identity_json,state) VALUES(?,?,?,?,'accepted')")
            .run(identity.nativeTaskId, work.id, identity.invocationId, JSON.stringify(identity));
        this.update(work, identity, { state: 'accepted' });
        const delegation=native.currentDelegation();
        return {
            identity, core: true, observe: value => {
                this.update(work,identity,value);
                if (value.state==='completed') this.highlights?.start(work.id);
            },
            requests: {
                execute: body => this.runRound(work, identity, body, persona, grantReader, delegation),
                confirmFinal: requestId => {
                    const unresolved = this.store.db.prepare("SELECT 1 FROM core_aa_attempts WHERE task_id=? AND state='dispatched'").get(identity.nativeTaskId);
                    if (unresolved || requestId && !this.store.db.prepare('SELECT 1 FROM core_aa_attempts WHERE task_id=? AND id=?')
                        .get(identity.nativeTaskId, requestId)) throw failure('NATIVE_TASK_RESULT_REQUIRES_REVIEW');
                    return 0;
                }
            }
        };
    }

    update(work, identity, observation) {
        const row = this.row(identity.nativeTaskId);
        if (!row || row.work_id !== work.id || terminal.has(row.state)) return;
        let { state } = observation;
        if (!active.has(state) && state !== 'unknown') state = native.verifyNativeTaskArchive(plugin, identity)?.state || 'unknown';
        const revision = terminal.has(state) ? 1 : 0;
        this.store.db.prepare('UPDATE core_aa_tasks SET state=?, revision=? WHERE id=?').run(state, revision, row.id);
        if (row.state !== state) this.publish(work.conversation_id, 'native_task', { workId: work.id, taskId: row.id, state });
    }

    async runRound(work, identity, packet, persona, grantReader, delegation) {
        const taskId = identity.nativeTaskId, id = packet.requestId;
        if (typeof id !== 'string' || !id.startsWith(taskId + '-round-')) throw failure('CORE_AA_REQUEST_IDENTITY_INVALID');
        const controller = new AbortController();
        const { signal } = controller;
        let topic;
        const fence = () => {
            signal.throwIfAborted();
            // Once accepted, the native task has its own lifecycle and stop command.
            topic = this.resolveAcceptedTopic(work);
            if (this.closed || !topic || !active.has(this.row(taskId)?.state)) {
                throw failure('CORE_AA_REQUEST_FENCED');
            }
        };
        try {
            fence();
            this.store.db.prepare("INSERT INTO core_aa_attempts VALUES(?,?,'prepared')").run(id, taskId);
        } catch (error) {
            if (error.code === 'CORE_AA_REQUEST_FENCED') throw error;
            throw failure('CORE_AA_REQUEST_UNCONFIRMED');
        }
        this.attempts.set(taskId, controller);
        let committed;
        const sink = new CoreTurnSink({ signal, observe: () => {}, present: () => {}, commit: value => {
            fence();
            if (this.store.db.prepare("SELECT 1 FROM core_aa_attempts WHERE task_id=? AND id<>? AND state='dispatched'")
                .get(taskId, id)) throw failure('NATIVE_TASK_RESULT_REQUIRES_REVIEW');
            this.store.db.prepare("UPDATE core_aa_attempts SET state='settled' WHERE id=? AND state='dispatched'").run(id);
            committed = value;
        } });
        // Tool and model attempts share the task receipt boundary, separate from the parent Work.
        const body = structuredClone(packet);
        try {
            await native.runCoreTurn({
                toolBindings: JSON.parse(work.frozen_config_json || '{}').toolBindings,
                ...(delegation&&{delegation,textOnly:true}),
                coreNativeAuthority: createWorkAuthority(grantReader, topic.workspace,
                    'aa:' + identity.agentBaseName, fence, persona),
                ...(persona?.prompt !== undefined && { agentAlias: persona.alias, agentPrompt: persona.prompt }),
                workId: work.id, workspace: topic.workspace, clientKind: topic.actor?.kind, requestId: id, signal, fence, observe: () => {},
                trajectory: this.trajectory?.scope(topic, work, {
                    kind: 'agentAssistant', agentId: 'aa:' + identity.agentBaseName, agentName: identity.agentName,
                    invocationId: identity.invocationId, nativeTaskId: taskId
                }),
                bridge: {
                    onToolDispatch: ({ invocationId, effectScope }) => {
                        fence();
                        if (effectScope) require('./fileEffectFence').check(this.store, effectScope);
                        this.store.db.prepare("INSERT INTO core_aa_attempts VALUES(?,?,'dispatched')")
                            .run(invocationId, taskId);
                    },
                    onToolSettled: ({ invocationId, outcome }) => {
                        if (outcome === 'unknown') return; // retain the task's original dispatched attempt
                        const saved = this.store.db.prepare(
                            "UPDATE core_aa_attempts SET state='settled' WHERE id=? AND task_id=? AND state='dispatched'"
                        ).run(invocationId, taskId);
                        if (saved.changes !== 1) throw failure('CORE_AA_REQUEST_UNCONFIRMED');
                    }
                },
                phase: () => this.store.db.prepare("UPDATE core_aa_attempts SET state='dispatched' WHERE id=? AND state='prepared'").run(id)
            }, () => this.chat.executeTurn({ body, clientIp: null, signal }, sink));
            if (typeof committed !== 'string') throw failure(sink.errorCode || 'CORE_AA_REQUEST_UNCONFIRMED');
            return { data: { model: packet.model, choices: [{ message: { content: committed } }] } };
        } finally { this.attempts.delete(taskId); }
    }

    async list(work,{verify=false}={}) {
        const rows = this.store.db.prepare('SELECT * FROM core_aa_tasks WHERE work_id=? ORDER BY rowid').all(work.id);
        return Promise.all(rows.map(async row => {
            const identity = JSON.parse(row.identity_json);
            const link = { id:row.id, invocationId:row.invocation_id, agent:identity.agentBaseName };
            const unverified = { ...link, state:'unknown', revision:0, archive:'unverified' };
            if (verify && !this.validLink(work,row,identity)) return unverified;
            if (!terminal.has(row.state)) {
                let projection;
                try { projection = await native.queryNativeTask(plugin, identity); }
                catch { projection = { state: 'unknown' }; }
                if (this.closed) return unverified;
                try { this.update(work, identity, projection); }
                catch (error) {
                    if (!verify || !(error.code?.startsWith('NATIVE_RESULT_') || error.code==='ENOENT')) throw error;
                    return unverified;
                }
                row = this.row(row.id);
            }
            const task = { ...link, state:row.state, revision:row.revision };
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
        }));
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
