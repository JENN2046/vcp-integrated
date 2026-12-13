'use strict';

// Lab operator only. No host registration, HTTP/IPC route, path argument,
// credential handling, principal substitution or production enable switch.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const operator = 'operator:expired-desktop-review';
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function requireFact(condition, code) {
    if (!condition) throw Object.assign(new Error(code), { code });
}

function isolatedStore(fixture) {
    const { store } = fixture.core;
    const file = store.db.location();
    const dir = fs.realpathSync(os.tmpdir());
    const root = fs.realpathSync(fixture.root);
    requireFact(path.dirname(root) === dir && /^core-remote-test-[a-z0-9]+$/i.test(path.basename(root)) &&
        file && fs.realpathSync(file) === path.join(root, 'core', 'core.sqlite') &&
        fs.lstatSync(file).nlink === 1 && /^https:\/\/127\.0\.0\.1:\d+$/.test(fixture.endpoint),
    'ISOLATED_FIXTURE_REQUIRED');
    const binding = Object.fromEntries(store.db.prepare(
        "SELECT key,value FROM core_metadata WHERE key IN ('storage_id','authority','local_workspace','remote_origin')"
    ).all().map(row => [row.key, row.value]));
    requireFact(binding.storage_id === store.storageId && binding.authority === 'local' &&
        binding.local_workspace === fixture.workspace && binding.remote_origin === fixture.endpoint,
    'CORE_BINDING_CHANGED');
    return store;
}

function inspect(fixture, workId) {
    const { db, storageId } = isolatedStore(fixture);
    requireFact(typeof workId === 'string' && /^[a-f0-9-]{36}$/.test(workId), 'INVALID_WORK_ID');
    const work = db.prepare(`SELECT w.id,w.principal,w.conversation_id,w.status,w.error_code,w.created_at,
        w.reply_message_id,w.pending_final_json IS NOT NULL AS has_pending,w.dispatched
        FROM works w JOIN conversations c ON c.id=w.conversation_id
        JOIN core_topics t ON t.id=w.conversation_id
        WHERE w.id=? AND c.workspace=? AND t.owner_type='agent' AND t.deleted=0
        AND w.external_source_json IS NULL`).get(workId, fixture.workspace);
    requireFact(work && /^desktop:[a-f0-9-]{36}$/.test(work.principal), 'DESKTOP_WORK_REQUIRED');
    requireFact(work.status === 'review_required' && work.error_code === 'TOOL_EXECUTION_UNCONFIRMED' &&
        work.dispatched === 1 && !work.reply_message_id && !work.has_pending, 'WORK_NOT_ELIGIBLE');
    const session = db.prepare('SELECT expires,scopes FROM mobile_sessions WHERE id=?').get(work.principal.slice(8));
    requireFact(session && JSON.parse(session.scopes).includes('desktop') && Number.isSafeInteger(session.expires) &&
        session.expires > 0 && session.expires <= Date.now(), 'PROVEN_EXPIRED_DESKTOP_REQUIRED');
    const calls = db.prepare(`SELECT id,plugin_name AS name,status,error_code AS errorCode FROM work_invocations
        WHERE work_id=? ORDER BY id`).all(work.id).map(row => ({ ...row }));
    requireFact(calls.some(call => call.status === 'unknown') &&
        calls.every(call => ['returned','error','unknown'].includes(call.status)), 'TOOL_RECEIPTS_CHANGED');
    requireFact(!db.prepare(`SELECT 1 FROM works WHERE conversation_id=? AND
        status IN ('queued','running','waiting_approval','cancelling')`).get(work.conversation_id) &&
        !db.prepare('SELECT 1 FROM core_aa_tasks WHERE work_id=?').get(work.id), 'WORK_NOT_IDLE');

    return { workId, createdAt: work.created_at, expiredAt: session.expires, reason: work.error_code, calls,
        fingerprint: digest([storageId, fixture.workspace, work, session, calls]) };
}

function preview(fixture, workId) {
    return isolatedStore(fixture).transaction(() => inspect(fixture, workId));
}

function release(fixture, { workId, fingerprint, requestId, confirmed }) {
    requireFact(confirmed === true && /^[a-f0-9]{64}$/.test(fingerprint), 'EXPLICIT_REVIEW_REQUIRED');
    const store = isolatedStore(fixture);
    return store.command(operator, requestId, { action: 'release-expired-desktop', workId, fingerprint }, () => {
        // Repeat every eligibility check under Core's BEGIN IMMEDIATE lock.
        const current = inspect(fixture, workId);
        requireFact(current.fingerprint === fingerprint, 'STALE_REVIEW');
        const state = store.setState(workId, 'review_released', current.reason);
        return { ...state, operator, requestId, fingerprint, reviewedAt: Date.now() };
    });
}

// The operator sees only metadata. Never accept a list, a default 'yes', or
// a stale preview; EOF or any other answer leaves the review fence in place.
async function confirmInConsole(fixture, workId, terminal) {
    const p = preview(fixture, workId);
    const prompt = [
        '隔离核对 · 原桌面会话已过期',
        '工作编号 ' + p.workId,
        '受理时间 ' + new Date(p.createdAt).toISOString(),
        '原身份到期时间 ' + new Date(p.expiredAt).toISOString(),
        ...p.calls.map(call => JSON.stringify(call.name) + ' · ' + call.status),
        '仅在核实外部影响后解除这一笔。不会重新执行、撤回工具操作或补写助手回复。',
        '输入 RELEASE ' + p.workId + ' 确认，其他输入取消。 ',
    ].join('\n');
    const decision = await terminal.question(prompt);
    if (decision !== 'RELEASE ' + p.workId) return { cancelled: true };
    return release(fixture, { workId, fingerprint: p.fingerprint, confirmed: true, requestId: randomUUID() });
}

module.exports = { preview, release, confirmInConsole };
