'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');
const electron = require('electron');

function run(root, mode, profile) {
    const state = path.join(root, mode);
    const journal = path.join(root, `${mode}-children.ndjson`);
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(VCP|NS_|ELECTRON_RUN_AS_NODE)/i.test(name)));
    const child = spawn(electron, [
        '--disable-gpu', path.join(__dirname, 'helpers/startup-electron-fixture.cjs')
    ], { env: { ...env,
        VCPCHAT_APP_DATA_DIR: profile,
        VCPCHAT_STATE_DIR: state,
        VCPCHAT_BOOTSTRAP_OPERATION_ID: mode,
        // A missing optional Chrome bridge must never prevent the chat window from starting.
        ...(mode === 'restart' && process.platform === 'darwin' && {
            VCPCHAT_BROWSER_BRIDGE_DIR: path.join(root, 'absent-optional-bridge')
        }),
        STARTUP_TEST_MODE: mode,
        STARTUP_TEST_NODE: process.execPath,
        STARTUP_TEST_JOURNAL: journal,
    } });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            reject(Error(`Electron did not exit for ${mode}\n${output}`));
        }, 55_000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('close', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal, pid: child.pid, state, journal, output, ready: path.join(state, `ready-${mode}.json`) });
        });
    });
}

async function assertResourcesReleased(result, expectedChildren) {
    const rows = await fs.readFile(result.journal, 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
    });
    const children = rows.trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.deepEqual(children.map(child => child.kind).sort(), expectedChildren, result.output);
    for (const { pid, port } of children) {
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
        await new Promise((resolve, reject) => {
            const server = net.createServer();
            server.once('error', reject);
            server.listen(port, '127.0.0.1', () => server.close(resolve));
        });
    }
    console.log(JSON.stringify({ exitCode: result.code, mainPid: result.pid, released: children }));
}

test('quit during startup releases resources without publishing ready or fatal', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-early-quit-')));
    try {
        const profile = path.join(root, 'profile');
        await fs.mkdir(profile);
        await fs.writeFile(path.join(profile, 'settings.json'), JSON.stringify({
            ChatDataServiceEnabled: false, enableDistributedServer: false,
            enableVcpNotifications: false, useRustAssistant: false,
        }));
        const mode = 'quit-during-startup';
        const result = await run(root, mode, profile);
        assert.equal(result.code, 0, result.output);
        assert.match(result.output, /Startup cancelled by quit request/);
        assert.match(result.output, /fixture startup operation completed/);
        assert.doesNotMatch(result.output, /Desktop startup failed|UnhandledPromiseRejection|APPLICATION_BUSY/);
        await assert.rejects(fs.stat(result.ready), { code: 'ENOENT' });
        await assert.rejects(fs.stat(path.join(result.state, 'diagnostics', 'fatal-'+mode+'.json')), { code: 'ENOENT' });
        await assertResourcesReleased(result, ['audio']);
    } finally {
        await fs.rm(root, { recursive:true, force:true, maxRetries:4 });
    }
});

const cases = [
    ['profile-file', 'ENOTDIR', []],
    ['data-directory', 'EEXIST', []],
    ['cds-failure', 'EARLY_EXIT', ['audio', 'cds']],
    ['cds-timeout', 'STARTUP_TIMEOUT', ['audio', 'cds']],
    ['window-failure', 'injected window construction failure', ['audio']],
    ['ready-failure', 'ready-ready-failure.json', ['audio']],
    ['cleanup-failure', 'ready-cleanup-failure.json', ['audio']],
];

for (const [mode, cause, children] of cases) {
    test(`Electron startup contract: ${mode} and clean restart`, async () => {
        const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-startup-')));
        try {
            const profile = path.join(root, 'profile');
            await fs.mkdir(path.join(profile, 'UserData'), { recursive: true });
            const history = path.join(profile, 'UserData', 'history.json');
            const identity = path.join(profile, 'fixture-device-identity');
            const settings = path.join(profile, 'settings.json');
            const settingsValue = JSON.stringify({
                ChatDataServiceEnabled: mode.startsWith('cds-'),
                enableDistributedServer: false,
                enableVcpNotifications: false,
                useRustAssistant: false,
            });
            await fs.writeFile(history, '[]\n');
            await fs.writeFile(identity, 'synthetic-device\n');
            await fs.writeFile(settings, settingsValue);
            const file = path.join(root, 'profile-is-a-file');
            if (mode === 'profile-file') await fs.writeFile(file, 'keep\n');
            const cache = path.join(profile, 'MusicCoverCache');
            if (mode === 'data-directory') await fs.writeFile(cache, 'keep\n');
            const obstructedReady = ['ready-failure', 'cleanup-failure'].includes(mode);
            if (obstructedReady) await fs.mkdir(path.join(root, mode, `ready-${mode}.json`), { recursive: true });

            const failure = await run(root, mode, mode === 'profile-file' ? file : profile);
            assert.equal(failure.signal, null, failure.output);
            assert.equal(failure.code, 1, failure.output);
            assert.throws(() => process.kill(failure.pid, 0), { code: 'ESRCH' });
            assert.doesNotMatch(failure.output, /UnhandledPromiseRejection/);
            const fatal = JSON.parse(await fs.readFile(path.join(failure.state, 'diagnostics', `fatal-${mode}.json`)));
            assert.equal(fatal.operationId, mode);
            assert.match(`${fatal.code} ${fatal.message}`, new RegExp(cause.replaceAll('.', '\\.')));
            console.log(JSON.stringify({ mode, code: fatal.code, message: fatal.message }));
            if (obstructedReady) assert((await fs.stat(failure.ready)).isDirectory());
            else await assert.rejects(fs.stat(failure.ready), { code: 'ENOENT' });
            assert(!(await fs.readdir(failure.state)).some(name => name.includes('.tmp-')));
            if (mode === 'cleanup-failure') {
                assert.equal(failure.output.match(/fixture chart cleanup called/g)?.length, 1);
                assert.match(failure.output, /Startup cleanup failed \(chart service\).*injected cleanup failure/);
            }
            await assertResourcesReleased(failure, children);
            assert.equal(await fs.readFile(history, 'utf8'), '[]\n');
            assert.equal(await fs.readFile(identity, 'utf8'), 'synthetic-device\n');
            assert.equal(await fs.readFile(settings, 'utf8'), settingsValue);
            if (mode === 'profile-file') assert.equal(await fs.readFile(file, 'utf8'), 'keep\n');
            if (mode === 'data-directory') {
                assert.equal(await fs.readFile(cache, 'utf8'), 'keep\n');
                await fs.rename(cache, path.join(root, 'cache-blocker'));
            }

            await fs.writeFile(settings, settingsValue.replace('"ChatDataServiceEnabled":true', '"ChatDataServiceEnabled":false'));
            const restart = await run(root, 'restart', profile);
            assert.equal(restart.code, 0, restart.output);
            assert.equal(restart.signal, null);
            if (process.platform === 'darwin') assert.match(restart.output, /BROWSER_SHARE_UNAVAILABLE/);
            assert.throws(() => process.kill(restart.pid, 0), { code: 'ESRCH' });
            const ready = JSON.parse(await fs.readFile(restart.ready, 'utf8'));
            assert.equal(ready.pid, restart.pid);
            assert.equal(ready.operationId, 'restart');
            assert.deepEqual(ready.checks, { mainWindow: 'visible', preload: 'ready', renderer: 'ready' });
            await assertResourcesReleased(restart, ['audio']);
            assert.equal(await fs.readFile(history, 'utf8'), '[]\n');
            assert.equal(await fs.readFile(identity, 'utf8'), 'synthetic-device\n');
        } finally {
            await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
        }
    });
}
