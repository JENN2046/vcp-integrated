'use strict';

const {createHash, randomBytes} = require('node:crypto');
const native = require('../modules/requestExecutionContext');
const hash = (id,ticket) => createHash('sha256').update(JSON.stringify([id,ticket])).digest('hex');

// Observations are transport evidence, never business settlement. The raw
// capability, browser content and command arguments do not enter this table.
class InvocationContinuity {
    constructor(runner) {
        this.runner = runner;
        this.db = runner.store.db;
        this.db.exec(`CREATE TABLE IF NOT EXISTS core_invocation_observations (
            key TEXT PRIMARY KEY, invocation_id TEXT NOT NULL REFERENCES work_invocations(id),
            kind TEXT NOT NULL, status TEXT, reconnected INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS core_invocation_observed ON core_invocation_observations(invocation_id)`);
        this.unsubscribe = native.observeTransport(event=>this.receive(event));
    }

    reserve(work,invocation,requestId,kind) {
        const ticket = randomBytes(32).toString('base64url');
        const saved = this.db.prepare(`INSERT INTO core_invocation_observations(key,invocation_id,kind,created)
            SELECT ?,id,?,? FROM work_invocations WHERE work_id=? AND id=? AND plugin_name=? AND status='dispatched'`)
            .run(hash(requestId,ticket),kind,Date.now(),work.id,invocation.invocationId,invocation.pluginName);
        if (saved.changes!==1) throw Error('INVOCATION_CHECKPOINT_FENCED');
        return ticket;
    }

    receive({pluginName,requestId,ticket,status,reconnected}) {
        if (this.runner.draining || !['returned','error'].includes(status)) return false;
        const key = hash(requestId,ticket);
        const row = this.db.prepare(`SELECT i.work_id,o.status,o.kind FROM core_invocation_observations o
            JOIN work_invocations i ON i.id=o.invocation_id WHERE o.key=? AND i.plugin_name=? AND o.created>=?`)
            .get(key,pluginName,Date.now()-600000);
        if (!row) return false;
        const work = this.runner.store.work(row.work_id);
        if (!['running','waiting_approval','review_required'].includes(work?.status) ||
            !this.runner.resolveAcceptedTopic(work)) return false;
        if (row.status) return row.status===status;
        this.db.prepare('UPDATE core_invocation_observations SET status=?,reconnected=? WHERE key=? AND status IS NULL')
            .run(status,reconnected?1:0,key);
        if (work.status==='review_required') this.runner.publish(work.conversation_id,'work_state',{workId:work.id,status:work.status});
        return true;
    }

    describe(work,tasks) {
        // Manual release retires the reminder, not the underlying evidence.
        const observations=work.status==='review_released'?[]:this.observations(work.id);
        if (!observations.length && !tasks.length) return undefined;
        const verified=tasks.filter(task=>task.archive==='verified' && task.state==='completed').length;
        const waiting=tasks.filter(task=>['accepted','running','waiting','cancelling'].includes(task.state)).length;
        return {
            ...(observations.length && {observations}),
            ...(tasks.length && {delegation:{
                total:tasks.length,verified,waiting,
                unverified:tasks.filter(task=>task.state==='unknown').length,
                parentInterrupted:['cancelled','review_required','review_released','failed'].includes(work.status)
            }})
        };
    }

    observations(workId) {
        return this.db.prepare(`SELECT o.kind,o.status,o.reconnected,i.status AS settlement
            FROM core_invocation_observations o JOIN work_invocations i ON i.id=o.invocation_id
            WHERE i.work_id=? AND (i.status='unknown' OR (o.reconnected=1 AND i.status='returned')) ORDER BY o.rowid`).all(workId)
            .map(r=>({kind:r.kind,receipt:r.status||'missing',recovered:r.kind==='page_read'&&
                r.status==='returned'&&r.reconnected===1&&r.settlement==='returned'}));
    }
}
module.exports = {InvocationContinuity};
