'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { openLocalCore } = require('../modules/services/localCoreRuntime');

const origin = 'https://core-fixture.invalid';
const workspace = 'personal';
const storageId = '11111111-1111-1111-1111-111111111111';
const deviceA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const deviceB = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const tokenA = 'a'.repeat(43);
const tokenB = 'b'.repeat(43);
const descriptor = { itemType: 'agent', itemId: 'agent', topicId: 'topic' };
const first = { id: 'first', revision: 1 };
const changed = { id: 'first', revision: 2 };
const unconfirmed = { code: 'CORE_REGENERATION_AUTHORITY_UNCONFIRMED' };

async function fixture(t) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'core-redo-authority-'));
    const load = Module._load;
    t.mock.method(Module, '_load', (name, ...args) => name === 'electron' ? {
        safeStorage: {
            isEncryptionAvailable: () => true,
            encryptString: text => Buffer.from(text),
            decryptString: bytes => bytes.toString()
        }
    } : load.call(Module, name, ...args));

    const calls = [];
    let requestId;
    let reply = () => assert.fail('Unexpected redo request');
    t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
        const { pathname, search } = new URL(input);
        const auth = options.headers?.Authorization;
        const deviceId = auth === 'Bearer ' + tokenA ? deviceA : deviceB;
        if (pathname.endsWith('/pair')) return Response.json({ workspace, token: tokenB });
        assert.ok([tokenA, tokenB].some(token => auth === 'Bearer ' + token));
        if (pathname.endsWith('/session')) {
            return Response.json({ workspace, permissions: ['read', 'execute', 'config'], wsTicketVersion: 1, deviceId });
        }
        if (pathname.endsWith('/identity')) return Response.json({ workspace, storageId });
        if (pathname.endsWith('/desktop-directory')) return Response.json({ agents: [], topics: [] });
        if (pathname.endsWith('/definition')) return Response.json({ version: 1 });
        const body = options.body && JSON.parse(options.body);
        calls.push({ pathname, search, deviceId, body });
        return reply({ pathname, query: new URLSearchParams(search), deviceId, body });
    });

    let runtime;
    async function open(token) {
        await runtime?.close();
        runtime = await openLocalCore({
            queue: { configureSync() {}, async inspect() { return { history: [] }; } },
            appDataRoot: root, workspace, readSettings: async () => ({}),
            readAgent: async () => ({ name: 'Fixture', model: 'fixture', topics: [{ id: descriptor.topicId }] }),
            writeOwner: () => assert.fail('Unexpected projection'), remoteOrigin: origin, remoteToken: token
        });
        runtime.coreSingle.observe = () => {};
        return runtime;
    }
    await open(tokenA);
    t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
    async function submit(targetMessage = first) {
        return runtime.prepareSharedSend({ descriptor, kind: 'regenerate', targetMessage });
    }
    function file() {
        return runtime.coreSingle.file(runtime.coreSingle.mapping(descriptor), 'redo-draft');
    }
    async function loseResponse() {
        reply = ({ pathname, deviceId, body }) => {
            assert.match(pathname, /messages\/first\/redo$/);
            assert.equal(deviceId, deviceA);
            requestId = body.requestId;
            throw Error('response lost after dispatch');
        };
        await assert.rejects(submit(), { code: 'NETWORK_UNAVAILABLE' });
        return JSON.parse(await readFile(file(), 'utf8'));
    }
    return {
        open, submit, file, loseResponse, calls,
        pairB: () => runtime.configureConnection({ origin, pairCode: 'fixture' }),
        get requestId() { return requestId; },
        respond: callback => { reply = callback; }
    };
}

test('re-pairing and restart do not let B retry or settle a request from A', async t => {
    const f = await fixture(t);
    const draft = await f.loseResponse();
    assert.deepEqual(draft.authority, { origin, workspace, storageId, deviceId: deviceA });
    assert.equal(draft.requestId, f.requestId);
    await f.pairB();
    await assert.rejects(f.submit(), unconfirmed);
    await assert.rejects(f.submit(changed), unconfirmed);
    await f.open();
    await assert.rejects(f.submit(), unconfirmed);
    await assert.rejects(f.submit(changed), unconfirmed);
    assert.deepEqual(JSON.parse(await readFile(f.file(), 'utf8')), draft);
    assert.equal(f.calls.length, 1, 'B must not query, retry or settle under the original ID');
});

test('legacy drafts without a verifiable authority are preserved', async t => {
    const f = await fixture(t);
    const legacy = await f.loseResponse();
    delete legacy.authority;
    await writeFile(f.file(), JSON.stringify(legacy));
    await assert.rejects(f.submit(), unconfirmed);
    await assert.rejects(f.submit(changed), unconfirmed);
    assert.deepEqual(JSON.parse(await readFile(f.file(), 'utf8')), legacy);
    assert.equal(f.calls.length, 1);
});

for (const stage of ['receipt', 'settle']) {
    test(`re-pairing during ${stage} does not let A's response clear the draft`, async t => {
        const f = await fixture(t);
        const draft = await f.loseResponse();
        const inFlight = Promise.withResolvers();
        const finish = Promise.withResolvers();
        f.respond(async ({ pathname, query, deviceId, body }) => {
            assert.equal(deviceId, deviceA);
            if (pathname.endsWith('/receipt')) {
                assert.equal(query.get('requestId'), f.requestId);
                if (stage === 'settle') return Response.json({ executions: [] });
            } else {
                assert.match(pathname, /\/redo\/settle$/);
                assert.equal(body.requestId, f.requestId);
            }
            inFlight.resolve();
            await finish.promise;
            return stage === 'receipt'
                ? Response.json({ executions: [{ id: 'work-a' }] })
                : Response.json({ state: 'settled', requestId: f.requestId });
        });

        const result = assert.rejects(f.submit(changed), unconfirmed);
        await inFlight.promise;
        await f.pairB();
        finish.resolve();
        await result;
        assert.deepEqual(JSON.parse(await readFile(f.file(), 'utf8')),
            stage === 'settle' ? { ...draft, settling: true } : draft);
        const count = f.calls.length;
        await assert.rejects(f.submit(changed), unconfirmed);
        assert.equal(f.calls.length, count, 'B must not act on A’s draft');
    });
}

test('the original device can recover an admitted Work after restarting', async t => {
    const f = await fixture(t);
    await f.loseResponse();
    await f.open(tokenA);
    f.respond(({ pathname, query, deviceId }) => {
        assert.ok(pathname.endsWith('/receipt'));
        assert.equal(deviceId, deviceA);
        assert.equal(query.get('requestId'), f.requestId);
        return Response.json({ executions: [{ id: 'work-a' }] });
    });
    assert.equal((await f.submit()).workId, 'work-a');
    assert.deepEqual(JSON.parse(await readFile(f.file(), 'utf8')), {});
    assert.equal(f.calls.length, 2);
});

test('a pairing cannot publish while an authoritative draft clear is committing', async t => {
    const f = await fixture(t);
    await f.loseResponse();
    const destination = f.file();
    const fs = require('node:fs/promises');
    const rename = fs.rename;
    const arrived = Promise.withResolvers();
    const finish = Promise.withResolvers();
    t.mock.method(fs, 'rename', async (from, to) => {
        if (to === destination) {
            arrived.resolve();
            await finish.promise;
        }
        return rename(from, to);
    });
    f.respond(() => Response.json({ executions: [{ id: 'work-a' }] }));
    const resolution = assert.rejects(f.submit(changed), { code: 'CORE_PREVIOUS_REGENERATION_RECOVERED' });
    await arrived.promise;
    try {
        await assert.rejects(f.pairB(), { code: 'CORE_CONFIGURATION_BUSY' });
        assert.equal(JSON.parse(await readFile(destination, 'utf8')).authority.deviceId, deviceA);
    } finally {
        finish.resolve();
    }
    await resolution;
    assert.deepEqual(JSON.parse(await readFile(destination, 'utf8')), {});
    await f.pairB();
});
