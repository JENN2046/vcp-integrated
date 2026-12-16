'use strict';
const fs = require('node:fs');
const os = require('node:os');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { main, restart, schedule, run, ledger, models } = require('./clock.cjs');
const hour = 3600000;
const sha = 'a'.repeat(40);
const healthy = { core:'online', enrolled:true, configured:true, available:true };

function fixture(t) {
    const base = fs.mkdtempSync(os.tmpdir() + '/synthetic-clock-');
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const root = base + '/state', product = base + '/current', store = root + '/host/responsibility';
    const env = { R3_ROOT: root, PRODUCT: product, R3_CLOUD_VERSION: sha, R3_MAC_VERSION: 'test-mac' };
    for (const p of [store, root + '/host/core', root + '/logs', product]) fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    fs.writeFileSync(product + '/VERSION', sha + '\n');
    fs.writeFileSync(product + '/product.sh', `#!/bin/sh
[ "$1" = status ] || exit 42
echo '{"root":"${root}","core":"online","authority":"enrolled","pid":42,"version":"${sha}","model":"configured","responsibilities":{"accepted":3}}'
`, { mode: 0o700 });
    const db = new DatabaseSync(store + '/responsibilities.sqlite');
    db.exec(`CREATE TABLE responsibilities(id,owner,body); CREATE TABLE binding(id); INSERT INTO binding VALUES('domain');
        CREATE TABLE commands(id,decision);`);
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    ids.forEach((id, i) => {
        const directory = store + '/inbox/' + id;
        if (i) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const policy = { ...(i ? { directory, method:'text-inbox-v1', count:2 } :
            { method:'public-tree-v1', repository:'https://github.com/lioensky/VCPToolBox.git', branch:'main' }),
            model:'one', review:{ model:'two' }, until:Date.now() + [27,24,1][i] * hour };
        const progress = { state:'waiting', checked: Date.now(), count:0, policy, grant:id };
        const decision = { id, workspace:'cloud4', owner:'nobao', domain:'domain', storageId:'storage',
            controller:'private-marker', background:policy };
        if (!i) {
            progress.renewal = randomUUID();
            db.prepare('INSERT INTO commands VALUES(?,?)').run(progress.renewal, JSON.stringify(decision));
            decision.background = { ...policy, until:Date.now() + 24 * hour };
        }
        const item = { id, owner:'nobao', original:{ topic:'secret-topic' }, version:1, state:'accepted',
            controller:'private-marker', progress };
        db.prepare('INSERT INTO commands VALUES(?,?)').run(id, JSON.stringify(decision));
        db.prepare('INSERT INTO responsibilities VALUES(?,?,?)').run(id, 'nobao', JSON.stringify(item));
    });
    db.close();
    const core = new DatabaseSync(root + '/host/core/core.sqlite');
    core.exec(`CREATE TABLE core_metadata(key,value); INSERT INTO core_metadata VALUES('storage_id','storage');
        CREATE TABLE works(id,status,dispatched,created_at,frozen_config_json,conversation_id,principal);
        CREATE TABLE core_aa_tasks(state);
        CREATE TABLE messages(source_work_id,role,content); CREATE TABLE work_invocations(work_id);
        CREATE TABLE idempotency_receipts(principal,op_id,result_json);
        INSERT INTO works VALUES('private-marker','completed',1,100,'{"phase":"draft"}','secret-topic','r3:${ids[0]}');
        INSERT INTO messages VALUES('private-marker','assistant','secret-content');`);
    core.close();
    return { root, env, ids, store };
}

test('Beijing next-day correction and UTC endpoint for all start hours', () => {
    for (let h=0; h<24; h++) {
        const now = Date.parse('2026-12-31T00:00:00+08:00') + h * hour;
        const plan = schedule(now, now + hour);
        assert.match(plan.events[3].beijing, /^2027-01-01/);
        assert.ok(plan.events[3].at >= now + 20 * hour && plan.events[3].at < now + 25 * hour);
        assert.equal(plan.end.at, now + 26 * hour);
    }
});
test('isolated synthetic SQLite, mocked clock and service only', async t => {
    t.mock.timers.enable({ apis:['Date','setTimeout'], now:Date.parse('2026-12-16T13:00:00+08:00') });
    const { env, root, ids, store } = fixture(t);
    await main(['first',ids[1]],env);
    await assert.rejects(main(['first',ids[1]],env), /unexpected-inbox/);
    await assert.rejects(main(['plan',...ids],env), /expected-waiting-1/);
    const db = new DatabaseSync(store + '/responsibilities.sqlite');
    db.prepare("UPDATE responsibilities SET body=json_set(body,'$.progress.count',1) WHERE id=?").run(ids[1]);
    db.close();
    const initial = ledger(root, ids);
    const { preview } = await main(['plan',...ids],env);
    assert.equal(preview.rows[0].works[0].replies, 1);
    assert.doesNotMatch(JSON.stringify(preview), /private-marker|secret-/);
    await assert.rejects(main(['run',...ids],env), /ENOENT/);
    fs.writeFileSync(root + '/cloud-ready.json', JSON.stringify({ ids, mac:'test-mac', cloud:sha, checks:{} }));
    await assert.rejects(main(['run',...ids],env), /missing-evidence-short/);
    assert.ok(!fs.existsSync(root + '/cloud-26h.ndjson'));
    const events = [], changes = [];
    let online = true;
    const call = action => {
        if (action === 'status') return online ? healthy : { core:'offline' };
        changes.push(action);
        online = action === 'start';
    };
    const task = run(root,preview,call,(event,data) => { if (event !== 'sample') events.push({ event, data }); });
    for (let i=0; i<=26*60; i++) {
        t.mock.timers.tick(60000);
        await new Promise(resolve => setImmediate(resolve));
    }
    await task;
    assert.deepEqual(changes, ['stop','start']);
    assert.deepEqual(events.filter(e => e.event === 'drop').map(e => [e.data.kind,e.data.repeat]),
        [['C',false],['C',true],['B',false],['B',true]]);
    assert.equal(events.at(-1).event, 'window-ended');
    assert.deepEqual(ledger(root, ids), initial);
    assert.equal(fs.readdirSync(store + '/inbox/' + ids[2]).length, 2);
});
test('unverified stop never triggers start', async t => {
    const { root } = fixture(t);
    const actions = [];
    const call = a => { actions.push(a); return healthy; };
    await assert.rejects(restart(root,call,()=>{}), /stop-unconfirmed/);
    assert.deepEqual(actions,['status','stop','status']);
});
test('missing and malformed model evidence distinguished from zero', t => {
    const { root } = fixture(t);
    assert.equal(models(root,0),null);
    fs.writeFileSync(root + '/logs/models.ndjson','{"at":1,"status":"sent"}\n{"at":2,"status":200}\n{');
    assert.deepEqual(models(root,2), {sent:0,responses:1,unconfirmed:0,malformed:1});
});
test('declines a different service root before planning', async t => {
    const { env, ids } = fixture(t);
    const launcher = env.PRODUCT + '/product.sh';
    fs.writeFileSync(launcher, fs.readFileSync(launcher,'utf8').replace(env.R3_ROOT,'/other-test-instance'));
    await assert.rejects(main(['plan',...ids], env), /instance-status/);
});
test('no first delivery to a changed directory or an unbound workspace', async t => {
    const { env, ids, store } = fixture(t);
    const dir = store + '/inbox/' + ids[1];
    fs.renameSync(dir, dir + '-moved');
    fs.symlinkSync(dir + '-moved',dir);
    await assert.rejects(main(['first',ids[1]],env), /private-directory/);
    const db = new DatabaseSync(store + '/responsibilities.sqlite');
    db.prepare("UPDATE commands SET decision=json_set(decision,'$.workspace','other') WHERE id=?").run(ids[2]);
    db.close();
    await assert.rejects(main(['first',ids[2]],env), /wrong-instance/);
    assert.deepEqual(fs.readdirSync(store + '/inbox/' + ids[2]),[]);
});
test('cloud-ready, installation, live release and authority must all match', async t => {
    const { root, env, ids } = fixture(t);
    const script = env.PRODUCT + '/product.sh', original = fs.readFileSync(script, 'utf8');
    const evidence = { ids, mac:env.R3_MAC_VERSION, cloud:sha, checks:{} };
    fs.writeFileSync(root + '/cloud-ready.json', JSON.stringify({ ...evidence, cloud:'b'.repeat(40) }));
    await assert.rejects(main(['run',...ids],env), /wrong-evidence/);
    await assert.rejects(main(['plan',...ids],{ ...env, R3_CLOUD_VERSION:'test' }), /cloud-version/);
    await assert.rejects(main(['plan',...ids],{ ...env, R3_CLOUD_VERSION:'c'.repeat(40) }), /candidate-changed/);
    for (const [from,to,why] of [[sha,'b'.repeat(40),/daemon-version/], ['configured','absent',/service/],
        ['{"accepted":3}','"unavailable"',/service/], ['enrolled','unverified',/service/]]) {
        fs.writeFileSync(script,original.replace(from,to));
        await assert.rejects(main(['plan',...ids],env),why);
    }
    assert.ok(!fs.existsSync(root + '/cloud-26h.ndjson'));
});
test('conflicting manual drops do not enter an existing formal window', async t => {
    const { root, env, ids } = fixture(t);
    fs.writeFileSync(root + '/cloud-26h.ndjson','kept');
    for (const command of ['short-first','short','first'])
        await assert.rejects(main([command,ids[1]],env), /formal-clock-exists/);
    assert.equal(fs.readFileSync(root + '/cloud-26h.ndjson','utf8'),'kept');
});
test('non-test active work defers stop and unknown outcomes block it', async t => {
    const { root } = fixture(t);
    const db = new DatabaseSync(root + '/host/core/core.sqlite');
    t.after(() => db.close());
    const call = action => { assert.equal(action,'status'); return healthy; };
    db.exec("INSERT INTO works(status, principal) VALUES('running','desktop:synthetic')");
    assert.equal(await restart(root,call,()=>{}),false);
    db.exec("UPDATE works SET status='review_required' WHERE principal='desktop:synthetic'");
    await assert.rejects(restart(root,call,()=>{}),/unsettled/);
    db.exec("UPDATE works SET status='completed' WHERE principal='desktop:synthetic'; INSERT INTO core_aa_tasks VALUES('waiting')");
    assert.equal(await restart(root,call,()=>{}),false);
    db.exec("UPDATE core_aa_tasks SET state='unknown'");
    await assert.rejects(restart(root,call,()=>{}),/unsettled/);
});
test('restart with missing responsibility health cannot claim recovery', async t => {
    t.mock.timers.enable({ apis:['setTimeout'] });
    const { root } = fixture(t);
    const states = [healthy, {core:'offline'}, {core:'offline'}, {...healthy,available:false}];
    const actions = [], events = [];
    const task = restart(root,a => { actions.push(a); if (a === 'status') return states.shift(); }, event => events.push(event));
    t.mock.timers.tick(120000);
    await assert.rejects(task,/service/);
    assert.deepEqual(actions,['status','stop','status','status','start','status']);
    assert.ok(!events.includes('reopened'));
});
