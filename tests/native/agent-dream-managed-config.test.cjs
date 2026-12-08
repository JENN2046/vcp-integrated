'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('native managed configuration reaches AgentDream without a release-local config', async () => {
    const server = process.env.VCP_TEST_SERVER;
    assert.ok(server, 'Run in the isolated native host suite');
    const statePath = await mkdtemp(path.join(os.tmpdir(), 'agent-dream-state-'));
    const old = process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR = statePath;
    const state = require(path.join(server, 'modules/nativePluginState'));
    const manager = require(path.join(server, 'Plugin'));
    const { readFile } = require('node:fs/promises');
    try {
        const manifest = JSON.parse(await readFile(path.join(server, 'Plugin/AgentDream/plugin-manifest.json.block')));
        const configText = 'DREAM_AGENT_LIST=Fixture\nDREAM_AGENT_FIXTURE_CHINESE_NAME=Fixture\nDREAM_AGENT_FIXTURE_MODEL_ID=synthetic\nDREAM_PROBABILITY=0\n';
        assert.equal(state.validConfig(configText, manifest), true);
        assert.equal(state.validConfig('NODE_OPTIONS=invalid\n', manifest), false);
        await state.write('AgentDream', { name: manifest.name, contract: state.contract(manifest), enabled: true, configText });
        const result = await manager.loadPlugins();
        assert.equal(result.ok, true);
        const plugin = manager.getServiceModule('AgentDream');
        assert.equal(plugin.getDreamAgents().Fixture.id, 'synthetic');
        assert.deepEqual(plugin.getDreamConfig().agentList, ['Fixture']);
        assert.equal(plugin.getDreamConfig().probability, 0);
    } finally {
        await manager.shutdownAllPlugins();
        if (old === undefined) delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        else process.env.VCP_NATIVE_PLUGIN_STATE_DIR = old;
        await rm(statePath, { recursive: true, force: true });
    }
});
