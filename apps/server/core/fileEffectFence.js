'use strict';

const { projectEffect } = require('../modules/fileOperationReceipt');

// Old rows have no effect projection. A signed grant can still identify the
// original project. A transport registration or a digest of a set of roots
// cannot prove that a changed registration admits disjoint resources.
function previous(row, progress) {
    if (row.effect_scope_json != null) return JSON.parse(row.effect_scope_json);
    const config = JSON.parse(row.frozen_config_json);
    if (row.principal.startsWith('r3:') && config.nativeWorkspace === true) {
        const policy = progress?.store.prior(row.principal.slice(3))?.background;
        if (policy?.access === 'read') return null;
        return policy?.space ? projectEffect(policy.space, policy.spaceIdentity) : {};
    }
    return Object.hasOwn(config.toolBindings || {}, row.plugin_name) ? {} : null;
}

function conflicts(a, b, unresolved) {
    if (!a.targets?.length || !b.targets?.length) return true;
    return a.targets.some(id => b.lineage.includes(id)) || b.targets.some(id => a.lineage.includes(id)) ||
        (unresolved && Object.values(b.pending || {}).some(ids => ids.some(id => a.lineage.includes(id))));
}

// Synchronous single-writer check immediately before the dispatch record.
// Neither approval nor a new topic settles another invocation.
function check(store, scope, progress) {
    if (!scope) return;
    for (const row of store.db.prepare(`
        SELECT i.effect_scope_json,i.plugin_name,i.status,w.status AS work_status,w.frozen_config_json,w.principal
        FROM work_invocations i JOIN works w ON w.id=i.work_id
        WHERE w.status!='review_released' AND (i.status='unknown'
            OR (i.status='dispatched' AND (i.effect_scope_json!='false'
                OR (w.status='completed' AND i.effect_scope_json IS NULL)))
            OR (w.status='review_required' AND w.principal GLOB 'r3:*' AND i.status='returned'))
    `).iterate()) {
        const prior = previous(row, progress);
        // A timer can dispatch after its parent Work has completed. That
        // Work's status alone cannot settle a missing timer receipt.
        const unresolved = row.status === 'unknown' || row.work_status === 'completed';
        if (prior && conflicts(scope, prior, unresolved)) {
            const code = 'FILE_WRITE_REVIEW_REQUIRED';
            throw Object.assign(new Error(code + ': 原文件操作仍在执行或结果待核，本次写入未派发。请先只读核对原工作和文件，勿重复提交。'), { code });
        }
    }
}

function record(store, work, event, progress) {
    check(store, event.effectScope, progress);
    store.db.prepare(`INSERT INTO work_invocations (id,work_id,plugin_name,record_id,status,effect_scope_json)
        VALUES(?,?,?,?,'dispatched',?)`).run(event.invocationId, work.id, event.pluginName,
        event.recordId, event.effectScope === undefined ? null : JSON.stringify(event.effectScope));
}

module.exports = { check, record };
