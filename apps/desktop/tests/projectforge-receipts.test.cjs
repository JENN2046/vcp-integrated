'use strict';
// Offline only. Build rust_projectforge_indexer first. No installed owner or user project.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');

async function fixture(t) {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-receipts-')));
    const root = path.join(base, 'project');
    fs.mkdirSync(root);
    t.after(async () => {
        await forge.cleanup();
        fs.rmSync(base, { recursive: true, force: true });
    });
    forge.initialize({
        serviceBinaryPath: path.resolve(__dirname, '../rust_projectforge_indexer/target/debug',
            process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer'),
        dbPath: path.join(base, 'store.db'),
        config: { ALLOWED_DIRECTORIES: root, AST_INDEX_ENABLED: false },
    });
    const { details: { project: { id: projectId } } } = await forge.processToolCall({
        command: 'CreateProject', name: 'fixture', dir: root,
    });
    const call = (command, args = {}) => forge.processToolCall({ command, projectId, reason: 'fixture', maid: 'QA', ...args });
    const history = async () => (await call('SearchHistory')).details.nodes;
    return { call, history, file: name => path.join(root, name) };
}

test('syntax rejection explicitly reports no write or history', async t => {
    const { call, file, history } = await fixture(t);
    const r = await call('CreateFile', { path: 'bad.js', content: 'const = ;', revertOnSyntaxError: true });
    assert.equal(r.details.status, 'syntaxRejected');
    assert.equal(r.details.review.introduced[0].fatal, true);
    assert.equal(fs.existsSync(file('bad.js')), false);
    assert.equal((await history()).length, 0);
    assert.match(r.content[0].text, /语法校验拒绝，未写入/);
});

test('nonfatal lint error retains severity and committed node', async t => {
    const { call, file, history } = await fixture(t);
    const content = 'const unused = 2;';
    const r = await call('CreateFile', { path: 'lint.js', content, revertOnSyntaxError: true });
    assert.equal(r.details.status, 'ok');
    assert.equal(r.details.review.introduced[0].fatal, false);
    assert.equal(fs.readFileSync(file('lint.js'), 'utf8'), content);
    assert.equal((await history()).length, 1);
    assert.match(r.content[0].text, /已提交[\s\S]*静态诊断（error）.*no-unused-vars/);
});

test('mixed support does not hide a syntax rejection in the checked source', async t => {
    const { call, file, history } = await fixture(t);
    const source = 'if (true) {\n}\n';
    fs.writeFileSync(file('src.js'), source);
    const r = await call('MoveCode', { from: 'src.js:2-2', to: 'out.txt', revertOnSyntaxError: true });
    assert.equal(r.details.status, 'syntaxRejected');
    assert.equal(r.details.review.supported, false);
    assert.equal(fs.readFileSync(file('src.js'), 'utf8'), source);
    assert.equal(fs.existsSync(file('out.txt')), false);
    assert.equal((await history()).length, 0);
    assert.match(r.content[0].text, /部分文件未执行语法校验[\s\S]*syntax/);
});

for (const indent of [2, 'keep']) {
    test('MoveCode receipt and both history summaries, indent=' + indent, async t => {
        const { call, file, history } = await fixture(t);
        fs.writeFileSync(file('a.js'), '    console.log(1);\nconsole.log(2);\n');
        const r = await call('MoveCode', { from: 'a.js:1-1', to: 'b.js', indent });
        assert.equal(r.details.status, 'ok');
        assert.equal(fs.readFileSync(file('a.js'), 'utf8'), 'console.log(2);\n');
        assert.equal(fs.readFileSync(file('b.js'), 'utf8'), ' '.repeat(indent === 2 ? 2 : 4) + 'console.log(1);\n');
        const nodes = await history();
        assert.equal(nodes.length, 2);
        const dest = '移入 ← a.js L1-1' + (indent === 2 ? ' · 缩进已调整' : '');
        assert.equal(nodes.find(n => n.file_path === 'b.js').summary, dest);
        assert.equal(nodes.find(n => n.file_path === 'a.js').summary, '剪切 L1-1 → b.js');
        assert.ok(r.content[0].text.includes('剪切 L1-1 → b.js'));
        assert.equal(r.content[0].text.includes('缩进已调整'), indent === 2);
    });
}
