'use strict';
// Run after cargo build --locked --manifest-path rust_projectforge_indexer/Cargo.toml.
// Never use an installed owner, default DB, daily project or model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const binary = process.env.PF_SERVICE_BINARY || path.resolve(__dirname, '../rust_projectforge_indexer/target/debug',
    process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer');
const hash = source => createHash('sha256').update(source).digest('hex');
const before = 'module.exports = 17;\r\n';
const after = 'module.exports = 29;\r\n';
const newFile = 'module.exports = require("./a.cjs");\n';
const permit = { beforeGroupDispatch: async () => true };

async function fixture(t) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-group-')));
    const root = path.join(base, 'project');
    const options = {
        serviceBinaryPath: binary, dbPath: path.join(base, 'store.db'),
        config: { ALLOWED_DIRECTORIES: root, AST_INDEX_ENABLED: false },
    };
    fs.mkdirSync(root);
    forge.initialize(options);
    t.after(async () => {
        await forge.cleanup();
        fs.rmSync(base, { recursive: true, force: true });
    });
    assert.equal(await forge.supportsApplyGroup(), true);
    const { details } = await forge.processToolCall({ command: 'CreateProject', name: 'fixture', dir: root });
    const projectId = details.project.id;
    const file = path.join(root, 'a.cjs');
    const created = path.join(root, 'b.cjs');
    fs.writeFileSync(file, before);
    const args = {
        command: 'ApplyGroup', projectId, operationId: hash('signed-group'), reason: 'test', maid: 'Nobao',
        changes: [
            { path: 'a.cjs', operation: 'repair', expectedHash: hash(before), target: '17', content: '29', candidateHash: hash(after) },
            { path: 'b.cjs', operation: 'create', expectedHash: null, content: newFile, candidateHash: hash(newFile) },
        ],
    };
    return { options, args, root, file, created };
}

test('mixed native group is one history batch, preserves CRLF and can be reconciled after restart', async t => {
    const { options, args, root, file, created } = await fixture(t);
    let checked = 0;
    const { details } = await forge.processToolCall(args, {
        async beforeGroupDispatch(params, dir) {
            checked++;
            assert.equal(dir, root);
            assert.deepEqual(params.changes, args.changes);
            assert.ok(Object.isFrozen(params.changes[0]));
            return true;
        },
    });
    assert.equal(checked, 1);
    assert.equal(details.status, 'ok');
    assert.equal(details.operationId, args.operationId);
    assert.ok(details.batchId);
    assert.equal(details.nodeIds.length, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    assert.equal(fs.readFileSync(created, 'utf8'), newFile);
    await forge.cleanup();
    forge.initialize(options);
    const status = await forge.operationStatus(args.operationId);
    assert.equal(status.state, 'committed');
    assert.equal(status.result.batchId, details.batchId);
    assert.equal(status.operationId, args.operationId);
    assert.equal(status.projectId, args.projectId);
    assert.deepEqual(status.files, status.result.files);
    assert.deepEqual(status.result.files.map(f => [f.filePath, f.beforeHash, f.afterHash]),
        args.changes.map(c => [c.path, c.expectedHash, c.candidateHash]));
    // Replay here tests owner idempotency after a known commit. Unknown writes are never retried.
    fs.writeFileSync(file, 'external');
    const replay = await forge.processToolCall(args, permit);
    assert.equal(replay.details.batchId, details.batchId);
    assert.equal(fs.readFileSync(file, 'utf8'), 'external');
    await assert.rejects(forge.processToolCall({ ...args, reason: 'other' }, permit), /different request/);
    await assert.rejects(forge.resumeApplyGroup(args, permit), /prepared group/);
});

test('untrusted, revoked, unsupported or invalid groups never write even the first file', async t => {
    const { args, file, root, created } = await fixture(t);
    await assert.rejects(forge.processToolCall({ ...args, beforeGroupDispatch: true }), /authorization/);
    await assert.rejects(forge.processToolCall(args, { beforeGroupDispatch: () => false }), /authorization/);
    await assert.rejects(forge.resumeApplyGroup(args, permit), /no durable group/);
    const client = forge._test.getRuntime().client;
    const current = client.capabilities;
    client.capabilities = current.filter(cap => cap !== 'nativeApplyGroupV1');
    assert.equal(await forge.supportsApplyGroup(), false);
    await assert.rejects(forge.processToolCall(args, permit), /native support/);
    client.capabilities = current;
    const [repair, create] = args.changes;
    for (const changes of [
        [repair], [repair, repair], [repair, { ...create, path: 'src/config.js' }],
        [repair, { ...create, path: 'foo.test.js' }], [repair, { ...create, path: 'missing/sub.js' }],
        [repair, { ...create, path: '../other.js' }], [repair, { ...create, candidateHash: hash('wrong') }],
        [repair, { ...create, expectedHash: hash(before) }], [{ ...repair, expectedHash: hash('stale') }, create],
        [{ ...repair, target: 'not found' }, create], [repair, { ...create, operation: 'delete' }],
    ]) await assert.rejects(forge.processToolCall({ ...args, changes }, permit));
    assert.equal((await forge.operationStatus(args.operationId)).state, 'unknown');
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(root), ['a.cjs']);
    await assert.rejects(forge.processToolCall(args, {
        beforeGroupDispatch() { fs.writeFileSync(created, 'another writer'); return true; },
    }), /precondition/);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(fs.readFileSync(created, 'utf8'), 'another writer');
});

test('one invalid candidate rejects the whole group and leaves a terminal receipt', async t => {
    const { args, file, created } = await fixture(t);
    const invalid = 'const = ;';
    Object.assign(args.changes[1], { content: invalid, candidateHash: hash(invalid) });
    const { details } = await forge.processToolCall(args, permit);
    assert.equal(details.status, 'syntaxRejected');
    const status = await forge.operationStatus(args.operationId);
    assert.equal(status.state, 'syntaxRejected');
    assert.equal(status.operationId, args.operationId);
    assert.equal(status.projectId, args.projectId);
    assert.deepEqual(status.files.map(f => [f.filePath, f.beforeHash, f.afterHash]),
        args.changes.map(c => [c.path, c.expectedHash, c.candidateHash]));
    assert.equal(status.result.review.syntaxRejected, true);
    assert.equal(status.result.filePath, 'b.cjs');
    assert.equal(status.result.batchId, undefined);
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(fs.existsSync(created), false);
});

test('service restarts after partial group without authority; resume requires exact request and fresh fence', async t => {
    const { DatabaseSync } = require('node:sqlite');
    const { options, args, file, created } = await fixture(t);
    // Inject a journal failure only into this disposable database, with its
    // owner stopped. The first file reaches disk before mark_applied fails.
    function inject(sql) {
        const db = new DatabaseSync(options.dbPath);
        try { db.exec(sql); } finally { db.close(); }
    }
    await forge.cleanup();
    inject(`CREATE TRIGGER simulate_failed_journal BEFORE UPDATE ON file_commit_changes
            BEGIN SELECT RAISE(ABORT, 'synthetic journal interruption'); END;`);
    forge.initialize(options);
    await assert.rejects(forge.processToolCall(args, permit), /synthetic journal interruption/);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    assert.equal(fs.existsSync(created), false);
    await forge.cleanup();
    inject('DROP TRIGGER simulate_failed_journal');
    forge.initialize(options);
    const pending = await forge.operationStatus(args.operationId);
    assert.equal(pending.state, 'prepared');
    assert.equal(pending.projectId, args.projectId);
    assert.equal(pending.files.length, 2);
    assert.equal(pending.files[0].state, 'prepared', 'journal state is not current disk truth');
    await assert.rejects(forge.processToolCall(args, permit), /reconcile and reauthorize/);
    await assert.rejects(forge.resumeApplyGroup(args, { beforeGroupDispatch: () => false }), /authorization/);
    await assert.rejects(forge.resumeApplyGroup({ ...args, reason: 'new' }, permit), /original prepared group/);
    assert.equal(fs.existsSync(created), false);
    const { details } = await forge.resumeApplyGroup(args, permit);
    assert.equal(details.status, 'ok');
    assert.equal(details.files.length, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    assert.equal(fs.readFileSync(created, 'utf8'), newFile);
    assert.equal((await forge.operationStatus(args.operationId)).result.batchId, details.batchId);
});

test('discard the actual commit response and reconcile by operation ID after owner restart', async t => {
    const { options, args, file, created } = await fixture(t);
    await assert.rejects(forge.processToolCall(args, {
        beforeGroupDispatch() {
            // The next frame is the group reply. Stop only this fixture's
            // private service after that frame is ready, before JS consumes it.
            const child = forge._test.getRuntime().client.child;
            child.stdout.removeAllListeners('data');
            child.stdout.once('readable', () => child.kill('SIGKILL'));
            return true;
        },
    }), error => error.code === 'OUTCOME_UNKNOWN' && error.operationId === args.operationId);
    await forge.cleanup();
    forge.initialize(options);
    const status = await forge.operationStatus(args.operationId);
    assert.equal(status.state, 'committed');
    assert.equal(status.result.nodeIds.length, 2);
    assert.equal(fs.readFileSync(file, 'utf8'), after);
    assert.equal(fs.readFileSync(created, 'utf8'), newFile);
});

test('final dispatch fence applies to edit, create and group after native admission', async t => {
    const {args, root, file, created} = await fixture(t);
    const common = {maid:'Nobao',reason:'test',projectId:args.projectId};
    const calls = [
        {...common,command:'EditCode',path:'a.cjs',target:'17',content:'29',expectedHash:hash(before)},
        {...common,command:'CreateFile',path:'b.cjs',content:newFile},
        args,
    ];
    const attempts = [];
    for (const call of calls) {
        await assert.rejects(forge.processToolCall(call,{
            ...permit,
            beforeFileDispatch(params,dir) {
                assert.equal(dir,root);
                assert.equal(params.projectId,args.projectId);
                attempts.push(params.filePath || params.kind);
                return false;
            }
        }), {code:'NOT_SENT'});
        assert.equal(fs.readFileSync(file,'utf8'),before);
        assert.equal(fs.existsSync(created),false);
    }
    assert.deepEqual(attempts,['a.cjs','b.cjs','applyGroup']);
});
