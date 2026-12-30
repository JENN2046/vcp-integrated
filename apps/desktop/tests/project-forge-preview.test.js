'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const { renderFileResult } = require('../VCPDistributedServer/Plugin/ProjectForge/nativeFiles');
const binary = process.env.PF_SERVICE_BINARY || path.resolve(__dirname, '../rust_projectforge_indexer/target/debug/projectforge_indexer');

async function fixture(t) {
    const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pf-preview-'));
    const dbPath = path.join(root, 'pf.db');
    const workspace = { id: 'test', alias: 'test', path: root, enabled: true };
    await forge._test.resetForTests();
    t.after(async () => {
        await forge._test.resetForTests();
        fs.rmSync(root, { recursive: true, force: true });
    });
    forge.initialize({ dbPath, serviceBinaryPath: binary,
        workspaceService: { list: () => [workspace], getActiveWorkspaceId: () => workspace.id } });
    const created = await forge.processToolCall({ command: 'CreateProject', name: 'preview', workspace: 'test' });
    const projectId = created.details.project.id;
    const call = (command, args) => forge.processToolCall({ projectId, command, reason: 'test', maid: 'Fixture', ...args });
    function snapshot() {
        const db = new Database(dbPath, { readonly: true });
        try {
            return {
                history: ['nodes', 'batches', 'file_state', 'service_operations'].map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()),
                files: fs.readdirSync(root).filter(p => !p.startsWith('pf.db')).sort().map(p => [p, fs.readFileSync(path.join(root,p),'utf8')])
            };
        } finally { db.close(); }
    }
    async function preview(id) {
        const before = snapshot();
        const result = await call('Rollback', { batch: 'b' + id, dryRun: true });
        assert.deepEqual(snapshot(), before);
        console.log(JSON.stringify(result));
        return result;
    }
    return { call, preview, root };
}

for (const count of [1, 2]) test('025 native rollback preview ' + count, {skip: !fs.existsSync(binary)}, async t => {
    const { call, preview } = await fixture(t);
    const first = await call('CreateFile', { path: 'a.txt', content: 'one\n' });
    const step = count === 1 ? first : await call('MoveFile', { from: 'a.txt', to: 'b.txt' });
    const result = await preview(step.details.batchId);
    assert.equal(result.details.status, 'dryRun');
    assert.equal(result.details.files.length, count);
    assert.deepEqual(result.details.files.map(f => f.filePath).sort(), ['a.txt','b.txt'].slice(0,count));
    for (const file of result.details.files) {
        assert.ok(result.content[0].text.includes(file.filePath));
        assert.ok(result.content[0].text.includes((file.beforeHash || file.afterHash).slice(0,12)));
    }
    assert.match(result.content[0].text, /未写入/);
    assert.match(result.content[0].text, /无冲突/);
});

test('025 legacy files and missing metadata', () => {
    const files = [{ filePath: 'old.txt' }];
    const view = renderFileResult('Rollback', { status: 'dryRun', files });
    assert.deepEqual(view.details.files, files);
    assert.match(view.text, /当前.*未知.*目标.*未知/);
    assert.match(view.text, /冲突.*未知/);
    assert.doesNotMatch(view.text, /新增问题：0/);
});
