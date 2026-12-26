'use strict';

// Read-only preflight for explicitly selected first-round failures. An intact
// failure receipt does not prove that no remote effect occurred.
const { DatabaseSync } = require('node:sqlite');
const { createDelegationContinuity } = require('../apps/server/Plugin/AgentAssistant/delegationContinuity');
const fs = require('node:fs');
const path = require('node:path');

function inspect(db, directory, task) {
    const row = db.prepare("SELECT work_id, invocation_id, identity_json, state, revision FROM core_aa_tasks WHERE id=?").get(task);
    if (!row || row.state !== 'failed' || row.revision !== 1) return 'TASK_NOT_FAILED_REV1';
    const attempts = db.prepare('SELECT id, state FROM core_aa_attempts WHERE task_id=? LIMIT 2').all(task);
    if (attempts.length !== 1 || attempts[0].id !== task + '-round-1' || attempts[0].state !== 'prepared') {
        return 'ATTEMPTS_REQUIRE_REVIEW';
    }
    try {
        const identity = JSON.parse(row.identity_json);
        if (identity.nativeTaskId !== task || identity.nativeRequestId !== row.work_id ||
            identity.invocationId !== row.invocation_id || identity.pluginName !== 'AgentAssistant' ||
            !db.prepare("SELECT 1 FROM work_invocations WHERE id=? AND work_id=? AND plugin_name='AgentAssistant' AND record_id IS ?")
                .get(row.invocation_id, row.work_id, identity.recordId ?? null)) return 'LINK_UNVERIFIED';
        if (!/^[^/\\\0\r\n]{1,160}$/.test(identity.agentBaseName)) return 'LINK_UNVERIFIED';
        for (const name of [task + '.native.json', identity.agentBaseName + '_' + task + '.md']) {
            if (!fs.lstatSync(path.join(directory, name)).isFile()) return 'ARCHIVE_UNVERIFIED';
        }
        const receipt = createDelegationContinuity(directory, directory).read(identity);
        if (receipt?.state !== row.state || receipt.revision !== row.revision) return 'ARCHIVE_UNVERIFIED';
    } catch { return 'ARCHIVE_UNVERIFIED'; }
    return 'NEEDS_INDEPENDENT_NO_DISPATCH_PROOF';
}

function preview(file, directory, tasks) {
    if (!path.isAbsolute(file) || !path.isAbsolute(directory) || !tasks.length || new Set(tasks).size !== tasks.length ||
        tasks.some(id => !/^aa-delegation-\d+-[a-f0-9]{8}$/.test(id))) throw Error('EXPLICIT_SCOPE_REQUIRED');
    const db = new DatabaseSync(file, { readOnly: true, allowExtension: false, timeout: 2000 });
    try {
        db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN');
        if (db.prepare('PRAGMA query_only').get().query_only !== 1) throw Error('READ_ONLY_REQUIRED');
        const totals = db.prepare("SELECT count(*) FILTER(WHERE state='prepared') prepared, " +
            "count(*) FILTER(WHERE state='dispatched') dispatched FROM core_aa_attempts").get();
        return { ...totals, selected: tasks.map(task => inspect(db, directory, task)) };
    } finally { db.close(); }
}

if (require.main === module) {
    const [, , file, directory, ...tasks] = process.argv;
    try { console.log(JSON.stringify(preview(file, directory, tasks))); }
    catch { console.error('AA_PREFLIGHT_FAILED'); process.exitCode = 1; }
}
module.exports = { preview };
