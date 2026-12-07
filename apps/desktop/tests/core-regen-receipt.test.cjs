'use strict';
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { CoreSingleClient } = require('../modules/services/nativeSync/coreSingleClient');

test('redo admission survives a lost reply and a restarted client', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vcp-redo-receipt-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = { id: 'last-reply', revision: 1 };
    const posts = [];
    let committed;
    const runtime = {
        root: dir, dir, execution: { run: (_key, run) => run() },
        async define() {},
        async send(route, options) {
            if (route.startsWith('receipt?')) {
                assert.equal(new URLSearchParams(route.split('?')[1]).get('requestId'), posts[0]);
                return { executions: committed ? [{ id: 'work-1' }] : [] };
            }
            assert.equal(route, 'messages/last-reply/redo');
            posts.push(options.body.requestId);
            if (!committed) {
                committed = true;
                throw Object.assign(Error('response lost'), { code: 'NETWORK_UNAVAILABLE' });
            }
            assert.fail('The existing receipt should prevent a second submission');
        }
    };
    function start() {
        const client = new CoreSingleClient(runtime);
        client.mapping = () => ({ sharedId: 'topic' });
        client.route = (_mapping, route) => route;
        client.observe = () => {};
        return client;
    }
    await assert.rejects(start().regenerate({}, target), { code: 'NETWORK_UNAVAILABLE' });
    const result = await start().regenerate({}, target);
    assert.equal(result.workId, 'work-1');
    assert.equal(posts.length, 1);
});
