'use strict';

const { withRecoveryCapacity } = require('./recoveryCapacity');

const { CoreTurnSink } = require('./turnSink');
const { canDiscuss, readEvidence, reviewVersion } = require('./workRecovery');
const { advise } = require('../modules/workRecoveryAdvice');

const principal = 'internal:work-advice-v1';

function snapshot(store, work, evidence) {
    const tasks = store.db.prepare(`SELECT id,invocation_id,state,revision FROM core_aa_tasks
        WHERE work_id=? ORDER BY rowid`).all(work.id);
    const key = reviewVersion(store,store.work(work.id),evidence,tasks);
    return { key, tasks };
}

class RecoveryAdvice {
    constructor(runner) {
        this.runner = runner;
        this.pending = new Map();
    }

    // A deterministic, visibly labelled status notice is distinct from the
    // Work's reply. The existing per-principal read cursor covers this sequence.
    // Claim before optional WS enqueue. Missing delivery evidence stays unknown.
    notice(work, topic, key) {
        const {store,chat}=this.runner;
        if (!canDiscuss(topic,topic?.actor)) return;
        const released=work.status==='review_released';
        const id=(released?'released_':'notice_')+work.id;
        if (released && !store.commandReceipt(principal,'notice_'+work.id)) return;
        if (store.commandReceipt(principal,id)) return;
        const text=released ? '原请求已解除暂停。没有重新提交，解除也不能确认原操作是否生效。' :
            store.unresolved(work.id) ? '工具执行回执未确认。已停止重发，请先核对原操作记录。可以继续文字讨论。' :
            '原请求没有交付完整答复。请先核对原始记录，期间可以继续文字讨论。';
        let seq;
        store.command(principal,id,{key},()=>{
            if (store.work(work.id)?.status!==work.status) throw Error('NOTICE_STALE');
            seq=store.insertMessage({id,key:topic.key,role:'assistant',content:'【状态提醒】'+text,
                senderName:'任务状态',historyMetadata:{missingReplyNotice:true}});
            return {seq,workId:work.id,status:work.status,version:key,at:Date.now()};
        });
        if (!seq) return;
        this.runner.publish(topic.key,'change_seq',{seq});
        const actor=topic.actor;
        let device='unavailable';
        if (actor.kind==='desktop' && this.runner.resolveAcceptedTopic(work)?.actor.principal===work.principal) {
            const target={storageId:store.storageId,workspace:topic.workspace,deviceId:actor.deviceId};
            if (chat.config?.webSocketServer?.sendCoreUserNotification?.(target,'Core',text)) device='queued';
        }
        store.command(principal,'device_'+id,{key},()=>({device,at:Date.now()}));
    }

    // Only called for a new transition, including an interrupted Work fenced
    // by the existing startup recovery. Reads and SSE never dispatch a model.
    start(id) {
        if (this.runner.draining || this.pending.has(id)) return;
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
        const done = Promise.resolve().then(() => this.inspect(id, signal))
            .catch(() => { /* Advice is optional and cannot change Work settlement. */ })
            .finally(() => this.pending.delete(id));
        this.pending.set(id, { controller, done });
    }

    read(work, evidence) {
        const { store } = this.runner;
        const { key } = snapshot(store, work, evidence);
        const result = store.commandReceipt(principal, 'answer_' + key);
        if (result) return JSON.parse(result.result_json);
        if (this.pending.get(work.id)?.key === key) return { state: 'checking' };
        if (store.commandReceipt(principal, 'claim_' + key)) return { state: 'unavailable' };
    }

    async inspect(id, signal) {
        const { runner } = this;
        const { store, chat } = runner;
        signal.throwIfAborted();
        const work = store.work(id);
        if (work?.status !== 'review_required' || work.group_ordinal !== null || work.pending_final_json ||
            work.reply_message_id || !/^(desktop|mobile):/.test(work.principal)) return;
        const topic = runner.resolveAcceptedTopic(work);
        const config = JSON.parse(work.frozen_config_json);
        if (topic?.ownerType !== 'agent' || !config.model || config.game || config.sponsoredByWorkId) return;
        const evidence = readEvidence(store, id);
        const { key, tasks } = snapshot(store, work, evidence);
        try { this.notice(work,topic,key); } catch { /* no resend on uncertain delivery */ }
        // No inference is needed for a missing reply with no tool or task to investigate.
        if (!tasks.length && !evidence.some(row => row.state === 'unknown')) return;
        this.pending.get(id).key = key;
        const current = () => {
            if (runner.draining) return false;
            const row = store.work(id);
            return row?.status === 'review_required' && row.principal === work.principal &&
                row.conversation_id === topic.key && runner.resolveAcceptedTopic(row)?.ownerId === topic.ownerId &&
                snapshot(store, row, readEvidence(store, id)).key === key;
        };
        const fence = () => {
            signal.throwIfAborted();
            if (!current()) throw Error('ADVICE_FENCED');
        };
        let claimed = false;
        store.command(principal, 'claim_' + key, { key }, () => {
            fence();
            claimed = true;
            return { claimed: true };
        });
        if (!claimed) return;
        let response;
        const sink = new CoreTurnSink({ signal, observe() {}, commit: text => {
            fence();
            response = text.trim();
        } });
        let result = { state: 'unavailable' };
        try {
            const choices = await withRecoveryCapacity(signal,()=>advise({ chat, config, signal, fence, workspace: topic.workspace,
                workId: 'advice_' + key, evidence, tasks, sink }));
            if (!signal.aborted && sink.committed && choices.includes(response)) {
                result = { state: 'ready', action: response };
            }
        } catch { /* Fail closed, no provider retry or free-form fallback. */ }
        if (runner.draining || signal.aborted) return;
        if (current()) store.command(principal, 'answer_' + key, { key }, () => result);
        // Invalidate even a discarded check. A changed receipt must not leave
        // an old "checking" indicator on the client, or resurrect a release.
        this.pending.get(id).key = null;
        if (store.work(id)?.status === 'review_required') {
            runner.publish(topic.key, 'work_state', { workId: id, status: work.status });
        }
    }

    cancel(id) {
        this.pending.get(id)?.controller.abort();
    }

    drain() {
        for (const task of this.pending.values()) task.controller.abort();
        this.closed ??= Promise.allSettled([...this.pending.values()].map(task => task.done));
        return this.closed;
    }
}

// Literal text uses the native scoped provider path. Only this principal's
// own discussion turns may enter the packet, even after an operator release.
async function discuss({ runner, topic, work, config, signal, fence, sink }) {
    const { db } = runner.store;
    const check = () => {
        fence();
        const live = runner.resolveAcceptedTopic(work);
        if (!canDiscuss(live,live?.actor) || live.key!==topic.key || live.actor.principal!==work.principal)
            throw Error('DISCUSSION_AUTHORITY_CHANGED');
    };
    check();
    const recent = () => db.prepare(`SELECT m.role,m.content FROM messages m
        JOIN works w ON (m.id=w.user_message_id OR m.id=w.reply_message_id)
        WHERE w.conversation_id=? AND m.conversation_id=w.conversation_id AND w.principal=?
          AND json_extract(w.frozen_config_json,'$.reviewDiscussion')=1 AND m.deleted=0
          AND (w.id=? OR (w.status='completed' AND w.admitted_seq<?))
        ORDER BY m.ordinal DESC LIMIT 12`).all(topic.key,work.principal,work.id,work.admitted_seq);
    const rows = recent();
    if (rows[0]?.role !== 'user') throw Error('DISCUSSION_SOURCE_CHANGED');
    const body = { model:config.model, stream:false, messages:[
        {role:'system',content:'只作文字讨论，分析原因和建议。没有执行操作，不调用工具、不声称已处理、解除或重试。你仅能看到近期文字讨论和待核工作数量。'},
        ...rows.slice().reverse()
    ] };
    const expected = JSON.stringify(body.messages);
    return require('../modules/requestExecutionContext').runCoreTurn({
        signal, workId:work.id, workspace:topic.workspace, fence:check, textOnly:true, observe(){}
    }, () => runner.chat.executeTurn({ body, signal, recoveryAdvice:true,
        authorizeProvider: (url,raw) => {
            check();
            const sent = JSON.parse(raw);
            if (sent.stream!==false || sent.tools || sent.functions || JSON.stringify(sent.messages)!==expected ||
                url!==runner.chat.config.apiUrl+'/v1/chat/completions' || JSON.stringify(recent())!==JSON.stringify(rows) ||
                db.prepare("UPDATE works SET dispatched=1 WHERE id=? AND status='running' AND dispatched=0").run(work.id).changes!==1)
                throw Error('DISCUSSION_OUTBOUND_MISMATCH');
            const held = db.prepare("SELECT id FROM works WHERE conversation_id=? AND status='review_required'").all(topic.key);
            return {pending:held.length, unknownTools:held.filter(row=>runner.store.unresolved(row.id)).length};
        }
    },sink));
}

module.exports = { RecoveryAdvice, discuss };
