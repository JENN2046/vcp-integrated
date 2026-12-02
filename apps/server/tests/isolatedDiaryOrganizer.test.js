'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const manager = require('../Plugin/DailyNoteManager/daily-note-manager');
const execution = require('../modules/requestExecutionContext');

test('isolated organizer preflights every source and never writes to the shared archive', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-diaries-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const folder = 'QA-Diary-Approval-20261203';
    const target = path.join(root, folder);
    const other = path.join(root, 'Existing');
    await fs.mkdir(target);
    await fs.mkdir(other);
    await fs.writeFile(path.join(target, 'source.txt'), 'updated fixture');
    await fs.writeFile(path.join(other, 'outside.txt'), 'existing diary');
    const oldRoot = process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH = root;
    t.after(() => {
        if (oldRoot === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = oldRoot;
    });
    manager.initialize({ IsolatedOrganizeFolder: folder });
    const args = {
        command: 'organize', folder, maid: 'Acceptance', Date: '2026-12-03',
        Content: 'organized fixture', Tag: 'acceptance', fileName: 'E53-organized'
    };
    await assert.rejects(execution.runCoreTurn({}, () => manager.processToolCall({
        ...args, urls: folder + '/source.txt'
    })), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    const outside = await manager.processToolCall({ ...args, urls: folder + '/source.txt\nExisting/outside.txt' });
    assert.equal(outside.status, 'error');
    assert.deepEqual(await fs.readdir(target), ['source.txt']);
    if (process.platform !== 'win32') {
        await fs.symlink(other, path.join(target, '已整理'));
        const redirected = await manager.processToolCall({ ...args, urls: folder + '/source.txt' });
        assert.equal(redirected.status, 'error');
        await fs.unlink(path.join(target, '已整理'));
    }
    const result = await manager.processToolCall({ ...args, urls: folder + '/source.txt' });
    assert.equal(result.status, 'success', result.error);
    assert.equal(await fs.readFile(path.join(target, '已整理', 'source.txt'), 'utf8'), 'updated fixture');
    assert.equal(await fs.readFile(path.join(other, 'outside.txt'), 'utf8'), 'existing diary');
    await assert.rejects(fs.stat(path.join(root, '已整理')), { code: 'ENOENT' });
    assert.deepEqual(result.mutationPaths.deletes, [path.join(target, 'source.txt')]);
    assert.equal(path.dirname(result.mutationPaths.upserts[0]), target);
});
