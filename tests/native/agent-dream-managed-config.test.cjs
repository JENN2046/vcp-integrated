'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile, mkdir } = require('node:fs/promises');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('native managed configuration reaches AgentDream without a release-local config', async () => {
    const server = process.env.VCP_TEST_SERVER;
    assert.ok(server, 'Run in the isolated native host suite');
    const statePath = await mkdtemp(path.join(os.tmpdir(), 'agent-dream-state-'));
    const old = process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    const oldRoot = process.env.KNOWLEDGEBASE_ROOT_PATH;
    const diaryRoot = path.join(statePath, 'diaries');
    await mkdir(path.join(diaryRoot, 'Fixture'), { recursive:true });
    process.env.KNOWLEDGEBASE_ROOT_PATH = diaryRoot;
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR = statePath;
    const state = require(path.join(server, 'modules/nativePluginState'));
    const manager = require(path.join(server, 'Plugin'));
    const { readFile } = require('node:fs/promises');
    try {
        const manifest = JSON.parse(await readFile(path.join(server, 'Plugin/AgentDream/plugin-manifest.json.block')));
        const configText = 'DREAM_AGENT_LIST=Fixture\nDREAM_AGENT_FIXTURE_CHINESE_NAME=Fixture\nDREAM_AGENT_FIXTURE_MODEL_ID=synthetic\nDREAM_PROBABILITY=0\nDREAM_TIME_WINDOW_START=22\nDREAM_TIME_WINDOW_END=0\n';
        assert.equal(state.validConfig(configText, manifest), true);
        assert.equal(state.validConfig('NODE_OPTIONS=invalid\n', manifest), false);
        await state.write('AgentDream', { name: manifest.name, contract: state.contract(manifest), enabled: true, configText });
        const result = await manager.loadPlugins();
        assert.equal(result.ok, true);
        const plugin = manager.getServiceModule('AgentDream');
        assert.equal(plugin.getDreamAgents().Fixture.id, 'synthetic');
        assert.deepEqual(plugin.getDreamConfig().agentList, ['Fixture']);
        assert.equal(plugin.getDreamConfig().probability, 0);
        assert.equal(plugin.getDreamConfig().timeWindowEnd, 0);
        const note = path.join(diaryRoot, 'Fixture', 'fixture note.txt');
        await writeFile(note, 'isolated native diary');
        const inspected = await plugin.processToolCall({ command:'DiaryDelete', targetDiary:pathToFileURL(note).href, maid:'Fixture' });
        assert.equal(inspected.dreamLog.operations[0].targetContent, 'isolated native diary');
        const outside = path.join(statePath, 'outside.txt');
        await writeFile(outside, 'out-of-scope fixture');
        const deniedRead = await plugin.processToolCall({ command:'DiaryDelete', targetDiary:pathToFileURL(outside).href, maid:'Fixture' });
        assert.match(deniedRead.dreamLog.operations[0].targetContent, /读取失败/);
        assert.ok(!deniedRead.dreamLog.operations[0].targetContent.includes('out-of-scope fixture'));

    } finally {
        await manager.shutdownAllPlugins();
        if (old === undefined) delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        else process.env.VCP_NATIVE_PLUGIN_STATE_DIR = old;
        if (oldRoot === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = oldRoot;
        await rm(statePath, { recursive: true, force: true });
    }
});
