'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createTopicLibraryQuery } = require('../modules/services/topicLibraryQuery');

const owner = { itemType: 'agent', itemId: 'fixture' };
const scope = { ...owner, topicId: 'active' };
const history = text => [{ id: 'message', role: 'assistant', content: text }];

function fixture({ coreClient, kind, code } = {}) {
    const calls = [];
    const topicAuthority = { classify: async () => code ? { success: false, code } : {
        success: true, kind: kind ?? (coreClient ? 'shared' : 'local'), core: Boolean(coreClient),
    } };
    const historyQueue = {
        coreClient,
        readOwnerConfiguration: async () => ({
            topics: [{ id: 'active', name: 'Current' }, { id: 'deleted', name: 'Deleted' }],
            _historyDeletedTopics: ['deleted'],
        }),
        readSerialized: async descriptor => { calls.push(descriptor); return history('native record'); },
    };
    return { service: createTopicLibraryQuery({ historyQueue, topicAuthority }), calls };
}

test('Topic Library reads the native queue for local topics and hides tombstones', async () => {
    const { service, calls } = fixture();
    const { items } = await service.query(owner);
    assert.deepEqual(items.map(row => row.id), ['active']);
    assert.equal((await service.preview(scope)).rows[0].text, 'native record');
    assert.deepEqual(calls, [scope, scope]);
    await assert.rejects(service.preview({ ...scope, topicId: 'deleted' }), /不属于/);
    await assert.rejects(service.query({ ...owner, location: 'archive' }), /活跃话题/);
    await assert.rejects(service.query({ ...owner, sortMode: 'activity' }), /无效的话题库查询/);
});

test('Topic Library uses Core History and never substitutes native history on failure', async () => {
    let coreCalls = 0;
    const coreClient = { history: async descriptor => {
        assert.deepEqual(descriptor, scope);
        if (++coreCalls === 2) throw new Error('CORE_ACCESS_REVOKED');
        return { history: history('Core record') };
    } };
    const { service, calls } = fixture({ coreClient });
    assert.equal((await service.preview(scope)).rows[0].text, 'Core record');
    assert.deepEqual(await service.preview(scope), { status: 'read-error', rows: [] });
    assert.deepEqual(calls, []);
    await assert.rejects(fixture({ code: 'SHARED_AUTHORITY_UNAVAILABLE' }).service.query(owner), /SHARED_AUTHORITY_UNAVAILABLE/);
});
