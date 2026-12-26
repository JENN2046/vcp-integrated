'use strict';

// Only positive terminal evidence permits a new decision. Keep this aligned
// with the independent updater check, including unknown future state values.
const unresolved = "state NOT IN ('settled','not_dispatched') OR state IS NULL";

function hasUnresolvedAttempt(db, taskId) {
    return !!db.prepare('SELECT 1 FROM core_aa_attempts WHERE task_id=? AND (' + unresolved + ') LIMIT 1').get(taskId);
}

function hasUnresolvedDelegation(db, principal) {
    return !!db.prepare(`SELECT 1 FROM works w JOIN core_aa_tasks a ON a.work_id=w.id
        WHERE w.principal=? AND (a.state NOT IN ('completed','failed') OR EXISTS
        (SELECT 1 FROM core_aa_attempts WHERE task_id=a.id AND (${unresolved}))) LIMIT 1`).get(principal);
}

function reviewAttempts(db, workId) {
    return db.prepare(`SELECT x.task_id,x.id,x.state FROM core_aa_attempts x
        JOIN core_aa_tasks a ON a.id=x.task_id WHERE a.work_id=? ORDER BY x.task_id,x.id`).all(workId);
}

module.exports = { hasUnresolvedAttempt, hasUnresolvedDelegation, reviewAttempts };
