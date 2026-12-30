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
    const native = require('../VCPDistributedServer/Plugin/ProjectForge/nativeFiles');
    const render = t.mock.method(native, 'renderFileResult');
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
        const [command,raw]=render.mock.calls.at(-1).arguments;
        assert.equal(command,'Rollback');
        console.log('PF_SAMPLE',JSON.stringify({raw,display:result.content[0].text}));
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

test('026 native conflict with later edits and after undo', {skip: !fs.existsSync(binary)}, async t => {
    const { call, preview, root } = await fixture(t);
    const file = 'pair.txt';
    await call('CreateFile', { path: file, content: 'left=10\nright=10\n' });
    const edit = (a,b) => call('EditCode', { path: file, target: 'right=' + a, content: 'right=' + b });
    const first = await edit(10,11);
    const next = await edit(11,12);
    const results = [];
    for (const value of [12,11]) {
        if (value === 11) assert.equal((await call('Rollback', { batch: 'b' + next.details.batchId })).details.status, 'ok');
        assert.equal(fs.readFileSync(path.join(root,file),'utf8'), 'left=10\nright=' + value + '\n');
        results.push(await preview(first.details.batchId));
    }
    for (const result of results) {
        const text = result.content[0].text;
        assert.equal(result.details.status, 'conflict');
        assert.match(text, /pair\.txt/);
        assert.match(text, /later node/);
        assert.match(text, /未写入/);
        assert.match(text, /预期版本.*未知/);
        assert.match(text, /关联.*未知/);
        assert.doesNotMatch(text, /object Object|force=true/);
    }
});

test('026 legacy strings and nested conflict objects', () => {
    const {text} = renderFileResult('Rollback', {status:'conflict', conflicts:['legacy'],
        items:[{rel:'x', conflicts:[{reasons:['changed']}, {message:'later'}]}]});
    assert.match(text, /legacy/);
    assert.match(text, /changed/);
    assert.match(text, /later/);
    assert.doesNotMatch(text, /object Object/);
});

test('025 nested conflicts override an empty or absent top-level summary', () => {
    for (const conflicts of [[],undefined]) {
        const {text}=renderFileResult('Rollback',{status:'dryRun',conflicts,
            items:[{filePath:'a.txt',conflicts:[{message:'changed'}]}]});
        assert.match(text,/有冲突/);
        assert.doesNotMatch(text,/无冲突|冲突状态未知/);
    }
});
