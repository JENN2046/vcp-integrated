const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs-extra');
const os = require('node:os');
const path = require('node:path');
const AgentConfigManager = require('../modules/utils/agentConfigManager');

test('failed config publication preserves the readable previous version', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-config-replace-'));
    const manager = new AgentConfigManager(dir);
    const { configPath } = manager.getAgentPaths('fixture');
    try {
        await manager.writeAgentConfig('fixture', { version: 1 });
        // atomicReplace publishes the backup before replacing the primary.
        const fsp = require('node:fs/promises');
        const publish = fsp.rename;
        const rename = t.mock.method(fsp, 'rename', async (from, to) => {
            if (to !== configPath) return publish(from, to);
            assert.equal(to, configPath);
            assert.deepEqual(await fs.readJson(to), { version: 1 });
            throw Object.assign(new Error('injected write failure'), { code: 'EIO' });
        });
        await assert.rejects(manager.writeAgentConfig('fixture', { version: 2 }), /injected write failure/);
        assert.equal(rename.mock.calls.filter(call=>call.arguments[1]===configPath).length,1);
        rename.mock.restore();
        assert.deepEqual(await fs.readJson(configPath), { version: 1 });
        await manager.writeAgentConfig('fixture', { version: 2 });
        assert.deepEqual(await fs.readJson(configPath), { version: 2 });
        assert.deepEqual(await fs.readJson(configPath + '.backup'), { version: 1 });
    } finally { await fs.remove(dir); }
});