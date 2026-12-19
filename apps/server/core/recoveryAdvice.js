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

    // Run inside the Work transition. The command savepoint isolates optional
    // message failures. The original status remains recoverable on subscription.
    notice(workId, version) {
        const { store } = this.runner;
        const nested = store.db.isTransaction;
        try {
            const work = store.work(workId);
            if (!['review_required', 'review_released'].includes(work?.status) ||
                work.group_ordinal !== null || work.pending_final_json || work.reply_message_id ||
                !/^(desktop|mobile):/.test(work.principal)) return;
            const config = JSON.parse(work.frozen_config_json);
            if (!config.model || config.game || config.sponsoredByWorkId) return;
            const topic = this.visibleTopic(work);
            if (!canDiscuss(topic, topic?.actor) || topic.actor.principal !== work.principal) return;
            const released = work.status === 'review_released';
            const id = (released ? 'released_' : 'notice_') + workId;
            const prior = store.commandReceipt(principal, id);
            if (prior) {
                // Older hosts could send before recording any device receipt.
                // Absence of that receipt cannot prove an unsent notification.
                const saved = JSON.parse(prior.result_json);
                if (saved.claimBeforeSend) this.deliver(work, topic, id, saved.seq);
                return;
            }
            const key = version || snapshot(store, work, readEvidence(store, workId)).key;
            const text = released ? '原请求已解除暂停。没有重新提交，解除也不能确认原操作是否生效。' :
                store.unresolved(workId) ? '工具执行回执未确认。已停止重发，请先核对原操作记录。可以继续文字讨论。' :
                '原请求没有交付完整答复。请先核对原始记录，期间可以继续文字讨论。';
            const { seq } = store.command(principal, id, { key }, () => {
                if (store.work(workId)?.status !== work.status) throw Error('NOTICE_STALE');
                const seq = store.insertMessage({ id, key:topic.key, role:'assistant', content:'【状态提醒】'+text,
                    senderName:'任务状态', historyMetadata:{missingReplyNotice:true, workId} });
                return { seq, workId, status:work.status, version:key, claimBeforeSend:true, at:Date.now() };
            }, { nested });
            // Never publish a rolled-back message or send from the writer transaction.
            queueMicrotask(() => {
                try {
                    if (this.runner.draining || !store.commandReceipt(principal, id)) return;
                    this.runner.publish(topic.key, 'change_seq', { seq });
                    this.deliver(work, topic, id, seq);
                } catch { /* The durable change is still readable after reconnect. */ }
            });
        } catch (error) {
            // A failed notice can wait for reconnect. A lost Work transaction
            // must stop the caller, including every remaining Work in recover().
            if (nested && !store.db.isTransaction) throw error;
            return false;
        }
    }

    deliver(work, topic, id, seq) {
        const { store, chat } = this.runner;
        if (topic.actor.kind !== 'desktop' || store.db.isTransaction ||
            store.commandReceipt(principal, 'device_'+id) || store.commandReceipt(principal, 'sending_'+id)) return;
        const current = store.work(work.id);
        if (current.status !== work.status || current.principal !== work.principal ||
            this.visibleTopic(current)?.key !== topic.key) return;
        const row = store.db.prepare(`SELECT content FROM messages WHERE id=? AND conversation_id=?
            AND created_seq=? AND deleted=0 AND rev=1 AND NOT EXISTS
            (SELECT 1 FROM core_topic_reads WHERE topic_id=? AND principal=? AND read_seq>=?)`)
            .get(id, topic.key, seq, topic.key, work.principal, seq);
        if (!row) return;
        const target = { storageId:store.storageId, workspace:topic.workspace, deviceId:topic.actor.deviceId };
        // Only claim after locating the live, authorized socket. A crash after
        // claim leaves the external outcome unknown. Never infer delivery or retry.
        const queued = chat.config?.webSocketServer?.sendCoreUserNotification?.(target, 'Core', row.content, () => {
            let claimed = false;
            store.command(principal, 'sending_'+id, { seq }, () => {
                if (store.work(work.id)?.status !== work.status) throw Error('NOTICE_STALE');
                claimed = true;
                return { workId:work.id, seq, at:Date.now() };
            });
            return claimed;
        });
        if (queued) store.command(principal, 'device_'+id, { seq }, () =>
            ({ device:'queued', workId:work.id, seq, at:Date.now() }));
    }

    // Original subject only. A released Work is never a pending fault.
    // This path must not call start(), inspect(), model or tool code.
    resume(owner, topicKey) {
        if (this.runner.draining) return;
        try {
            const { db } = this.runner.store;
            const pending = "SELECT id FROM works WHERE principal=? AND status='review_required'";
            const rows = topicKey === undefined
                ? db.prepare(pending+' ORDER BY admitted_seq').all(owner)
                : db.prepare(pending+' AND conversation_id=? ORDER BY admitted_seq').all(owner, topicKey);
            for (const { id } of rows) this.notice(id);
            // A failed release savepoint leaves the authoritative manual command
            // intact. Recover only its explanation, never the earlier fault.
            if (topicKey === undefined) return;
            const missed = db.prepare(`SELECT w.id FROM works w WHERE w.principal=? AND w.conversation_id=?
                AND w.status='review_released' AND NOT EXISTS (SELECT 1 FROM idempotency_receipts r
                    WHERE r.principal=? AND r.op_id='released_'||w.id)`).all(owner, topicKey, principal);
            for (const {id} of missed) {
                const receipt = db.prepare(`SELECT result_json FROM idempotency_receipts WHERE principal=?
                    AND json_extract(result_json,'$.releaseNoticeDeferred')=1
                    AND json_extract(result_json,'$.workId')=? AND json_extract(result_json,'$.status')='review_released'
                    LIMIT 1`).get(owner,id);
                if (receipt) this.notice(id, JSON.parse(receipt.result_json).evidenceVersion);
            }
        } catch { /* Optional notices cannot prevent the subscription. */ }
    }

    // Only called for a new transition, including an interrupted Work fenced
    // by the existing startup recovery. Reads and SSE never dispatch a model.
    start(id) {
        if (this.runner.draining || this.pending.has(id)) return;
        const controller = new AbortController();
        const signed=this.runner.store.work(id)?.principal.startsWith('r3:');
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(signed?90000:15000)]);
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
        const signed=work?.principal.startsWith('r3:');
        if (work?.status !== 'review_required' || work.group_ordinal !== null || work.pending_final_json ||
            (signed ? !runner.followup()?.recoveryEnabled : work.reply_message_id || !/^(desktop|mobile):/.test(work.principal))) return;
        const topic = runner.resolveAcceptedTopic(work);
        const config = JSON.parse(work.frozen_config_json);
        if (topic?.ownerType !== 'agent' || !config.model || config.game || config.sponsoredByWorkId) return;
        const evidence = readEvidence(store, id);
        const { key, tasks } = snapshot(store, work, evidence);
        // No inference is needed for a missing reply with no tool or task to investigate.
        if (!signed && !tasks.length && !evidence.some(row => row.state === 'unknown')) return;
        if (signed) {
            const {p}=runner.followup().load(work);
            if(config.phase!=='review')config.model=p.policy.providerChain?.[0]||p.policy.model;
        }
        this.pending.get(id).key = key;
        const current = () => {
            if (runner.draining || signed && !runner.followup()?.recoveryEnabled) return false;
            const row = store.work(id);
            return row?.status === 'review_required' && row.principal === work.principal &&
                row.conversation_id === topic.key && runner.resolveAcceptedTopic(row)?.ownerId === topic.ownerId &&
                snapshot(store, row, readEvidence(store, id)).key === key;
        };
        const fence = () => {
            signal.throwIfAborted();
            if (!current()) throw Error('ADVICE_FENCED');
        };
        // Commit the one-time notice with the diagnostic claim. A late model
        // response cannot settle or release the original Work.
        let claimed = false, noticeSeq;
        store.command(principal, 'claim_' + key, { key }, () => {
            fence();
            if (signed && !work.reply_message_id &&
                !store.db.prepare('SELECT 1 FROM messages WHERE id=?').get('notice_'+id)) {
                noticeSeq=store.insertMessage({id:'notice_'+id,key:topic.key,role:'assistant',
                    content:'这项责任的上次执行结果还无法确认。我已停止重发。请核对原执行记录，期间可以继续在这里讨论。',
                    historyMetadata:{missingReplyNotice:true}});
            }
            claimed = true;
            return { claimed: true };
        });
        if (!claimed) return;
        if (noticeSeq) runner.publish(topic.key,'change_seq',{seq:noticeSeq});
        let response;
        const sink = new CoreTurnSink({ signal, observe() {}, commit: text => {
            fence();
            response = text.trim();
        } });
        let result = { state: 'unavailable' };
        try {
            const choices = await withRecoveryCapacity(signal,()=>advise({ chat, config, signal, fence, workspace: topic.workspace,
                workId: 'advice_' + key, evidence, tasks, sink, signed,
                providerIssue:signed?store.providerIssue(work)?.category:undefined }));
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
    const recent = () => config.answerOriginal
        ? db.prepare("SELECT role,content FROM messages WHERE conversation_id=? AND id=? AND rev=? AND role='user' AND deleted=0")
            .all(topic.key,work.user_message_id,config.regenerateReply.revision)
        : db.prepare(`SELECT m.role,m.content FROM messages m
        JOIN works w ON (m.id=w.user_message_id OR m.id=w.reply_message_id)
        WHERE w.conversation_id=? AND m.conversation_id=w.conversation_id AND w.principal=?
          AND json_extract(w.frozen_config_json,'$.reviewDiscussion')=1 AND m.deleted=0
          AND (w.id=? OR (w.status='completed' AND w.admitted_seq<?))
        ORDER BY m.ordinal DESC LIMIT 12`).all(topic.key,work.principal,work.id,work.admitted_seq);
    const rows = recent();
    if (rows[0]?.role !== 'user') throw Error('DISCUSSION_SOURCE_CHANGED');
    const body = { model:config.model, stream:false, messages:[
        {role:'system',content:config.answerOriginal ?
            '请直接用文字回答原问题。之前的操作可能已经生效，不调用工具、不重复执行、不声称操作成功。仅能看到原问题文字，缺少的资料请说明。' :
            '只作文字讨论，分析原因和建议。没有执行操作，不调用工具、不声称已处理、解除或重试。你仅能看到近期文字讨论和本话题的计数。pending 是待核工作总数，unknownTools 是其中含有工具执行结果未确认的工作数。工具可能已生效，不能推断成功或失败。用自然语言解释，不必复述字段名。可建议核对原工作回执或另行授权只读核查，不能建议重发未知操作。'},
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
