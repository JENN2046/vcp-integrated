'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Database = require('better-sqlite3');
const MetaThinkingManager = require('../Plugin/RAGDiaryPlugin/MetaThinkingManager');

test('Vexus star-pool snapshot hydrates vectors and EPA, without a JS SQLite connection', async (t) => {
    const { VexusIndex, NativeKnowledgeRuntime } = process.env.VCP_TEST_NATIVE_BINDING
        ? require(path.resolve(process.env.VCP_TEST_NATIVE_BINDING))
        : require('../rust-vexus-lite');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-meta-native-'));
    const dbPath = path.join(dir, 'knowledge_base.sqlite');
    const vector = Buffer.from(new Float32Array([1, 0, 0, 0]).buffer);
    const mean = Buffer.from(new Float32Array([0, 1, 0, 0]).buffer).toString('base64');
    const payload = JSON.stringify({ artifactSig: 'fixture', mean });
    let runtime;
    t.after(() => {
        runtime?.shutdown();
        fs.rmSync(dir, { recursive: true, force: true });
    });

    // Bootstrap schema first, then seed only while Vexus is closed.
    const bootstrap = new NativeKnowledgeRuntime(new VexusIndex(4, 32));
    try {
        bootstrap.openAndInitStore(dbPath);
    } finally {
        bootstrap.shutdown();
    }
    const seed = new Database(dbPath);
    try {
        seed.exec(`
            INSERT INTO files(id,path,diary_name,checksum,mtime,size,updated_at) VALUES
                (1,'星甲.md','星池','x',0,0,1), (2,'别池.md','其他','y',0,0,1);
        `);
        const insert = seed.prepare('INSERT INTO chunks(id,file_id,chunk_index,content,vector) VALUES (?,?,0,?,?)');
        insert.run(8, 1, '星甲', vector);
        insert.run(9, 2, '别池', vector);
        seed.prepare("INSERT INTO kv_store(key,value) VALUES ('epa_basis_cache',?)").run(payload);
    } finally {
        seed.close();
    }

    runtime = new NativeKnowledgeRuntime(new VexusIndex(4, 32));
    runtime.openAndInitStore(dbPath);
    const vdb = { dbPath, readMetaStarPool: (names, fp) => runtime.readMetaStarPool(dbPath, names, fp) };
    const snapshot = await vdb.readMetaStarPool(['星池']);
    assert.equal(snapshot.epaDigest, createHash('sha256').update(payload).digest('hex').slice(0, 16));
    assert.equal(snapshot.epaMean, mean);
    assert.deepEqual(snapshot.rows.map(row => [row.chunkId, row.fileId, row.sourceFile, row.vector]), [[8, 1, '星甲.md', vector]]);
    const unchanged = await vdb.readMetaStarPool(['星池'], snapshot.fingerprint);
    assert.equal(unchanged.fingerprint, snapshot.fingerprint);
    assert.equal(unchanged.rows ?? null, null);
    assert.deepEqual((await vdb.readMetaStarPool(['不存在'])).rows, []);

    const manager = new MetaThinkingManager({});
    const first = await manager._v3LoadStarPoolCache(vdb, ['星池'], null, { ttlMs: 0 });
    assert.deepEqual(Array.from(first.epaMean), [0, 1, 0, 0]);
    assert.strictEqual(await manager._v3LoadStarPoolCache(vdb, ['星池'], null, { ttlMs: 0 }), first);
    assert.equal(await manager._v3LoadStarPoolCache({ dbPath }, ['其他'], null, { ttlMs: 0 }), null);
});

test('concurrent refreshes of the same scope do not duplicate the initial read', async () => {
    const manager = new MetaThinkingManager({});
    const dbPath = path.join(os.tmpdir(), 'vcp-mock-meta.sqlite');
    let reads = 0;
    const vdb = {
        dbPath,
        async readMetaStarPool() {
            reads++;
            await new Promise(resolve => setImmediate(resolve));
            return {
                fingerprint: '1',
                rows: [{
                    chunkId: 1, fileId: 1, vectorVersion: 1,
                    text: '星甲', sourceFile: '星甲.md', diaryName: '星池',
                    vector: Buffer.from(new Float32Array([1, 0, 0, 0]).buffer)
                }]
            };
        }
    };
    const [first, second] = await Promise.all([
        manager._v3LoadStarPoolCache(vdb, ['星池'], null),
        manager._v3LoadStarPoolCache(vdb, ['星池'], null)
    ]);
    assert.ok(first);
    assert.strictEqual(first, second);
    assert.equal(reads, 1);
    assert.equal(manager._v3StarPoolReads.size, 0);
});
test('Core public recall excludes stale, symbolic and hard-linked sources in the native index', async t => {
    const { VexusIndex, NativeKnowledgeRuntime } = require('../rust-vexus-lite');
    const { createGrantReader, createWorkAuthority } = require('../core/nativeCapabilityGrants');
    const execution = require('../modules/requestExecutionContext');
    const manager = require('../KnowledgeBaseManager');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'core-public-index-'));
    const dbPath = path.join(directory, 'knowledge.sqlite');
    const diary = '公共的资料';
    const checksum = createHash('md5').update('verified public content').digest('hex');
    let runtime;
    t.after(() => {
        runtime?.shutdown();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    fs.mkdirSync(path.join(directory, diary));
    const publicPath = name => path.join(directory, diary, name);
    fs.writeFileSync(publicPath('good.txt'), 'verified public content');
    fs.writeFileSync(publicPath('stale.txt'), 'safe replacement');
    const privateFile = path.join(directory, 'private.txt');
    fs.writeFileSync(privateFile, 'verified public content');
    fs.symlinkSync(privateFile, publicPath('symbolic.txt'));
    fs.linkSync(privateFile, publicPath('hard.txt'));
    fs.writeFileSync(path.join(directory, 'native-capability-grants.json'),
        JSON.stringify({ version: 3, workspace: 'personal', personalMemory: {}, agents: {} }), { mode: 0o600 });
    const bootstrap = new NativeKnowledgeRuntime(new VexusIndex(4, 32));
    bootstrap.openAndInitStore(dbPath);
    bootstrap.shutdown();
    const seed = new Database(dbPath);
    try {
        const insert = seed.prepare('INSERT INTO files(id,path,diary_name,checksum,mtime,size,updated_at) VALUES(?,?,?,?,0,0,0)');
        ['good.txt','stale.txt','symbolic.txt','hard.txt'].forEach((file, index) =>
            insert.run(index + 1, diary + '/' + file, diary, checksum));
    } finally { seed.close(); }
    runtime = new NativeKnowledgeRuntime(new VexusIndex(4, 32));
    runtime.openAndInitStore(dbPath);
    const kbm = Object.create(manager);
    Object.assign(kbm, { dbPath, config: { rootPath: directory }, nativeKnowledgeRuntime: runtime });
    assert.deepEqual(await kbm.getFileIdsByDiaries([diary]), [1, 2, 3, 4]);
    const reader = createGrantReader(directory, () => true);
    const authority = createWorkAuthority(reader, 'personal', 'Reader', () => {}, { kind: 'owner' });
    const result = await execution.runCoreTurn({ coreNativeAuthority: authority }, () => kbm.getFileIdsByDiaries([diary]));
    assert.deepEqual(result, [1]);
});
