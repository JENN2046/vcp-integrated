'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { once } = require('node:events');
const { setTimeout: sleep } = require('node:timers/promises');
const express = require('express');
const { createMemoryThreadArchive, threadCacheKey } = require('../modules/memoryThreadArchive');
const { createMemoryThreadBackend } = require('../modules/memoryThreadBackend');
const { loadMemoryThreadConfig } = require('../modules/memoryThreadConfig');
const { mountMemoryThreads } = require('../routes/memoryThreads');

const input = { query: '索引换代', diaries: ['b', 'a'] };
const base = '/v1/memory/threads';

async function serve(dir, service, scope = new Set(['a', 'b']), cacheNamespace) {
    const archive = createMemoryThreadArchive(dir);
    await archive.ready;
    const app = express();
    app.use(express.json());
    mountMemoryThreads(app, { archive, service, cacheNamespace, listDiaries: async () => [...scope], authorize(req) {
        const owner = req.get('x-test-owner') || 'owner1';
        return { owner };
    } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return {
        archive,
        request(suffix = '', opts) { return fetch(`http://127.0.0.1:${server.address().port}${base}${suffix}`, opts); },
        close: () => new Promise(resolve => server.close(resolve))
    };
}

function post(api, body) {
    return api.request('', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function finished(api, id) {
    for (let i = 0; i < 100; i++) {
        const item = await (await api.request(`/${id}`)).json();
        if (item.endedAt) return item;
        await sleep(10);
    }
    assert.fail('job did not finish');
}

test('deduplicates inflight work, reuses archived raw output and replays after restart', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-thread-'));
    let api;
    t.after(async () => { if (api) await api.close(); await rm(dir, { recursive: true, force: true }); });
    let runs = 0;
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const service = { async run({ onProgress }) {
        runs++;
        for (let i = 0; i < 260; i++) onProgress({ type: 'probe' });
        await hold;
        return { status: 'complete', reasons: [], chunks: [{ text: '原文\r\n' }] };
    } };
    api = await serve(dir, service);
    const [a, b] = await Promise.all([post(api, input), post(api, { ...input, diaries: ['a', 'b'] })]);
    assert.equal(a.status, 202);
    assert.equal(b.status, 202);
    const [one, two] = await Promise.all([a.json(), b.json()]);
    assert.equal(one.jobId, two.jobId);
    assert.ok([one.reused, two.reused].includes('inflight'));
    release();
    await finished(api, one.jobId);
    await api.close();
    const scope = new Set(['a', 'b']);
    api = await serve(dir, service, scope);
    const cached = await post(api, input);
    assert.equal(cached.status, 200);
    const body = await cached.json();
    assert.equal(body.reused, 'history');
    assert.equal(body.result.chunks[0].text, '原文\r\n');
    assert.equal(runs, 1);
    assert.match(await (await api.request(`/${one.jobId}/events`)).text(), /event: reset[\s\S]*"type":"probe"[\s\S]*"type":"terminal"/);
    assert.equal((await (await api.request('?q=' + encodeURIComponent('换代'))).json()).items.length, 1);
    assert.equal((await (await api.request('', { headers: { 'x-test-owner': 'owner2' } })).json()).items.length, 0);
    scope.delete('b');
    assert.equal((await api.request(`/${one.jobId}`)).status, 200);
    assert.equal((await api.request(`/${one.jobId}/events`)).status, 200);
    assert.equal((await post(api, input)).status, 400);
    scope.add('b');
    const refreshed = await post(api, { ...input, refresh: true });
    assert.equal(refreshed.status, 202);
    const fresh = await refreshed.json();
    assert.notEqual(fresh.jobId, one.jobId);
    await finished(api, fresh.jobId);
    assert.equal(runs, 2);
});

test('unconfigured native retrieval stays partial and is never reused as complete', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-thread-unconfigured-'));
    let api;
    t.after(async () => { if (api) await api.close(); await rm(dir, { recursive: true, force: true }); });
    const { policy, cacheNamespace } = loadMemoryThreadConfig(join(__dirname, '..'));
    const legacyNamespace = cacheNamespace.replace(/^memory-thread-admin-v[\d.]+:/, 'memory-thread-admin-v4.2:');
    const legacyId = '00000000-0000-0000-0000-000000000002';
    const archive = createMemoryThreadArchive(dir);
    const legacyInput = { ...input, scope: 'selected', subqueries: [] };
    await archive.save({ version: 1, id: legacyId, owner: 'owner1', input: legacyInput,
        key: threadCacheKey('owner1', legacyNamespace, legacyInput), started: Date.now(),
        ended: Date.now(), status: 'complete', seq: 1, events: [],
        result: { status: 'complete', reasons: [], chunks: [] },
    });

    let runs = 0;
    const service = createMemoryThreadBackend({
        policy,
        getRagPlugin: () => ({
            getBatchEmbeddings: async () => [[1, 0]],
            _getBM25FileCandidates: async () => ({ files: [] }),
        }),
        getJevClient: () => assert.fail('No review is allowed for an unconfigured retrieval mode'),
        kbm: {
            async executeNativeRiverQuery() {
                runs++;
                const results = runs === 1 ? [{ chunkId: 1, score: 0.9 }] : [];
                return { results, diagnostics: { degraded: true } };
            },
            async hydrateChunksByIds() {
                return [{ id: 1, diaryName: 'a', fileId: 2, chunkOrdinal: 0, revision: 'fixture', text: 'raw' }];
            },
        },
    });
    const scope = new Set(['a', 'b']);
    api = await serve(dir, service, scope, cacheNamespace);
    const first = await post(api, input);
    assert.equal(first.status, 202);
    const firstId = (await first.json()).jobId;
    const assertPartial = async id => {
        const snapshot = await finished(api, id);
        assert.equal(snapshot.status, 'partial');
        assert.deepEqual(snapshot.result.reasons, ['unconfigured-retrieval-mode:query:warped_ann']);
    };
    await assertPartial(firstId);
    assert.equal((await api.request('/' + legacyId)).status, 200);
    await api.close();
    api = await serve(dir, service, scope, cacheNamespace);
    const second = await post(api, input);
    assert.equal(second.status, 202);
    const secondId = (await second.json()).jobId;
    assert.notEqual(secondId, firstId);
    await assertPartial(secondId);
    assert.equal(runs, 2);
});

test('an unfinished checkpoint becomes interrupted on restart, without inventing a result', async t => {
    const dir = await mkdtemp(join(tmpdir(), 'memory-thread-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const archive = createMemoryThreadArchive(dir);
    const id = '00000000-0000-0000-0000-000000000001';
    await archive.save({ version: 1, id, owner: 'owner1', input, status: 'running', started: Date.now(),
        ended: 0, seq: 1, events: [{ seq: 1, type: 'probe' }], result: null });
    const restarted = createMemoryThreadArchive(dir);
    await restarted.ready;
    const job = await restarted.get(id);
    assert.equal(job.status, 'interrupted');
    assert.equal(job.result, null);
    assert.deepEqual(job.events.at(-1), { seq: 2, type: 'terminal', status: 'interrupted', reason: 'server-restart' });
});
