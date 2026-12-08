'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, mkdir, readFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('restored FileTreeGenerator and PluginSourceViewer use managed native state', async () => {
    const server = process.env.VCP_TEST_SERVER;
    assert.ok(server, 'Run inside the isolated native host suite');
    const root = await mkdtemp(path.join(os.tmpdir(), 'plugin-delivery-state-'));
    const old = process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    const state = require(path.join(server, 'modules/nativePluginState'));
    const manager = require(path.join(server, 'Plugin'));
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR = root;
    const folder = 'FileTreeGenerator';
    try {
        const directory = path.join(root, 'fixture');
        await mkdir(path.join(directory, 'visible', 'deep'), { recursive:true });
        await mkdir(path.join(directory, 'skip-this'));
        const manifest = async name => JSON.parse(await readFile(path.join(server, 'Plugin', name, 'plugin-manifest.json.block')));
        const tree = await manifest(folder);
        const configText = 'TARGET_DIRECTORY=' + directory + '\nEXCLUDE_DIRS=skip-this\nMAX_DEPTH=1\n';
        assert.equal(state.validConfig(configText, tree), true);
        const setEnabled = enabled => state.write(folder, { name:tree.name, contract:state.contract(tree), configText, enabled });
        await setEnabled(true);
        const viewer = await manifest('PluginSourceViewer');
        await state.write('PluginSourceViewer', { name:viewer.name, contract:state.contract(viewer), enabled:true });
        assert.equal((await manager.loadPlugins()).ok, true);
        const output = JSON.parse(await manager._executeStaticPluginCommand(manager.getPlugin(folder)));
        assert.equal(output.status, 'success');
        assert.match(output.result, /visible/);
        assert.doesNotMatch(output.result, /skip-this|deep/);
        const query = () => manager.processToolCall(viewer.name, { targettool:folder });
        let source = await query();
        assert.equal(source.details.found, true);
        assert.match(JSON.stringify(source), /plugin-manifest\.json\.block/);
        await setEnabled(false);
        source = await query();
        assert.equal(source.details.found, false);
    } finally {
        await manager.shutdownAllPlugins();
        if (old === undefined) delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        else process.env.VCP_NATIVE_PLUGIN_STATE_DIR = old;
        await rm(root, { recursive:true, force:true });
    }
});
