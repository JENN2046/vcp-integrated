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

test('an empty receipt followed by a throttled retry must keep the original redo ID', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vcp-redo-ambiguous-retry-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const target = { id: 'last-reply', revision: 1 };
    const posts = [];
    let accepted = false;
    const runtime = {
        root: dir, dir, execution: { run: (_key, run) => run() },
        async define() {},
        async send(route, options) {
            if (route.startsWith('receipt?')) {
                assert.equal(new URLSearchParams(route.split('?')[1]).get('requestId'), posts[0]);
                return { executions: accepted ? [{ id: 'work-1', status: 'failed' }] : [] };
            }
            assert.equal(route, 'messages/last-reply/redo');
            posts.push(options.body.requestId);
            if (posts.length === 1) throw Object.assign(Error('response lost'), { code: 'NETWORK_UNAVAILABLE' });
            if (posts.length === 2) throw Object.assign(Error('retry throttled'), { code: 'SUBMISSION_RATE_LIMIT', status: 429 });
            assert.fail('A new POST can create a second Work after delayed acceptance');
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
    await assert.rejects(start().regenerate({}, target), { code: 'SUBMISSION_RATE_LIMIT' });
    assert.equal(posts[1], posts[0]);
    accepted = true;
    const result = await start().regenerate({}, target);
    assert.equal(result.workId, 'work-1');
    assert.equal(posts.length, 2);
});

test('recovering an earlier redo receipt cannot report a different target as submitted', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vcp-redo-different-target-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const posts = [];
    const runtime = {
        root: dir, dir, execution: { run: (_key, run) => run() },
        async define() {},
        async send(route) {
            if (route.startsWith('receipt?')) return { executions: [{ id: 'work-1' }] };
            posts.push(route);
            if (posts.length === 1) throw Object.assign(Error('response lost'), { code: 'NETWORK_UNAVAILABLE' });
            return { id: 'work-2' };
        }
    };
    const client = new CoreSingleClient(runtime);
    client.mapping = () => ({ sharedId: 'topic' });
    client.route = (_mapping, route) => route;
    client.observe = () => {};
    await assert.rejects(client.regenerate({}, { id: 'first', revision: 1 }), { code: 'NETWORK_UNAVAILABLE' });
    const second = { id: 'second', revision: 1 };
    await assert.rejects(client.regenerate({}, second), { code: 'CORE_PREVIOUS_REGENERATION_RECOVERED' });
    assert.deepEqual(posts, ['messages/first/redo']);
    assert.equal((await client.regenerate({}, second)).workId, 'work-2');
    assert.deepEqual(posts, ['messages/first/redo', 'messages/second/redo']);
});

test('a redo with a changed confirmed suffix is never confused with a pending or recovered receipt', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vcp-redo-different-tail-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const posts = [];
    let accepted = false;
    const runtime = {
        root: dir, dir, execution: { run: (_key, run) => run() },
        async define() {},
        async send(route, options) {
            if (route.startsWith('receipt?')) return { executions: accepted ? [{ id: 'work-1' }] : [] };
            posts.push(options.body);
            throw Object.assign(Error('response lost'), { code: 'NETWORK_UNAVAILABLE' });
        }
    };
    const client = new CoreSingleClient(runtime);
    client.mapping = () => ({ sharedId: 'topic' });
    client.route = (_mapping, route) => route;
    client.observe = () => {};
    const target = { id: 'earlier-reply', revision: 1 };
    const confirmed = [{ id: 'later-reply', revision: 1 }];
    const changed = [{ id: 'later-reply', revision: 2 }];
    await assert.rejects(client.regenerate({}, target, confirmed), { code: 'NETWORK_UNAVAILABLE' });
    await assert.rejects(client.regenerate({}, target, changed), { code: 'CORE_PREVIOUS_SUBMISSION_UNCONFIRMED' });
    accepted = true;
    await assert.rejects(client.regenerate({}, target, changed), { code: 'CORE_PREVIOUS_REGENERATION_RECOVERED' });
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].expectedTail, confirmed);
});
