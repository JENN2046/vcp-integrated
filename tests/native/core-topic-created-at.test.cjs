'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { BOX, coreFixture } = require('./fixtures/coreSingleHarness.cjs');

const known = Date.UTC(2025, 5, 12, 8, 30);
const encoded = (ms = known) => 'topic_' + ms + '_' + randomUUID();
const config = { name: 'Time fixture', model: 'synthetic', systemPrompt: 'Isolated fixture.' };
const forbidden = () => { throw Error('Topic metadata tests must not call a model'); };
const fixture = t => coreFixture(t, { config: {}, executeTurn: forbidden }, {
    jevService: null,
    modelCatalog: async () => ({ status: 200, data: { purpose: 'chat', data: [{ id: 'synthetic' }] } })
});
const auth = grant => ({ Authorization: 'Bearer ' + grant.token });
const topicRows = db => db.prepare('SELECT * FROM core_topics ORDER BY id').all().map(({ created_at, ...row }) => ({ ...row }));
async function readDirectories(f, desktop, mobile) {
    const d = await f.request('/core/api/personal/desktop-directory', { headers: auth(desktop) });
    const m = await f.request('/mobile/api/session', { headers: { cookie: mobile.cookie } });
    assert.equal(d.status, 200);
    assert.equal(m.status, 200);
    return { desktop: (await d.json()).topics, mobile: (await m.json()).topics };
}
function assertTimes(directories, expected) {
    for (const rows of Object.values(directories)) {
        const actual = Object.fromEntries(rows.map(row => [row.topicId, row.createdAt]));
        assert.deepEqual(actual, expected);
    }
}

test('legacy Core topic migration is additive, idempotent and uses only verified native ID timestamps', async t => {
    const f = await fixture(t);
    const knownId = encoded(), opaqueId = 'default', malformed = 'topic_' + known + '_not-native',
        future = encoded(Date.now() + 86400000 * 10), deleted = encoded(known + 50);
    const ownerId = 'TimeOwner';
    for (const topicId of [knownId, opaqueId, malformed, future, deleted]) await f.define({ ownerId, topicId, config });
    const key = require(BOX + '/core/localWorkspace').localTopicKey('agent', ownerId, knownId);
    const deletedKey = require(BOX + '/core/localWorkspace').localTopicKey('agent', ownerId, deleted);
    f.core.store.ensureConversation({ workspace: f.workspace, ownerId, key });
    f.core.store.insertMessage({ id: 'time-fixture-message', key, role: 'user', content: 'Isolated historical message', createdAt: known + 5000 });
    f.core.local.remove('agent', ownerId, deletedKey, f.core.local.actor, 'time-delete-001', () => {});
    let db = f.core.store.db;
    const before = topicRows(db), storageId = f.core.store.storageId;
    const messages = db.prepare('SELECT * FROM messages').all();
    const receipts = db.prepare('SELECT * FROM idempotency_receipts').all();
    const logs = db.prepare('SELECT * FROM change_log').all();
    // Exercise the actual old on-disk shape, not a mocked migration.
    if (db.prepare('PRAGMA table_info(core_topics)').all().some(c => c.name === 'created_at')) {
        db.exec('ALTER TABLE core_topics DROP COLUMN created_at');
    }
    assert.equal(db.prepare('PRAGMA table_info(core_topics)').all().some(c => c.name === 'created_at'), false);
    await f.restart();
    db = f.core.store.db;
    const times = () => Object.fromEntries(db.prepare('SELECT native_topic,created_at FROM core_topics').all().map(row => [row.native_topic, row.created_at]));
    const expected = { [knownId]: known, [opaqueId]: null, [malformed]: null, [future]: null, [deleted]: known + 50 };
    assert.deepEqual(times(), expected);
    assert.deepEqual(topicRows(db), before, 'migration must preserve definitions, hashes, versions, identity and tombstones');
    assert.deepEqual(db.prepare('SELECT * FROM messages').all(), messages);
    assert.deepEqual(db.prepare('SELECT * FROM idempotency_receipts').all(), receipts);
    assert.deepEqual(db.prepare('SELECT * FROM change_log').all(), logs);
    assert.equal(f.core.store.storageId, storageId);
    const desktop = await f.pair('desktop', ['read']), mobile = await f.pair('mobile', ['read']);
    const active = { ...expected }; delete active[deleted];
    assertTimes(await readDirectories(f, desktop, mobile), active);
    await f.restart(); db = f.core.store.db;
    assert.deepEqual(times(), expected);
    assert.deepEqual(topicRows(db), before);
    assert.equal(f.core.store.storageId, storageId);
    assertTimes(await readDirectories(f, desktop, mobile), active);
});

test('native desktop creation persists its real time; config changes cannot rewrite creation metadata; mobile creation is idempotent', async t => {
    const f = await fixture(t);
    const ownerId = 'NewTimeOwner', topicId = 'native-explicit-time';
    await f.define({ ownerId, topicId: 'existing', config });
    const writerGrant = await f.pair('desktop', ['read','execute','config']);
    const writer = await f.desktop('writer-time', writerGrant);
    const file = path.join(writer.data, 'Agents', ownerId, 'config.json');
    const original = JSON.parse(await fs.readFile(file, 'utf8'));
    const createdAt = Date.now() - 3000;
    original.topics.push({ id: topicId, name: 'Native timestamp', createdAt });
    await fs.writeFile(file, JSON.stringify(original));
    const descriptor = { itemType: 'agent', itemId: ownerId, topicId };
    await writer.runtime.coreSingle.defineTopic(descriptor);
    const key = writer.runtime.coreSingle.mapping(descriptor).sharedId;
    const db = f.core.store.db;
    assert.equal(db.prepare('SELECT created_at FROM core_topics WHERE id=?').get(key).created_at, createdAt);
    const change = { ownerType: 'agent', ownerId, topicId, name: 'Renamed topic', config, version: 1, createdAt: known };
    const route = '/core/api/personal/' + key + '/definition';
    const response = await f.request(route, { method: 'PUT', headers: auth(writerGrant), body: change });
    assert.equal(response.status, 200);
    assert.equal(db.prepare('SELECT created_at FROM core_topics WHERE id=?').get(key).created_at, createdAt);
    const readerGrant = await f.pair('desktop', ['read','execute']);
    const reader = await f.desktop('reader-time', readerGrant);
    const local = JSON.parse(await fs.readFile(path.join(reader.data, 'Agents', ownerId, 'config.json'), 'utf8'));
    assert.equal(local.topics.find(t => t.id === topicId).createdAt, createdAt);
    assert.equal(local.topics.find(t => t.id === 'existing').createdAt, null);
    assert.deepEqual((await reader.runtime.coreSingle.history(descriptor)).history, []);
    assert.throws(() => reader.runtime.assertCanConfigure(), { code: 'CORE_WORKSPACE_FORBIDDEN' });
    assert.equal((await f.request(route, { method: 'PUT', headers: auth(readerGrant), body: change })).status, 403);

    const mobile = await f.pair('mobile', ['read','execute','create-agent']);
    const body = { requestId: 'create-mobile-time-001', name: 'Phone time', model: 'synthetic' };
    const headers = { cookie: mobile.cookie, 'x-nativesync-entry-id': mobile.identity.entryId,
        'x-nativesync-session-marker': mobile.identity.sessionMarker };
    const create = async () => {
        const result = await f.request('/mobile/api/core/personal/agent-creation', { headers, body });
        assert.equal(result.status, 200);
        return result.json();
    };
    const start = Date.now(), result = await create();
    const phoneTime = db.prepare('SELECT created_at FROM core_topics WHERE id=?').get(result.key).created_at;
    assert(phoneTime >= start && phoneTime <= Date.now());
    assert.deepEqual(await create(), result);
    assert.equal(db.prepare('SELECT created_at FROM core_topics WHERE id=?').get(result.key).created_at, phoneTime);
    const dirs = await readDirectories(f, readerGrant, mobile);
    assertTimes(dirs, { existing: null, [topicId]: createdAt, default: phoneTime });
    await reader.close();
    const reopened = await f.desktop('reader-time', readerGrant);
    const projection = JSON.parse(await fs.readFile(path.join(reopened.data, 'Agents', result.agentId, 'config.json'), 'utf8'));
    assert.equal(projection.topics[0].createdAt, phoneTime);
});

test('missing, sentinel, malformed and implausible native times remain unknown instead of inventing registration time', async t => {
    const f = await fixture(t);
    const { localTopicKey } = require(BOX + '/core/localWorkspace');
    const db = f.core.store.db;
    const cases = [
        { id: 'missing', want: null }, { id: 'sentinel', time: 1, want: null },
        { id: 'zero', time: 0, want: null }, { id: 'seconds', time: 1760000000, want: null },
        { id: 'string', time: String(known), want: null }, { id: 'future', time: Date.now() + 86400000 * 10, want: null },
        { id: encoded(), time: 1, want: known }, { id: 'valid', time: known + 10, want: known + 10 }
    ];
    for (const { id, time, want } of cases) {
        const key = localTopicKey('agent', 'MetadataOwner', id);
        await f.core.local.define(key, { ownerType: 'agent', ownerId: 'MetadataOwner', topicId: id, name: id, config, createdAt: time }, () => true);
        assert.equal(db.prepare('SELECT created_at FROM core_topics WHERE id=?').get(key).created_at, want);
    }
    const key = localTopicKey('agent', 'MetadataOwner', 'missing');
    await f.core.local.define(key, { ownerType: 'agent', ownerId: 'MetadataOwner', topicId: 'missing', name: 'Later edit', config, createdAt: known }, () => true);
    assert.equal(db.prepare('SELECT created_at FROM core_topics WHERE id=?').get(key).created_at, null);
});

test('group topics use the same immutable creation field and both remote directory projections', async t => {
    const f = await fixture(t);
    const ownerId = 'TimeGroup', topicId = 'group_topic_' + randomUUID();
    const groupConfig = {
        group: { name: 'Time group', mode: 'sequential', members: ['AgentA','AgentB'] },
        agents: ['AgentA','AgentB'].map(id => ({ id, ...config }))
    };
    const writer = await f.pair('desktop',['read','config']);
    const key = require(BOX + '/core/localWorkspace').localTopicKey('group', ownerId, topicId);
    const body = { ownerType:'group', ownerId, topicId, name:'Group history', config:groupConfig, createdAt:known, version:0 };
    const route = '/core/api/personal/' + key + '/definition';
    const response = await f.request(route,{ method:'PUT', headers:auth(writer), body });
    assert.equal(response.status,200);
    const edit = await f.request(route,{ method:'PUT', headers:auth(writer), body:{ ...body, name:'Renamed group history', createdAt:known+10000, version:1 } });
    assert.equal(edit.status,200);
    const reader = await f.pair('desktop',['read']), mobile = await f.pair('mobile',['read']);
    assertTimes(await readDirectories(f,reader,mobile),{ [topicId]:known });
    const desktop = await f.desktop('group-time',reader);
    const projection = JSON.parse(await fs.readFile(path.join(desktop.data,'AgentGroups',ownerId,'config.json'),'utf8'));
    assert.equal(projection.topics[0].createdAt,known);
});
