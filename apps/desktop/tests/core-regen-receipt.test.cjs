'use strict';
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { CoreSingleClient } = require('../modules/services/nativeSync/coreSingleClient');
const { durableJson } = require('../modules/services/nativeSync/durableJson');

function createClient(runtime) {
    return new CoreSingleClient({
        ...runtime,
        captureRedoAuthority: () => ({
            identity: { origin: 'https://core.example.test', workspace: 'personal',
                storageId: 'storage-fixture', deviceId: 'device-fixture' },
            assertCurrent() {},
            send: runtime.send,
            writeDraft: durableJson
        })
    });
}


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
        const client = createClient(runtime);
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
        const client = createClient(runtime);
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
    const client = createClient(runtime);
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
            if (route.endsWith('/redo/settle')) {
                const { requestId } = options.body;
                assert.equal(requestId, posts[0].requestId);
                if (!accepted) throw Object.assign(Error('settlement unavailable'), { code: 'NETWORK_UNAVAILABLE' });
                return { state: 'accepted', requestId, receipt: { id: 'work-1', requestId } };
            }
            posts.push(options.body);
            throw Object.assign(Error('response lost'), { code: 'NETWORK_UNAVAILABLE' });
        }
    };
    const client = createClient(runtime);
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

test('settlement releases a changed P0 target only after an authoritative closure', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vcp-redo-settled-target-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const calls = [];
    let original;
    const runtime = {
        root: dir, dir, execution: { run: (_key, run) => run() },
        async define() {},
        async send(route, { body } = {}) {
            calls.push(route);
            if (route.startsWith('receipt?')) return { executions: [] };
            if (route.endsWith('/redo/settle')) {
                assert.equal(route, 'messages/first/redo/settle');
                assert.deepEqual(body, original);
                return { state: 'settled', requestId: body.requestId };
            }
            if (route === 'messages/first/redo') {
                original = body;
                throw Object.assign(Error('proxy throttled'), { status: 429, code: 'SUBMISSION_RATE_LIMIT' });
            }
            assert.equal(route, 'messages/second/redo');
            assert.notEqual(body.requestId, original.requestId);
            return { id: 'work-2' };
        }
    };
    const client = createClient(runtime);
    client.mapping = () => ({ sharedId: 'topic' });
    client.route = (_mapping, route) => route;
    client.observe = () => {};
    const next = { id: 'second', revision: 2 };
    await assert.rejects(client.regenerate({}, { id: 'first', revision: 1 }), { code: 'SUBMISSION_RATE_LIMIT' });
    assert.equal((await client.regenerate({}, next)).workId, 'work-2');
    assert.deepEqual(calls, ['messages/first/redo', 'receipt?requestId=' + original.requestId,
        'messages/first/redo/settle', 'messages/second/redo']);
});

test('once settlement is pending, a restart cannot send the old redo even when selection changes back', async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vcp-redo-settled-restart-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const calls = [];
    let original;
    let attempts = 0;
    const runtime = {
        root: dir, dir, execution: { run: (_key, run) => run() },
        async define() {},
        async send(route, { body } = {}) {
            calls.push(route);
            if (route.startsWith('receipt?')) return { executions: [] };
            if (route.endsWith('/redo/settle')) {
                assert.deepEqual(body, original);
                if (++attempts === 1) throw Object.assign(Error('settlement reply lost'), { code: 'NETWORK_UNAVAILABLE' });
                if (attempts === 2) return { state: 'settled', requestId: 'different-id' };
                return { state: 'settled', requestId: body.requestId };
            }
            assert.equal(calls.length, 1, 'do not send an old or a new redo while settling');
            original = body;
            throw Object.assign(Error('redo reply lost'), { code: 'NETWORK_UNAVAILABLE' });
        }
    };
    function open() {
        const client = createClient(runtime);
        client.mapping = () => ({ sharedId: 'topic' });
        client.route = (_mapping, route) => route;
        client.observe = () => {};
        return client;
    }
    const target = { id: 'old', revision: 1 };
    const before = [{ id: 'later', revision: 1 }];
    const after = [{ id: 'later', revision: 2 }];
    await assert.rejects(open().regenerate({}, target, before), { code: 'NETWORK_UNAVAILABLE' });
    await assert.rejects(open().regenerate({}, target, after), { code: 'CORE_PREVIOUS_SUBMISSION_UNCONFIRMED' });
    await assert.rejects(open().regenerate({}, target, before), { code: 'CORE_PREVIOUS_SUBMISSION_UNCONFIRMED' });
    await assert.rejects(open().regenerate({}, target, before), { code: 'CORE_PREVIOUS_REGENERATION_SETTLED' });
    assert.equal(calls.filter(route => route === 'messages/old/redo').length, 1);
    assert.equal(calls.filter(route => route.endsWith('/settle')).length, 3);
});

test('definitive invalid target is closed immediately and notices never submit',async t=>{
    const dir=await mkdtemp(path.join(os.tmpdir(),'redo-rejected-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const calls=[];
    const client=createClient({dir,root:dir,execution:{run:(_,fn)=>fn()},async define(){},
        async send(route,{body}={}){
            calls.push(route);
            if(route.endsWith('/settle'))return {state:'settled',requestId:body.requestId};
            if(route.includes('old'))throw Object.assign(Error(),{code:'CORE_REGENERATION_SOURCE_REQUIRED'});
            return {id:'accepted'};
        }});
    client.mapping=()=>({sharedId:'topic'});
    client.route=(_,route)=>route;
    client.observe=()=>{};
    await assert.rejects(client.regenerate({},{id:'notice',revision:1,missingReplyNotice:true}),{code:'CORE_REGENERATION_SOURCE_REQUIRED'});
    await assert.rejects(client.regenerate({},{id:'old',revision:1}),{code:'CORE_REGENERATION_SOURCE_REQUIRED'});
    assert.equal((await client.regenerate({},{id:'new',revision:1})).workId,'accepted');
    assert.deepEqual(calls,['messages/old/redo','messages/old/redo/settle','messages/new/redo']);
});
