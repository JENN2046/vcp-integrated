'use strict';

const { createHash } = require('node:crypto');
const { isolatedStudioResponseReview } = require('./store');

// Only a local write may be retried. Never wrap provider, plugin or AA dispatch.
function isContention(error) {
    return ['SQLITE_BUSY','SQLITE_LOCKED'].includes(error?.code) ||
        (error?.code==='ERR_SQLITE_ERROR' && [5,6].includes(error.errcode & 255));
}

function retryContention(write, check) {
    try { return write(); }
    catch (error) {
        if (!isContention(error)) throw error;
        if (!check()) throw error;
        return write();
    }
}

function readEvidence(store, id) {
    const rows = store.db.prepare(`SELECT id,plugin_name,status,record_id FROM work_invocations
        WHERE work_id=? ORDER BY rowid`).all(id);
    return rows.map(row => ({
        invocationId: row.id, name: row.plugin_name, state: row.status,
        host: row.record_id ? require('../modules/toolCallRecordStore').readToolReceipt(row.record_id, row.plugin_name) : 'unknown'
    }));
}

// Fingerprint only original facts, not model suggestions or a refresh timestamp.
// Host records are optional and can settle independently of the Core ledger.
function reviewVersion(store,work,evidence=readEvidence(store,work.id),tasks=[]) {
    const db=store.db;
    const calls=db.prepare(`SELECT id,record_id,error_code FROM work_invocations
        WHERE work_id=? ORDER BY rowid`).all(work.id);
    const observed=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='core_invocation_observations'").get()
        ? db.prepare(`SELECT o.key,o.kind,o.status,o.reconnected FROM core_invocation_observations o
            JOIN work_invocations i ON i.id=o.invocation_id WHERE i.work_id=? ORDER BY o.rowid`).all(work.id) : [];
    const delegates=db.prepare(`SELECT id,invocation_id,state,revision FROM core_aa_tasks
        WHERE work_id=? ORDER BY rowid`).all(work.id);
    return createHash('sha256').update(JSON.stringify([store.storageId,work.conversation_id,
        work.id,work.principal,work.request_id,work.status,work.error_code,work.user_message_id,
        work.reply_message_id,work.group_step,work.pending_final_json,calls,evidence,observed,delegates,tasks])).digest('hex');
}

// Read the same exception used at admission and dispatch. It only applies to
// independent studio requests, never to ordinary messages in the same topic.
function reviewImpact(store, workId, principal) {
    const row = store.db.prepare(`SELECT (${isolatedStudioResponseReview}) AS independent
        FROM works b WHERE b.id=? AND b.status='review_required'`).get(workId);
    if (!row) return null;
    const independent = row.independent === 1;
    return {
        independentCoordination: independent,
        blocksSubmission: !(independent && principal === 'jsostudio:coordination')
    };
}

// A projection for the authenticated caller. Never expose another principal,
// its session, or the original tool request/response through this view.
function describeRecovery(core, work, actor, tasks) {
    if (work.status === 'review_released') return { kind: 'released', blocksSubmission: false,
        requiresHuman: false, canRelease: false, canReconcile: false };
    if (work.status !== 'review_required') return undefined;
    const impact = reviewImpact(core.store, work.id, actor.principal);
    if (!impact) return undefined;
    const source = work.principal === 'jsostudio:coordination' ? 'studio' :
        work.principal.startsWith('desktop:') ? 'desktop' :
        work.principal.startsWith('mobile:') ? 'mobile' : 'service';
    const device = source === 'desktop' || source === 'mobile';
    let ownerAvailable = null;
    if (device) {
        try { ownerAvailable = !!core.liveActor(work.principal, 'execute'); }
        catch (error) {
            if (![401,403].includes(error.status)) throw error;
            ownerAvailable = false;
        }
    }
    const owner = actor.principal === work.principal;
    const evidence = owner && ownerAvailable ? readEvidence(core.store, work.id) : null;
    const advice = evidence && core.runner.advice?.read(work, evidence);
    return {
        ...impact, source, ownerAvailable, ...(advice && { advice }),
        kind: impact.independentCoordination ? 'history' : 'review',
        requiresHuman: !impact.independentCoordination,
        canRelease: device && owner && ownerAvailable === true,
        ...(evidence && { evidenceVersion:reviewVersion(core.store,core.store.work(work.id),evidence,tasks) }),
        canReconcile: !!evidence?.length,
        ...(evidence?.length && { evidence })
    };
}

module.exports = { describeRecovery, reviewVersion, reviewImpact, readEvidence, retryContention, isContention };
