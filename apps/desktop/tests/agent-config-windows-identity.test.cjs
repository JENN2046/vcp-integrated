'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { windowsAgentConfigManager } = require('./helpers/windows-agent-config-fixture.cjs');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { HistoryAuthority } = require('../modules/services/historyAuthority');

test('Windows config publication preserves exact owner identity, with one folded lock/cache key', async t => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agent-identity-')));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const agentDir = path.join(root, 'Agents');
    const groupDir = path.join(root, 'AgentGroups');
    await Promise.all([fs.mkdir(agentDir), fs.mkdir(groupDir), fs.mkdir(path.join(root, 'UserData'))]);
    const Manager = windowsAgentConfigManager();
    const manager = new Manager(agentDir);
    const id = 'MixedCase_Agent';
    const topic = 'Topic_MixedCase';
    const alias = id.toLowerCase();
    const events = [];
    manager.on('agent-config-updated', (id) => events.push(id));
    await manager.writeAgentConfig(id, { id, topics: [{ id: topic }], n: 0 });
    assert.deepEqual(await fs.readdir(agentDir), [id], 'physical directory must preserve the Core owner ID');
    assert.equal(manager.getAgentPaths(id).agentPath, path.join(agentDir, id));
    assert.equal(events[0], id);
    assert.equal(manager.normalizeId(id), manager.normalizeId(alias));
    const alternate = process.platform === 'win32' ? alias : id;
    await Promise.all(Array.from({ length: 8 }, (_, i) => manager.updateAgentConfig(i % 2 ? alternate : id,
        previous => ({ ...previous, n: previous.n + 1 }))));
    const config = JSON.parse(await fs.readFile(path.join(agentDir, id, 'config.json'), 'utf8'));
    assert.equal(config.n, 8);
    assert.equal(config.id, id);
    assert.equal(manager.queues.size, 1);
    assert.equal(manager.locks.size, 0);
    assert.deepEqual(await fs.readdir(agentDir), [id]);
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData'), agentDir, groupDir });
    const authority = new HistoryAuthority({ queue, noChildConfirmed: true, deriveProtection: async () => ({ protectAll: false }) });
    try {
        assert.deepEqual((await authority.derive()).nativeTopics, [{ ownerType: 'agent', ownerId: id, topicId: topic }]);
        assert.equal((await queue.readOwnerConfiguration({ itemId: id, itemType: 'agent' })).id, id);
        if (process.platform === 'win32') {
            await assert.rejects(queue.readOwnerConfiguration({ itemId: alias, itemType: 'agent' }), { code: 'HISTORY_OWNER_ID_MISMATCH' });
        }
    } finally {
        await authority.close();
        await queue.dispose();
        authority.releaseAfterQueueDispose();
    }
});
