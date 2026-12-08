'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, mkdir, readFile, rm } = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');

const root = path.resolve(__dirname, '..');

test('DailyNotePanel waits for the native mutation coordinator before writing a diary', { timeout: 5000 }, async t => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'r2-daily-note-panel-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, 'Fixture'));
    const file = path.join(dir, 'Fixture', 'example.md');
    const panel = require('../Plugin/DailyNotePanel');
    assert.throws(() => panel.registerRoutes(express(), express.Router(), {}, root), /mutation coordinator/);
    const { promise: entered, resolve: signalEntered } = Promise.withResolvers();
    const { promise: proceed, resolve: release } = Promise.withResolvers();
    const knowledgeBaseManager = {
        async runExternalFileMutation(owner, operation, options) {
            assert.equal(this, knowledgeBaseManager);
            assert.match(owner, /^日记Admin:/);
            assert.equal(options.waitForIndex, false);
            signalEntered();
            await proceed;
            return operation();
        },
    };
    const manifest = require('node:fs').readFileSync(path.join(root, 'Plugin/DailyNotePanel/plugin-manifest.json.block'), 'utf8');
    const { createDefaultDependencyBridgeRegistry } = require('../modules/pluginBridgeRegistry');
    const dependencies = await createDefaultDependencyBridgeRegistry().buildDependencies(
        JSON.parse(manifest), {}, { vectorDBManager: knowledgeBaseManager },
    );
    panel.initialize({}, dependencies);
    const app = express();
    app.use(express.json());
    const previous = process.env.KNOWLEDGEBASE_ROOT_PATH;
    try {
        process.env.KNOWLEDGEBASE_ROOT_PATH = dir;
        panel.registerRoutes(app, express.Router(), {}, root);
    } finally {
        if (previous === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = previous;
    }
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
        release();
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    });
    const saving = fetch(`http://127.0.0.1:${server.address().port}/AdminPanel/dailynote_api/note/Fixture/example.md`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'closeout fixture' }),
    });
    await Promise.race([entered, saving.then(response => assert.fail('Write bypassed coordinator: HTTP ' + response.status))]);
    await assert.rejects(readFile(file), { code: 'ENOENT' });
    release();
    assert.equal((await saving).status, 200);
    assert.equal(await readFile(file, 'utf8'), 'closeout fixture');
});

test('Everything uses the port delivered by managed plugin configuration', async t => {
    const server = http.createServer((req, res) => {
        assert.equal(new URL(req.url, 'http://127.0.0.1').searchParams.get('s'), 'fixture-report');
        res.end(JSON.stringify({ totalResults: 1, results: [{ path: '/fixture', name: 'fixture-report.md' }] }));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const pluginDir = path.join(root, 'Plugin/VCPEverything');
    const manifest = JSON.parse(await readFile(path.join(pluginDir, 'plugin-manifest.json.block'), 'utf8'));
    const port = server.address().port;
    const nativeState = require('../modules/nativePluginState');
    const configText = 'EVERYTHING_PORT=' + port;
    assert.equal(nativeState.validConfig(configText, manifest), true);
    const manager = require('../Plugin');
    t.after(async () => {
        manager.toolApprovalManager.shutdown();
        await manager.shutdownAllPlugins();
    });
    const configured = { ...manifest, basePath: pluginDir, pluginSpecificEnvConfig: nativeState.parseConfig(configText, manifest) };
    const config = manager._getPluginConfig(configured);
    assert.equal(config.EVERYTHING_PORT, port);
    const child = spawn(process.execPath, [path.join(pluginDir, 'local-search-controller.js')], {
        cwd: pluginDir, env: manager._buildPluginProcessEnv(configured, config), timeout: 5000,
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stdin.end(JSON.stringify({ query: 'fixture-report' }));
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    const result = JSON.parse(stdout);
    assert.equal(result.status, 'success');
    assert.deepEqual(result.result.results, [path.join('/fixture', 'fixture-report.md')]);
});
