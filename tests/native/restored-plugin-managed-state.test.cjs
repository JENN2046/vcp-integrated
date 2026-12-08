'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } = require('node:fs/promises');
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
        const shell = await manifest('PowerShellExecutor');
        const shellConfig = 'FORBIDDEN_COMMANDS=vcp_r2_policy_fixture\nAUTH_REQUIRED_COMMANDS=vcp_r2_auth_fixture\n';
        assert.equal(state.validConfig(shellConfig, shell), true);
        await state.write('PowerShellExecutor', {
            name: shell.name, contract: state.contract(shell), enabled: true, configText: shellConfig,
        });
        assert.equal((await manager.loadPlugins()).ok, true);
        const shellPlugin = manager.getPlugin(shell.name);
        const effective = manager._getPluginConfig(shellPlugin);
        assert.equal(effective.FORBIDDEN_COMMANDS, 'vcp_r2_policy_fixture');
        assert.equal(effective.AUTH_REQUIRED_COMMANDS, 'vcp_r2_auth_fixture');
        // Check the subprocess policy without changing the native human
        // approval requirement on the actual plugin entry point.
        const response = spawnSync(process.execPath, [path.join(shellPlugin.basePath, 'PowerShellExecutor.js')], {
            env: manager._buildPluginProcessEnv(shellPlugin, effective),
            input: JSON.stringify({command:'vcp_r2_policy_fixture'}),
            encoding:'utf8',
            timeout:5000,
        });
        assert.equal(response.status, 1);
        assert.match(response.stderr, /执行被拒绝/);
        const forum = await manifest('VCPForumOnline');
        const forumConfig = 'FORUM_API_URL=http://127.0.0.1:1\nFORUM_API_KEY=isolated-fixture\n';
        assert.equal(state.validConfig(forumConfig, forum), true);
        await state.write('VCPForumOnline', {
            name: forum.name, contract: state.contract(forum), enabled: true, configText: forumConfig,
        });
        assert.equal((await manager.loadPlugins()).ok, true);
        const forumPlugin = manager.getPlugin(forum.name);
        const forumResult = spawnSync(process.execPath, [path.join(forumPlugin.basePath, 'VCPForumOnline.js')], {
            env: manager._buildPluginProcessEnv(forumPlugin, manager._getPluginConfig(forumPlugin)),
            input: JSON.stringify({command:'vcp_r2_unknown_fixture'}),
            encoding:'utf8',
            timeout:5000,
        });
        assert.match(forumResult.stdout, /未知|不支持|无效命令/);
        assert.doesNotMatch(forumResult.stdout, /插件未配置/);

    } finally {
        await manager.shutdownAllPlugins();
        if (old === undefined) delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        else process.env.VCP_NATIVE_PLUGIN_STATE_DIR = old;
        await rm(root, { recursive:true, force:true });
    }
});

test('DailyHot passes default query parameters to its bundled source', async t => {
    const server = process.env.VCP_TEST_SERVER;
    assert.ok(server, 'Run inside the isolated native host suite');
    const root = await mkdtemp(path.join(os.tmpdir(), 'dailyhot-default-route-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const plugin = path.join(server, 'Plugin', 'DailyHot');
    const routes = path.join(root, 'dist', 'routes');
    const utils = path.join(root, 'dist', 'utils');
    await mkdir(routes, { recursive: true });
    await mkdir(utils);
    const entry = path.join(root, 'daily-hot.js');
    await copyFile(path.join(plugin, 'daily-hot.js'), entry);
    await copyFile(path.join(plugin, 'dist', 'routes', 'baidu.js'), path.join(routes, 'baidu.js'));
    const response = '<!--s-data:' + JSON.stringify({
        cards: [{ content: [{ word: 'VCP DailyHot verified headline', query: 'fixture', index: 1 }] }],
    }) + '-->';
    await writeFile(path.join(utils, 'getData.js'), `
        const assert = require('node:assert/strict');
        exports.get = async ({ url }) => {
            assert.equal(new URL(url).searchParams.get('tab'), 'realtime');
            return { data: ${JSON.stringify(response)} };
        };
    `);
    const result = spawnSync(process.execPath, [entry], { cwd: root, encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    const fold = JSON.parse(result.stdout);
    assert.equal(fold.vcp_dynamic_fold, true);
    assert.match(fold.fold_blocks[0].content, /VCP DailyHot verified headline/);
});
