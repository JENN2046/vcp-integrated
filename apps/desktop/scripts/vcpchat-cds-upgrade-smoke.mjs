import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findPackagedExecutable, waitForReady } from './vcpchat-packed-smoke.mjs';

const [previousDist, candidateDist] = process.argv.slice(2);
assert(previousDist && candidateDist, 'Pass the unpacked previous and candidate release roots');
const previous = findPackagedExecutable(path.resolve(previousDist));
const candidate = findPackagedExecutable(path.resolve(candidateDist));
assert(previous && candidate && previous !== candidate, 'Two distinct desktop executables are required');

// Windows runners can expose TEMP through a DOS 8.3 alias. Use the native
// spelling so the fixture exercises the exact physical History root.
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-cds-upgrade-')));
const profile = path.join(root, 'profile');
const oldStorage = path.join(profile, 'databases');
const storage = path.join(profile, '.vcp-cds');
const lockName = 'chat_data_service.lock';
const markerName = 'startup-preservation-fixture';
const dbName = 'chat_data.sqlite3';
const owned = new Set();

function start(binary, args, env) {
    const proc = spawn(binary, args, { cwd: path.dirname(binary), env, windowsHide: true });
    const logs = { output: '' };
    for (const stream of [proc.stdout, proc.stderr]) {
        stream.on('data', bytes => { logs.output += bytes; });
    }
    owned.add(proc);
    const closed = new Promise(resolve => {
        proc.once('error', error => {
            logs.error = error.code;
        });
        proc.once('close', (code, signal) => {
            owned.delete(proc);
            resolve({ code, signal, error: logs.error });
        });
    });
    proc.stdin.on('error', () => {});
    return { proc, closed, logs };
}

async function within(name, promise, ms = 15_000) {
    const timer = new AbortController();
    try {
        return await Promise.race([promise, delay(ms, null, { signal: timer.signal }).then(() => {
            throw Error(`${name} timed out`);
        })]);
    } finally {
        timer.abort();
    }
}

async function until(name, observe) {
    return within(name, (async () => {
        for (let attempt = 0; attempt < 300; attempt++) {
            const value = await observe();
            if (value) return value;
            await delay(50);
        }
        throw Error(`${name} missing`);
    })());
}

function resources(binary) {
    return process.platform === 'darwin'
        ? path.resolve(binary, '../../Resources')
        : path.join(path.dirname(binary), 'resources');
}

const previousResources = resources(previous);
const previousManifest = JSON.parse(fs.readFileSync(path.join(previousResources, 'vcp-runtime-closure.json')));
const previousCds = path.join(previousResources, 'app.asar.unpacked', previousManifest.rustRuntime);
const scopedEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(PATH|HOME|USERPROFILE|USERNAME|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS)$/i.test(key)));

function desktop(binary, operationId, blocked = false) {
    const stateRoot = path.join(root, operationId);
    fs.mkdirSync(stateRoot);
    const readyFile = path.join(stateRoot, `ready-${operationId}.json`);
    if (blocked) fs.mkdirSync(readyFile);
    const run = start(binary, ['--disable-gpu', '--remote-debugging-port=0'], {
        ...scopedEnv, VCPCHAT_APP_DATA_DIR: profile, VCPCHAT_STATE_DIR: stateRoot,
        VCPCHAT_BOOTSTRAP_OPERATION_ID: operationId, VCPCHAT_E2E_TEST: '1',
    });
    return { ...run, stateRoot, operationId, readyFile };
}

async function evaluate(win, expression) {
    const endpoint = await until('DevTools endpoint', () =>
        /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(win.logs.output)?.[1]);
    const target = await until('main Renderer target', async () => {
        const tabs = await fetch(`http://127.0.0.1:${endpoint}/json/list`).then(response => response.json());
        return tabs.find(tab => /\/main\.html$/.test(tab.url))?.webSocketDebuggerUrl;
    });
    const socket = new WebSocket(target);
    try {
        return await within('Renderer evaluation', new Promise((resolve, reject) => {
            socket.addEventListener('error', reject, { once: true });
            socket.addEventListener('open', () => socket.send(JSON.stringify({
                id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true }
            })), { once: true });
            socket.addEventListener('message', event => {
                const reply = JSON.parse(event.data);
                if (reply.id !== 1) return;
                if (reply.error || reply.result.exceptionDetails) reject(Error('Renderer evaluation failed'));
                else resolve(reply.result.result.value);
            });
        }));
    } finally {
        socket.close();
    }
}

function pidAt(directory) {
    try { return JSON.parse(fs.readFileSync(path.join(directory, lockName))).pid; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function liveLockAt(directory) {
    try {
        const pid = pidAt(directory);
        return pid ? { pid } : null;
    } catch (error) {
        // NTFS enforces the native lock on reads. Read its PID after the
        // owning desktop closes, when the file must be available again.
        if (process.platform === 'win32' && error.code === 'EBUSY') return { locked: true };
        throw error;
    }
}

function confirmStopped(pid) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0, 'An owned CDS PID must be identified');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

async function normal(binary, operation, directory, setBrowserMarker = false) {
    const win = desktop(binary, operation);
    await waitForReady({ ...win, child: win.proc, timeoutMs: 40_000 });
    const liveLock = directory === storage
        ? await until('native CDS lock', () => liveLockAt(directory))
        : liveLockAt(directory);
    assert.equal(await evaluate(win, setBrowserMarker
        ? "localStorage.setItem('cds-upgrade-smoke', 'retained'); localStorage.getItem('cds-upgrade-smoke')"
        : "localStorage.getItem('cds-upgrade-smoke')"), 'retained');
    await evaluate(win, 'setTimeout(() => window.electronAPI.closeApp(), 100); true');
    const result = await within(operation, win.closed);
    assert.deepEqual(result, { code: 0, signal: null, error: undefined });
    const pid = liveLock?.pid ?? pidAt(directory);
    if (directory === storage || pid) confirmStopped(pid);
    console.log(JSON.stringify({ operation, ready: true, exit: result.code, cdsPid: pid ?? null,
        lockedDuringStartup: liveLock?.locked ?? false }));
}

async function fail(operation, blocked) {
    const win = desktop(candidate, operation, blocked);
    const result = await within(operation, win.closed, 40_000);
    assert.deepEqual(result, { code: 1, signal: null, error: undefined });
    assert.equal(fs.lstatSync(win.readyFile, { throwIfNoEntry: false })?.isFile() ?? false, false);
    const fatal = JSON.parse(fs.readFileSync(path.join(win.stateRoot, 'diagnostics', `fatal-${operation}.json`)));
    assert.equal(fatal.operationId, operation);
    if (blocked) {
        const actualRoot = await fs.promises.realpath(path.join(profile, 'Agents'));
        assert(fatal.message.includes(path.basename(win.readyFile)),
            `${fatal.message} (expected History root ${path.join(profile, 'Agents')}, realpath ${actualRoot})`);
        confirmStopped(pidAt(storage));
    } else {
        assert.match(fatal.message, /CDS_LEGACY_WRITER_ACTIVE/);
    }
    console.log(JSON.stringify({ operation, ready: false, exit: result.code }));
}

async function oldWriter() {
    const run = start(previousCds, ['--app-data', profile, '--port', '0',
        '--notify-enabled', 'false', '--tantivy-enabled', 'false'], {
        ...scopedEnv, VCP_CDS_MANAGED_PARENT_PIPE: '1'
    });
    await until('previous native CDS', () => run.logs.output.includes('"type":"ready"'));
    const lock = liveLockAt(oldStorage);
    assert(lock?.pid === run.proc.pid || lock?.locked);
    return async () => {
        run.proc.stdin.end();
        assert.deepEqual(await within('previous CDS shutdown', run.closed), { code: 0, signal: null, error: undefined });
        assert.equal(pidAt(oldStorage), run.proc.pid);
        confirmStopped(run.proc.pid);
    };
}

try {
    fs.mkdirSync(profile);
    assert.equal(await fs.promises.realpath(profile), profile);
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
        enableDistributedServer: false, enableVcpNotifications: false, useRustAssistant: false
    }));
    const history = path.join(profile, 'UserData', 'history-fixture.json');
    fs.mkdirSync(path.dirname(history));
    fs.writeFileSync(history, '[]\n');
    const identity = path.join(profile, 'device-identity-fixture');
    fs.writeFileSync(identity, 'synthetic identity\n');

    await normal(previous, 'previous-start', oldStorage, true);
    const releaseOldWriter = await oldWriter();
    fs.writeFileSync(path.join(oldStorage, markerName), 'original index fixture');
    await fail('busy-legacy-writer-refused', false);
    assert.equal(fs.readFileSync(path.join(oldStorage, markerName), 'utf8'), 'original index fixture');
    await releaseOldWriter();

    await fail('upgrade-ready-write-failure', true);
    assert.equal(fs.existsSync(oldStorage), false);
    assert.equal(fs.readFileSync(path.join(storage, markerName), 'utf8'), 'original index fixture');
    await normal(candidate, 'candidate-restart', storage);

    const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    const beforeRollback = hash(path.join(storage, dbName));
    await normal(previous, 'previous-rollback', oldStorage);
    assert.equal(hash(path.join(storage, dbName)), beforeRollback);

    const releaseRollbackWriter = await oldWriter();
    fs.writeFileSync(path.join(oldStorage, markerName), 'rollback index fixture');
    await releaseRollbackWriter();
    await normal(candidate, 'candidate-reupgrade', storage);
    const archives = fs.readdirSync(profile).filter(name => name.startsWith('.vcp-cds-legacy-'));
    assert.equal(archives.length, 1);
    assert.equal(fs.readFileSync(path.join(profile, archives[0], 'databases', markerName), 'utf8'), 'rollback index fixture');
    assert.equal(fs.readFileSync(path.join(storage, markerName), 'utf8'), 'original index fixture');
    assert.equal(fs.readFileSync(history, 'utf8'), '[]\n');
    assert.equal(fs.readFileSync(identity, 'utf8'), 'synthetic identity\n');
    console.log(JSON.stringify({ result: 'CDS_PROFILE_STORAGE_ROLLBACK_PASS', platform: process.platform, arch: process.arch }));
} finally {
    for (const proc of owned) proc.kill('SIGKILL');
    if (!owned.size) fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
