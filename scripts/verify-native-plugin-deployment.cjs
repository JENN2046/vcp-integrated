'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const path = require('node:path');
const inventory = require('../provenance/native-plugin-deployment.json');

const manifestName = 'plugin-manifest.json';
const nativeAssets = {
    server: {
        'linux-x64': [
            'Plugin/DailyNoteSearcher/DailyNoteSearcher-x86_64-unknown-linux-gnu',
            'Plugin/CodeSearcher/CodeSearcher-x86_64-unknown-linux-gnu',
            'rust-vexus-lite/vexus-lite.linux-x64-gnu.node',
            'AdminPanel-Vue/dist/index.html',
            'Plugin/NativeSync/mobile-dist/index.html',
        ],
    },
    desktop: {
        'linux-x64': [
            'VCPDistributedServer/Plugin/CodeSearcher/CodeSearcher-x86_64-unknown-linux-gnu',
            'VCPDistributedServer/Plugin/ProjectForge/bin/linux-x64/projectforge_indexer',
        ],
        'darwin-arm64': [
            'VCPDistributedServer/Plugin/CodeSearcher/CodeSearcher-aarch64-apple-darwin',
            'VCPDistributedServer/Plugin/ProjectForge/bin/darwin-arm64/projectforge_indexer',
        ],
        'win32-x64': [
            [
                'VCPDistributedServer/Plugin/CodeSearcher/CodeSearcher-x86_64-pc-windows-msvc.exe',
                'VCPDistributedServer/Plugin/CodeSearcher/CodeSearcher-x86_64-pc-windows-gnu.exe',
            ],
            'VCPDistributedServer/Plugin/ProjectForge/bin/win32-x64/projectforge_indexer.exe',
        ],
    },
};

function verifyFiles(app, root, target, read) {
    const failures = [];
    const found = [];
    const { root: pluginRoot, plugins, exclusions, hostEntrypoints = {} } = inventory[app];
    function requireFile(file, reason) {
        const bytes = read(file);
        if (!bytes?.length) failures.push({ file, reason });
        return bytes;
    }

    // Integrated-only additions do not change the pinned upstream inventory.
    const local = app === 'server' ? ['JennShootingOperations', 'JsoPendingOrder'] : [];
    for (const folder of [...plugins, ...local]) {
        if (exclusions[folder]) continue;
        const dir = pluginRoot + '/' + folder + '/';
        const enabled = read(dir + manifestName);
        const blocked = read(dir + manifestName + '.block');
        if (Boolean(enabled) === Boolean(blocked)) {
            failures.push({ file: dir + manifestName, reason: enabled ? 'DUPLICATE_MANIFEST' : 'MISSING_MANIFEST' });
            continue;
        }
        const manifest = JSON.parse(enabled || blocked);
        assert.ok(manifest.name && manifest.pluginType, dir + ' has an invalid native manifest');
        const entry = manifest.entryPoint;
        const command = entry?.command?.match(/^(?:node|python(?:3)?|bash)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
        const scripts = [
            entry?.script,
            command?.[1] || command?.[2] || command?.[3],
            manifest.frontend?.script,
            manifest.frontend?.style,
        ].filter(Boolean);
        for (const script of new Set(scripts)) {
            const relative = path.posix.normalize(script.replaceAll('\\', '/'));
            assert.ok(!path.posix.isAbsolute(relative) && !relative.startsWith('../'), dir + script);
            requireFile(hostEntrypoints[dir + relative] || dir + relative, 'MISSING_ENTRY');
        }
        found.push({ folder, name: manifest.name, enabled: Boolean(enabled), type: manifest.pluginType });
    }
    if (target !== 'source') {
        const assets = nativeAssets[app][target];
        assert.ok(assets, 'Unsupported build target ' + app + '/' + target);
        for (const asset of assets) {
            if (Array.isArray(asset)) {
                if (!asset.some(file => read(file)?.length)) {
                    failures.push({ file: asset.join(' or '), reason: 'MISSING_BUILD_ASSET' });
                }
            } else requireFile(asset, 'MISSING_BUILD_ASSET');
        }
    }
    if (app === 'server') {
        requireFile('Plugin/DailyHot/dist/config.js', 'MISSING_PLUGIN_RESOURCE');
        for (const file of ['ShootingOperationsPackages/JsoAgentAdapter/readState.cjs',
            'modules/nativeConversationTransport.js', 'modules/jsoReadAuthority.js']) {
            requireFile(file, 'MISSING_JSO_READ_DEPENDENCY');
        }
    }
    if (app === 'desktop') {
        for (const asset of [
            'styles/themes/themes雷奥奈达.css',
            'assets/wallpaper/leonida_lanto_keys_light.png',
            'assets/wallpaper/leonida_vice_dusk_dark.png',
        ]) requireFile(asset, 'MISSING_PLUGIN_RESOURCE');
    }
    assert.deepEqual(failures, [], JSON.stringify({ app, root, target, failures }, null, 2));
    return found;
}

function readFrom(root, file) {
    const filename = path.join(root, file);
    try {
        return fs.readFileSync(filename);
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
        throw error;
    }
}

async function verifyDiscovery(app, root, found) {
    if (app === 'server') {
        const { discoverLegacyManifestRecordsFromRoot } = require(path.join(root, 'modules/pluginRootResolver.js'));
        const result = await discoverLegacyManifestRecordsFromRoot({
            rootPath: path.join(root, 'Plugin'), rootId: 'core:verification', source: 'core',
        });
        assert.deepEqual(result.diagnostics, []);
        const discovered = new Map(result.records.map(row => [row.folderName, row]));
        for (const row of found) {
            assert.ok(discovered.has(row.folder), 'Native resolver omitted ' + row.folder);
            assert.equal(discovered.get(row.folder).name, row.name);
            assert.equal(discovered.get(row.folder).enabled, row.enabled);
        }
        return found.length;
    }

    // Electron's Node mode supplies the real ASAR filesystem for the native
    // manager. Suppress static invocation while exercising its discovery path.
    const manager = require(path.join(root, 'VCPDistributedServer/Plugin.js'));
    manager.initializeStaticPlugins = async () => {};
    await manager.loadPlugins();
    const discovered = manager.getAllPluginManifests();
    const expected = found.filter(row => row.enabled && row.type !== 'renderer');
    // Registration must never expose the host path or private environment.
    // Resolve directory provenance against the local registry instead.
    const registered = new Set();
    for (const manifest of discovered) {
        assert.ok(!Object.hasOwn(manifest, 'basePath') && !Object.hasOwn(manifest, 'pluginSpecificEnvConfig'),
            'Distributed registration leaked host data for ' + manifest.name);
        registered.add(manifest.name);
    }
    for (const row of expected) {
        const local = manager.getPlugin(row.name);
        assert.ok(registered.has(row.name) && local && local.name === row.name,
            'Native distributed manager omitted ' + row.folder);
        assert.equal(path.basename(local.basePath), row.folder, 'Unexpected local directory for ' + row.name);
    }
    assert.equal(discovered.length, expected.length, 'Unexpected distributed plugin was registered');
    return expected.length;
}

async function main() {
    const [app, input, target = 'source', option] = process.argv.slice(2);
    if (app === '--upstream') {
        const scope = inventory[input];
        assert.ok(scope && target !== 'source', 'Use --upstream <server|desktop> <git-checkout>');
        const paths = execFileSync('git', [
            '-C', target, 'ls-tree', '-r', '-z', '--name-only', scope.revision, '--', scope.root,
        ], { encoding: 'utf8' }).split('\0');
        const folders = paths.map(file => file.slice(scope.root.length + 1).split('/'))
            .filter(parts => parts.length === 2 && [manifestName, manifestName + '.block'].includes(parts[1]))
            .map(parts => parts[0]);
        assert.deepEqual([...new Set(folders)].sort(), [...scope.plugins].sort());
        console.log('Verified the plugin inventory against ' + scope.revision);
        return;
    }
    assert.ok(inventory[app] && input, 'Usage: verify-native-plugin-deployment.cjs <server|desktop> <app-root> [source|linux-x64|win32-x64|darwin-arm64]');
    assert.ok(!process.env.VCP_NATIVE_PLUGIN_STATE_DIR, 'Use an isolated environment without production plugin state');
    const root = path.resolve(input);
    const read = file => readFrom(root, file);
    const found = verifyFiles(app, root, target, read);
    const requireApp = createRequire(path.join(root, 'package.json'));
    const dependencies = app === 'server' ? ['axios', 'cheerio', 'dotenv', 'node-cache'] : ['dotenv', 'node-schedule'];
    for (const dependency of dependencies) requireApp.resolve(dependency);
    const discovered = await verifyDiscovery(app, root, found);
    if (option === '--negative-tests') {
        assert.equal(app, 'server');
        assert.equal(target, 'linux-x64');
        assert.ok(found.find(row => row.folder === 'KeenableSearch' && !row.enabled),
            'The bundled plugin with optional credentials must pass while disabled and unconfigured');
        for (const [file, reason] of [
            ['Plugin/KeenableSearch/plugin-manifest.json.block', 'MISSING_MANIFEST'],
            ['Plugin/JennShootingOperations/plugin-manifest.json.block', 'MISSING_MANIFEST'],
            ['ShootingOperationsPackages/JsoAgentAdapter/readState.cjs', 'MISSING_JSO_READ_DEPENDENCY'],
            ['Plugin/CodeSearcher/CodeSearcher-x86_64-unknown-linux-gnu', 'MISSING_BUILD_ASSET'],
        ]) {
            fs.renameSync(path.join(root, file), path.join(root, file + '.negative-test'));
            try {
                assert.throws(() => verifyFiles(app, root, target, read), new RegExp(reason));
            } finally {
                fs.renameSync(path.join(root, file + '.negative-test'), path.join(root, file));
            }
        }
        console.log('Missing plugin and missing native asset both rejected');
    } else assert.ok(!option, 'Unknown verification option');
    console.log(JSON.stringify({
        app, target, upstream: inventory[app].revision, expected: found.length,
        files: found.length, disabled: found.filter(row => !row.enabled).length, discovered,
        exclusions: inventory[app].exclusions,
    }, null, 2));
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { verifyFiles };
