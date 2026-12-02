'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { asyncResultsRoot, createCallbackHandler, resultPath } = require('../modules/asyncResultStore');

test('the production result root may resolve into Core state but leaf and outside links are denied', async t => {
    if (process.platform === 'win32') return t.skip('Requires symbolic links without Windows developer mode');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-async-root-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const release = path.join(root, 'release');
    const core = path.join(root, 'state', 'core');
    const results = path.join(root, 'state', 'toolbox', 'VCPAsyncResults');
    const outside = path.join(root, 'other', 'VCPAsyncResults');
    for (const dir of [release, core, results, outside]) await fs.mkdir(dir, { recursive: true });
    const alias = path.join(release, 'VCPAsyncResults');
    await fs.symlink(results, alias);
    assert.equal(asyncResultsRoot(release, core), results);
    assert.equal(asyncResultsRoot(release, ''), alias);
    const target = resultPath(results, 'MimoDubbing', 'task-1');
    await fs.symlink(path.join(outside, 'outside.json'), target);
    const response = {
        code: null,
        status(code) { this.code = code; return this; },
        json() { return this; }
    };
    await createCallbackHandler({
        root: results, pluginManager: { getPlugin: () => ({}) }, broadcast: () => {}
    })({ params: { pluginName: 'MimoDubbing', taskId: 'task-1' }, body: { status: 'Succeed' } }, response);
    assert.equal(response.code, 400);
    assert.deepEqual(await fs.readdir(outside), []);
    await fs.unlink(alias);
    await fs.symlink(outside, alias);
    assert.throws(() => asyncResultsRoot(release, core), { code: 'UNSAFE_PATH' });
});

test('async stdio settlement survives concurrent retries and conflicting callbacks', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-async-settlement-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const notices = [];
    const handler = createCallbackHandler({
        root,
        pluginManager: {
            getPlugin: () => ({
                pluginType: 'asynchronous', communication: { protocol: 'stdio' },
                webSocketPush: { enabled: true }
            })
        },
        broadcast: notice => notices.push(notice)
    });
    async function send(body, receive = handler) {
        const res = {
            code: null,
            status(code) { this.code = code; return this; },
            json(value) { this.body = value; return this; }
        };
        await receive({ params: { pluginName: 'MimoDubbing', taskId: 'task-1' }, body }, res);
        return res.code;
    }
    const settled = { requestId: 'task-1', status: 'Succeed', result: { duration: 7 } };
    const competing = { requestId: 'task-1', status: 'Failed' };
    const replies = await Promise.all([send(settled), send(competing)]);
    const winner = replies[0] === 200 ? settled : competing;
    assert.deepEqual(replies.sort(), [200, 409]);
    assert.equal(await send(winner), 200);
    const restarted = createCallbackHandler({
        root, pluginManager: { getPlugin: () => ({ pluginType: 'asynchronous', communication: { protocol: 'stdio' } }) },
        broadcast: notice => notices.push(notice)
    });
    assert.equal(await send(winner, restarted), 200);
    assert.equal(await send(winner === settled ? competing : settled, restarted), 409);
    assert.deepEqual(notices.map(notice => notice.data), [winner]);
    const destination = resultPath(root, 'MimoDubbing', 'task-1');
    assert.deepEqual(JSON.parse(await fs.readFile(destination, 'utf8')), winner);
    assert.equal((await fs.stat(destination)).nlink, 1);
});
