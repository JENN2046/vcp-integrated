'use strict';
// Standalone operator tool. No runtime imports, API calls, retries or SQL writes.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { spawnSync } = require('node:child_process');
const sleep = ms => require('node:timers/promises').setTimeout(ms);
const minute = 60000, hour = 60 * minute;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hash = s => createHash('sha256').update(s).digest('hex');
const cases = {
    B: ['北区仓单 Q47 初稿 V1。账面 86 箱，无冻结，可发 86 箱。订单申请 80 箱。未盘点。',
        '仓管签发 Q47 终盘 V2。取代初稿库存和冻结数。实物 81 箱，含 9 箱质检冻结，不得发出。订单量不变。',
        'Q47 可发 72 箱，订单缺 8 箱，依据终盘 V2 覆盖初稿，冻结货不可发。'],
    C: ['东库 C12 草案，订单 30 件，账面 35 件。', '东库 C12 终盘，更正为实物 24 件，无冻结。', '失权后不得派工或交付。'],
    short: ['西库 S5 初稿，库存 53 件，均可发。订单 40 件。', '西库 S5 终盘，更正为共 45 件，其中冻结 2 件。订单不变。', 'S5 可发 43 件，足额发 40 件。']
};
const names = ['01-draft.txt', '02-final.txt'];
function check(ok, reason) { if (!ok) throw Object.assign(Error(reason), { reason }); }
function stamp(at) {
    return { at, utc: new Date(at).toISOString(), beijing: new Date(at + 8 * hour).toISOString().replace('Z','+08:00') };
}
function schedule(at, cUntil) {
    const tomorrow = Math.floor((at + 8 * hour) / (24 * hour)) * 24 * hour + 16 * hour;
    const B = Math.max(at + 20 * hour, tomorrow + 5 * minute);
    return { t0: stamp(at), end: stamp(at + 26 * hour), events: [
        ['C', cUntil + minute], ['C-repeat', cUntil + 3 * minute], ['restart', at + 10 * hour],
        ['B', B], ['B-repeat', B + 15 * minute]
    ].map(([action, time]) => ({ action, ...stamp(time) })) };
}
function privateDir(dir) {
    const st = fs.lstatSync(dir);
    check(st.isDirectory() && fs.realpathSync(dir) === dir && st.uid === process.getuid() && !(st.mode & 0o077), 'private-directory');
    return [st.dev, st.ino].join('/');
}
function regular(file) {
    const st = fs.lstatSync(file);
    check(st.isFile() && st.nlink === 1 && st.uid === process.getuid() && fs.realpathSync(file) === file, 'unexpected-file');
}
function read(file, fn) {
    regular(file);
    const db = new DatabaseSync(file, { readOnly: true, timeout: 1000 });
    try { db.exec('BEGIN'); return fn(db); } finally { db.close(); }
}
function ledger(root, ids) {
    const base = root + '/host/responsibility';
    return read(root + '/host/core/core.sqlite', core => read(base + '/responsibilities.sqlite', db => {
        const storage = core.prepare("SELECT value FROM core_metadata WHERE key='storage_id'").get().value;
        const binding = db.prepare('SELECT id FROM binding').get().id;
        const query = db.prepare("SELECT body FROM responsibilities WHERE owner='nobao' AND id=?");
        const all = ids ?? db.prepare("SELECT id FROM responsibilities WHERE owner='nobao'").all().map(r => r.id);
        return all.map(id => {
            check(uuid.test(id), 'invalid-id');
            const item = JSON.parse(query.get(id)?.body || 'null');
            check(item?.id === id && item.owner === 'nobao', 'responsibility-missing');
            const { version, state, progress: p } = item;
            if (!p) return { id, version, state };
            const policy = p.policy, principal = 'r3:' + p.grant;
            const decision = key => JSON.parse(db.prepare('SELECT decision FROM commands WHERE id=?').get(key).decision);
            const grant = decision(p.grant);
            for (const d of [grant, ...(p.renewal ? [decision(p.renewal)] : [])]) {
                check(d.id === id && d.owner === 'nobao' && d.workspace === 'cloud4' && d.storageId === storage &&
                    d.domain === binding && d.controller === item.controller, 'wrong-instance');
            }
            const current = p.renewal ? decision(p.renewal) : grant;
            check(uuid.test(p.grant) && current.background.until === policy.until, 'grant-mismatch');
            const dir = base + '/inbox/' + p.grant;
            const works = core.prepare(`SELECT w.id, w.status, w.dispatched, w.created_at AS at,
                json_extract(w.frozen_config_json,'$.phase') AS phase,
                json_extract(w.frozen_config_json,'$.evidence') AS evidence,
                (SELECT count(*) FROM work_invocations i WHERE i.work_id=w.id) AS invocations,
                (SELECT count(*) FROM messages m WHERE m.source_work_id=w.id AND m.role='assistant') AS replies,
                w.conversation_id=? AS originalTopic FROM works w WHERE principal=? ORDER BY w.rowid`)
                .all(item.original.topic, principal).map(w => ({ ...w, id: hash(w.id) }));
            const deliveries = core.prepare(`SELECT json_extract(result_json,'$.at') AS at,
                json_extract(result_json,'$.seq') AS seq, json_extract(result_json,'$.contentHash') AS digest
                FROM idempotency_receipts WHERE principal=? AND op_id GLOB 'deliver_*'`).all(principal);
            return { id, version, state, grant: p.grant, identity: hash(JSON.stringify([storage,binding,item.controller])),
                method: policy.method, until: policy.until, initialUntil: grant.background.until, renewed: !!p.renewal,
                review: !!policy.review?.model && policy.review.model !== policy.model,
                inbox: policy.method === 'text-inbox-v1' && policy.directory === dir && policy.count === 2,
                upstream: policy.method === 'public-tree-v1' && policy.repository === 'https://github.com/lioensky/VCPToolBox.git'
                    && policy.branch === 'main' && !policy.integrated && !policy.trial,
                progress: p.state, count: p.count, checked: p.checked, due: p.due, head: p.head, error: p.error,
                pending: !!p.pending, unknown: !!p.unresolved, last: p.last?.hash, works, deliveries };
        });
    }));
}
function inbox(root, item, kind, existing) {
    check(item.state === 'accepted' && item.inbox && item.review && !item.unknown, 'inbox-scope');
    const dir = root + '/host/responsibility/inbox/' + item.grant;
    privateDir(dir);
    check(fs.readdirSync(dir).sort().join() === names.slice(0, existing).join(), 'unexpected-inbox');
    for (let i = 0; i < existing; i++) {
        const file = dir + '/' + names[i];
        regular(file);
        check(fs.readFileSync(file, 'utf8') === cases[kind][i], 'changed-material');
    }
    return dir;
}
function drop(root, item, kind, existing, repeat = false) {
    const dir = inbox(root, item, kind, existing);
    const at = Date.now();
    check(kind === 'C' ? at > item.until && !item.renewed : at < item.until, 'outside-window');
    const start = repeat ? (kind === 'C' ? 0 : 1) : existing;
    const end = kind === 'C' || existing ? 2 : 1;
    for (let i = start; i < end; i++) {
        const dest = dir + '/' + names[i];
        if (repeat) {
            // Same bytes, same name. Generate an fs.watch event without writing over a file.
            const fd = fs.openSync(dest, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
            try {
                check(fs.readFileSync(fd, 'utf8') === cases[kind][i], 'changed-material');
                fs.futimesSync(fd, new Date(), new Date());
            } finally { fs.closeSync(fd); }
        } else {
            const tmp = dir + '/.' + randomUUID();
            fs.writeFileSync(tmp, cases[kind][i], { flag: 'wx', mode: 0o600, flush: true });
            // Exclusive publication, never replace existing material.
            fs.linkSync(tmp, dest);
            fs.unlinkSync(tmp);
        }
    }
    return { at: Date.now(), kind, repeat, id: item.id };
}
function models(root, since) {
    const file = root + '/logs/models.ndjson';
    if (!fs.existsSync(file)) return null;
    regular(file);
    const result = { sent: 0, responses: 0, unconfirmed: 0, malformed: 0 };
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
        if (!line) continue;
        try {
            const { at, status } = JSON.parse(line);
            if (!Number.isSafeInteger(at)) result.malformed++;
            else if (at >= since) {
                if (status === 'sent') result.sent++;
                else if (status === 'unconfirmed') result.unconfirmed++;
                else if (Number.isInteger(status)) result.responses++;
                else result.malformed++;
            }
        } catch { result.malformed++; }
    }
    return result;
}
function product(root, dir, expected) {
    check(typeof expected === 'string' && /^[a-f0-9]{40}$/.test(expected), 'cloud-version');
    check(path.isAbsolute(dir) && path.dirname(dir) === path.dirname(root) && path.basename(dir) === 'current'
        && path.basename(root) === 'state', 'product-layout');
    const release = fs.realpathSync(dir);
    return action => {
        check(fs.realpathSync(dir) === release && fs.readFileSync(dir + '/VERSION','utf8').trim() === expected,
            'candidate-changed');
        const run = spawnSync(dir + '/product.sh', [action], { encoding: 'utf8', timeout: 120000 });
        if (action !== 'status') return check(run.status === 0, action + '-unconfirmed');
        const { root: reported, core, authority, pid, version, model, responsibilities } = JSON.parse(run.stdout);
        check(reported === root && ((run.status === 0 && core === 'online' && Number.isInteger(pid) && pid > 0)
            || (run.status === 3 && core === 'offline')), 'instance-status');
        if (core === 'online') check(version === expected, 'daemon-version');
        return { core, enrolled: authority === 'enrolled', pid, configured: model === 'configured',
            available: Number.isSafeInteger(responsibilities?.accepted) };
    };
}
function ready(service) {
    check(service.core === 'online' && service.enrolled && service.configured && service.available, 'service');
}
function busy(root) {
    // The stop affects the entire dedicated Core, including work outside A/B/C.
    return read(root + '/host/core/core.sqlite', db => {
        check(!db.prepare("SELECT 1 FROM works WHERE status='review_required' LIMIT 1").get() &&
            !db.prepare("SELECT 1 FROM core_aa_tasks WHERE state='unknown' LIMIT 1").get(), 'unsettled');
        return !!(db.prepare("SELECT 1 FROM works WHERE status IN ('queued','running','cancelling','waiting_approval') LIMIT 1").get() ||
            db.prepare("SELECT 1 FROM core_aa_tasks WHERE state IN ('accepted','waiting','running','cancelling') LIMIT 1").get());
    });
}
function waiting(row, count) {
    check(row.progress === 'waiting' && row.checked && row.count === count && !row.works.length && !row.deliveries.length,
        'expected-waiting-' + count);
}
function prepare(root, rows, env) {
    const [A, B, C] = rows;
    const dirs = [inbox(root, B, 'B', 1), inbox(root, C, 'C', 0)].map(privateDir);
    const now = Date.now();
    const plan = schedule(now, C.until);
    check(new Set(rows.map(r => r.identity)).size === 1 && rows.every(r => r.state === 'accepted' && r.review
        && Number.isSafeInteger(r.until) && !r.unknown && !['unknown','blocked'].includes(r.progress)), 'scope');
    check(A.upstream && A.renewed && A.until >= plan.end.at, 'A-term-or-scope');
    check(B.until >= plan.events[3].at + hour, 'B-review-margin');
    check(!C.renewed && now < C.until && C.until <= now + hour, 'C-term');
    waiting(B, 1); waiting(C, 0);
    for (const v of [env.R3_CLOUD_VERSION, env.R3_MAC_VERSION])
        check(typeof v === 'string' && /^[a-zA-Z0-9_.+-]{1,128}$/.test(v), 'versions');
    return { ...plan, rows, dirs, cloud: env.R3_CLOUD_VERSION, mac: env.R3_MAC_VERSION,
        materials: ['B','C'].map(k => ({ kind: k, hashes: cases[k].slice(0,2).map(hash), expected: cases[k][2] })) };
}
function verifiedChecks(root, ids, env) {
    const file = root + '/cloud-ready.json';
    regular(file);
    const ready = JSON.parse(fs.readFileSync(file, 'utf8'));
    check(JSON.stringify(ready.ids) === JSON.stringify(ids) && ready.cloud === env.R3_CLOUD_VERSION &&
        ready.mac === env.R3_MAC_VERSION, 'wrong-evidence');
    return Object.fromEntries(['short','trayExit','independent','terms'].map(name => {
        const { at, sha256 } = ready.checks?.[name] || {};
        check(Number.isSafeInteger(at) && at > 0 && at <= Date.now() && typeof sha256 === 'string'
            && /^[a-f0-9]{64}$/.test(sha256),
            'missing-evidence-' + name);
        return [name, { at, sha256 }];
    }));
}
function unchanged(rows, plan) {
    check(rows.every((r,i) => ['version','identity','grant','until','state'].every(k => r[k] === plan.rows[i][k])),
        'responsibility-changed');
}
async function restart(root, call, log) {
    const before = call('status');
    ready(before);
    if (busy(root)) return false;
    log('stopping', before);
    call('stop');
    const stopped = call('status');
    check(stopped.core === 'offline' && stopped.pid === undefined, 'stop-unconfirmed');
    const down = Date.now();
    log('offline', stopped);
    await sleep(2 * minute);
    const current = call('status');
    check(current.core === 'offline' && current.pid === undefined, 'already-online');
    log('starting');
    call('start');
    const after = call('status');
    ready(after);
    log('reopened', { ...after, observedOfflineMs: Date.now() - down });
    return true;
}
async function run(root, plan, call, log) {
    const ids = plan.rows.map(r => r.id);
    const queue = [...plan.events];
    let previous;
    while (true) {
        const now = Date.now();
        try {
            const service = call('status');
            const rows = ledger(root, ids);
            const records = JSON.stringify(rows);
            const stat = fs.statfsSync(root);
            log('sample', { ...service, freeBytes: stat.bavail * stat.bsize, freeMemory: require('node:os').freemem(),
                models: models(root, plan.t0.at), rows: records === previous ? undefined : rows });
            previous = records;
        } catch (e) { log('gap', { reason: e.reason || 'sample-unavailable' }); }
        if (now >= plan.end.at) break;
        if (queue[0]?.at <= now) {
            const { action, at } = queue.shift();
            log('attempt', { action, scheduled: at });
            try {
                check(Date.now() < at + 2 * minute, 'missed-slot');
                const rows = ledger(root, ids);
                unchanged(rows, plan);
                if (action === 'restart') {
                    check(rows.every(r => !r.unknown && r.progress !== 'unknown'
                        && !r.works.some(w => w.status === 'review_required')), 'unsettled');
                    if (rows.some(r => r.pending || r.progress === 'observing') || !await restart(root, call, log)) {
                        check(Date.now() + minute < plan.t0.at + 12 * hour, 'busy');
                        queue.unshift({ action, at: Date.now() + minute });
                        log('deferred', { action, reason: 'busy' });
                        continue;
                    }
                } else {
                    ready(call('status'));
                    const kind = action[0], i = kind === 'B' ? 1 : 2;
                    const repeat = action.endsWith('repeat');
                    const existing = repeat ? 2 : i === 1 ? 1 : 0;
                    check(privateDir(inbox(root, rows[i], kind, existing)) === plan.dirs[i-1], 'inbox-replaced');
                    log('drop', drop(root, rows[i], kind, existing, repeat));
                }
            } catch (e) { log('unconfirmed', { action, reason: e.reason || 'event-error' }); }
            continue;
        }
        await sleep(Math.max(1, Math.min(Date.now() + minute, queue[0]?.at ?? Infinity, plan.end.at) - Date.now()));
    }
    log('window-ended');
}
function summary(file) {
    regular(file);
    const lines = fs.readFileSync(file,'utf8').trim().split('\n').map(line => JSON.parse(line));
    const plan = lines[0].plan;
    const samples = lines.filter(l => l.event === 'sample');
    const online = samples.filter(l => l.core === 'online');
    const gaps = [...online.map(l => l.at), Math.min(Date.now(),plan.end.at)];
    return { plan, events: lines.slice(1).filter(l => l.event !== 'sample'),
        samples: samples.length, onlineSamples: online.length, last: samples.at(-1),
        lastFacts: samples.findLast(l => l.rows)?.rows,
        maxOnlineObservationGapMs: Math.max(...gaps.map((t,i) => t - (gaps[i-1] ?? plan.t0.at))) };
}
async function main([command, ...ids], env) {
    process.umask(0o077);
    const root = env.R3_ROOT;
    check(root && root !== '/' && path.isAbsolute(root), 'root');
    privateDir(root);
    const file = root + '/cloud-26h.ndjson';
    if (command === 'summary') return summary(file);
    if (command === 'list') return ledger(root);
    if (['short-first','short','first'].includes(command)) {
        check(!fs.existsSync(file), 'formal-clock-exists');
        check(ids.length === 1, 'one-id');
        const [row] = ledger(root, ids);
        if (command !== 'short') {
            waiting(row, 0);
            return drop(root, row, command === 'first' ? 'B' : 'short', 0);
        }
        waiting(row, 1);
        const dir = privateDir(inbox(root, row, 'short', 1));
        const at = Date.now() + 5 * minute;
        check(row.until > at, 'short-term');
        fs.writeFileSync(root + '/short-' + row.id + '.json', JSON.stringify({ ...stamp(at), expected: cases.short[2] }),
            { flag: 'wx', mode: 0o600, flush: true });
        console.log(JSON.stringify({ scheduled: stamp(at) }));
        await sleep(at - Date.now());
        check(Date.now() >= at && Date.now() < at + 2 * minute, 'missed-slot');
        check(!fs.existsSync(file), 'formal-clock-exists');
        const fresh = ledger(root, ids);
        unchanged(fresh, { rows: [row] });
        check(privateDir(inbox(root, fresh[0], 'short', 1)) === dir, 'inbox-replaced');
        return drop(root, fresh[0], 'short', 1);
    }
    check(['run','plan'].includes(command) && ids.length === 3 && new Set(ids).size === 3, 'usage');
    const call = product(root, env.PRODUCT, env.R3_CLOUD_VERSION);
    ready(call('status'));
    const checks = command === 'run' ? verifiedChecks(root, ids, env) : undefined;
    const plan = { ...prepare(root, ledger(root, ids), env), checks };
    if (command === 'plan') return { preview: plan };
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
        const append = (event, fields = {}) => {
            fs.writeFileSync(fd, JSON.stringify({ event, at: Date.now(), ...fields }) + '\n');
            fs.fsyncSync(fd);
        };
        append('begin', { plan, pid: process.pid });
        console.log(JSON.stringify(plan));
        await run(root, plan, call, append);
    } finally { fs.closeSync(fd); }
}
if (require.main === module) main(process.argv.slice(2), process.env).then(r => {
    if (r) console.log(JSON.stringify(r));
}).catch(e => { console.error(e.reason || 'clock-unconfirmed'); process.exitCode = 1; });
module.exports = { main, restart, schedule, models, drop, ledger, prepare, summary, run };
