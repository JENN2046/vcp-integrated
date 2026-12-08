'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

async function run([archive, profile, phase]) {
    const pluginDir = path.join(archive, 'VCPDistributedServer');
    const { createPluginState, bindPackagedProfile, readReleaseManifestSync } = require(path.join(pluginDir, 'pluginState.cjs'));
    const state = createPluginState({ profileRoot: profile });
    const manager = require(path.join(pluginDir, 'Plugin.js'));
    manager.initializeStaticPlugins = async () => {};
    const folder = 'CodeSearcher';
    const introduced = 'VCPLeonidaMotion';

    if (phase === 'prepare') {
        assert.equal((await state.read(folder)).enabled, true);
        assert.equal((await state.read(introduced)).enabled, false);
        assert.equal((await state.read('ScholarController')).enabled, false);
        await state.update(folder, { enabled: false });
        await state.update(folder, { configText: 'DebugMode=false\n' });
        const installed = await state.read(folder);
        assert.equal(installed.enabled, false);
        assert.equal(installed.configEnvContent, 'DebugMode=false\n');
        await manager.loadPlugins({ pluginState: state });
        assert.equal(manager.getPlugin(folder), undefined);
        assert.equal(manager.getPlugin(introduced), undefined);
        return;
    }

    if (phase === 'enable') {
        assert.equal((await state.read(folder)).enabled, false);
        assert.equal((await state.read(folder)).configEnvContent, 'DebugMode=false\n');
        await state.update(folder, { enabled: true, configText: 'DebugMode=true\n' });
        return;
    }

    if (phase === 'execute') {
        const installed = await state.read(folder);
        assert.equal(installed.enabled, true);
        assert.equal(installed.configEnvContent, 'DebugMode=true\n');
        assert.equal((await state.read(introduced)).enabled, false);
        assert.equal((await state.read('ScholarController')).enabled, false);
        await manager.loadPlugins({ pluginState: state });
        const plugin = manager.getPlugin(folder);
        assert.ok(plugin);
        assert.equal(plugin.pluginSpecificEnvConfig.DebugMode, 'true');
        const scope = path.join(profile, 'search-fixture');
        await fs.mkdir(scope);
        const needle = 'VcpPackagedPluginLifecycleMarker';
        await fs.writeFile(path.join(scope, 'test.js'), 'const ' + needle + ' = true;\n');
        const result = await manager.processToolCall(folder, { query: needle, search_path: scope });
        assert.match(JSON.stringify(result), new RegExp(needle));
        console.log('Native CodeSearcher returned the isolated file from the packaged distribution.');
        if (process.platform === 'linux') {
            await state.update('PTYShellExecutor', { configText: 'FORBIDDEN_COMMANDS=vcp-r2-policy-fixture\n' });
            bindPackagedProfile(profile);
            const pty = require(path.join(pluginDir, 'Plugin/PTYShellExecutor/PTYShellExecutor.impl.js'));
            await assert.rejects(pty.processToolCall({ powershell: 'vcp-r2-policy-fixture' }), /命令被安全策略拒绝/);
            console.log('Packaged PTY applied the profile shell policy before executing a command.');
        }
        const loomDir = path.join(pluginDir, 'Plugin/LoomController');
        const loomManifest = readReleaseManifestSync(loomDir);
        assert.equal(loomManifest.name, 'LoomController');
        assert.equal((await state.read('LoomController')).enabled, false);
        const loom = require(path.join(loomDir, 'LoomControllerService.js'));
        const skillsRoot = path.join(profile, 'loom-fixture');
        loom.initialize({ skillsRoot, services: { loomManager: {
            sideBrowser: { open: async () => ({ appId: 'fixture', targetId: 'fixture-tab', title: 'Fixture', url: 'about:blank' }) },
        } } });
        try {
            const response = await loom.processToolCall({ command: 'OpenVCPChatBrowser', url: 'about:blank' });
            assert.equal(response.details.targetId, 'fixture-tab');
            assert.ok(response.content.some(row => row.text?.includes('浏览器操作指南')));
        } finally { loom._test.resetForTests(); }

        await state.update('PluginSourceViewer', { enabled: true });
        await manager.loadPlugins({ pluginState: state });
        const source = async name => {
            const result = JSON.parse(await manager.processToolCall('PluginSourceViewer', { targettool: name }));
            assert.equal(result.status, 'success', result.error);
            return result.result;
        };
        assert.equal((await source('LoomController')).details.found, false);
        await state.update('LoomController', { enabled: true });
        await state.update(folder, { enabled: false });
        await manager.loadPlugins({ pluginState: state });
        const enabledSource = await source('LoomController');
        assert.equal(enabledSource.details.found, true);
        assert.match(enabledSource.details.manifestPath, /plugin-manifest\.json\.block$/);
        assert.equal((await source(folder)).details.found, false);
        console.log('Packaged PluginSourceViewer follows the selected Profile activation state.');
        return;
    }

    assert.ok(!profile && !phase);
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-packed-plugins-'));
    try {
        for (const test of ['prepare', 'enable', 'execute']) {
            const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
            if (test === 'execute') delete env.ELECTRON_RUN_AS_NODE;
            execFileSync(process.execPath, [__filename, archive, directory, test], {
                env, stdio: 'inherit', timeout: 25000,
            });
        }
    } finally { await fs.rm(directory, { force: true, recursive: true }); }
}

const [archive, ...args] = process.argv.slice(2);
assert.ok(archive, 'Provide an actual packaged app.asar');
const execution = [path.resolve(archive), ...args];
if (args[1] === 'execute') {
    const { app } = require('electron');
    app.setPath('userData', path.resolve(args[0]));
    app.whenReady().then(() => run(execution)).then(
        () => app.exit(0), error => { console.error(error); app.exit(1); },
    );
} else {
    run(execution).catch(error => { console.error(error); process.exitCode = 1; });
}
