'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const active = new AsyncLocalStorage();
const stages = new Set([
    'turn','fc_seen','fc_accepted','fc_rejected','fc_invalid_json','fc_invalid_target',
    'fc_unknown_or_conflicting_name','text_seen','text_invalid','correction',
    'batch_denied','query_requested','scope_denied','format_invalid','arguments_protected',
    'auth_denied','plugin_missing','manager','preflight_denied','approval_denied',
    'dispatch','plugin_enter','result_protected','error_protected','returned','error',
    'unknown','settlement_failed'
]);
function count(stage) {
    const stats = active.getStore();
    if (stats && stages.has(stage)) stats[stage] = Math.min(65535, (stats[stage] || 0) + 1);
}
function query(name, stage) {
    if (name === 'ToolQuery') count(stage);
}
// Explicitly armed, private, one-shot synthetic cases only. Never persist payloads.
function destination(body) {
    const root = process.env.VCP_CORE_DATA_DIR;
    if (!root || !path.isAbsolute(root) || !process.getuid || !Array.isArray(body?.messages)) return;
    const last = body.messages.at(-1);
    if (last?.role !== 'user') return;
    const text = Array.isArray(last.content) ? last.content.find(p=>p?.type==='text')?.text : last.content;
    if (typeof text !== 'string') return;
    const match = /^R3验收-QD-([BCGF])。/u.exec(text);
    if (!match) return;
    const dir = path.join(root, 'tool-query-diagnostics');
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
        fs.realpathSync(dir) !== dir || Date.now()-stat.mtimeMs > 1800000) return;
    const armed = fs.lstatSync(path.join(dir,'armed'));
    if (!armed.isFile() || armed.uid !== process.getuid() || armed.nlink !== 1 ||
        (armed.mode & 0o077) || armed.size || Math.abs(Date.now()-armed.mtimeMs)>1800000) return;
    return path.join(dir,match[1]+'.json');
}
function run(body, execute) {
    let file;
    try { file = destination(body); } catch { /* disabled */ }
    if (!file) return execute();
    const stats = Object.create(null);
    return active.run(stats, async () => {
        count('turn');
        try { return await execute(); }
        finally {
            try { fs.writeFileSync(file, JSON.stringify(stats), {flag:'wx',mode:0o600}); }
            catch { /* Diagnostics never change delivery or replay a turn. */ }
        }
    });
}
module.exports = { run, count, query };
