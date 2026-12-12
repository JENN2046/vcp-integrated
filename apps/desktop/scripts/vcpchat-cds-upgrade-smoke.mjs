import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { findPackagedExecutable, waitForReady } from './vcpchat-packed-smoke.mjs';

const [previousDist, candidateDist, ...flags] = process.argv.slice(2);
const disabledRollback = flags.includes('--cds-disabled-rollback');
const continuity = disabledRollback || flags.includes('--history-continuity');
const notifyEnabled = !flags.includes('--no-cds-notify');
const interruptAfterArchive = flags.includes('--interrupt-after-archive');
const interruptBeforeReconcile = flags.includes('--interrupt-before-reconcile');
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
const candidateResources = resources(candidate);
const candidateManifest = JSON.parse(fs.readFileSync(path.join(candidateResources, 'vcp-runtime-closure.json')));
const candidateCds = path.join(candidateResources, 'app.asar.unpacked', candidateManifest.rustRuntime);
const scopedEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => /^(PATH|HOME|USERPROFILE|USERNAME|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_[A-Z_]+|DISPLAY|XAUTHORITY|XDG_RUNTIME_DIR|WAYLAND_DISPLAY|DBUS_SESSION_BUS_ADDRESS)$/i.test(key)));

function desktop(binary, operationId, blocked = false) {
    const stateRoot = path.join(root, operationId);
    fs.mkdirSync(stateRoot);
    const readyFile = path.join(stateRoot, `ready-${operationId}.json`);
    if (blocked) fs.mkdirSync(readyFile);
    const debugMain = continuity && (binary === candidate || disabledRollback) ? ['--inspect=127.0.0.1:0'] : [];
    const run = start(binary, ['--disable-gpu', '--remote-debugging-port=0', ...debugMain], {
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
    return withDebugger(target, async send => (await send('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true,
    })).result.value);
}

async function withDebugger(target, use) {
    const socket = new WebSocket(target);
    try {
        await within('Debugger connection', new Promise((resolve, reject) => {
            socket.addEventListener('open', resolve, { once: true });
            socket.addEventListener('error', reject, { once: true });
        }));
        let sequence = 0;
        return await use((method, params) => within(method, new Promise((resolve, reject) => {
            const id = ++sequence;
            const listener = event => {
                const reply = JSON.parse(event.data);
                if (reply.id !== id) return;
                socket.removeEventListener('message', listener);
                if (reply.error || reply.result.exceptionDetails) {
                    reject(Error(reply.error?.message || reply.result.exceptionDetails.text));
                } else resolve(reply.result);
            };
            socket.addEventListener('message', listener);
            socket.send(JSON.stringify({ id, method, params }));
        })));
    } finally {
        socket.close();
    }
}

async function inspectFacades(win, expression) {
    const endpoint = await until('isolated main debugger', () =>
        /Debugger listening on (ws:\/\/127\.0\.0\.1:[^\s]+)/.exec(win.logs.output)?.[1]);
    return withDebugger(endpoint, async send => {
        const prototype = await send('Runtime.evaluate', {
            expression: "process.mainModule.require('./modules/services/chatDataService').ChatDataServiceFacade.prototype",
        });
        const handles = await send('Runtime.queryObjects', { prototypeObjectId: prototype.result.objectId });
        const response = await send('Runtime.callFunctionOn', {
            objectId: handles.objects.objectId,
            functionDeclaration: expression,
            awaitPromise: true, returnByValue: true,
        });
        return response.result.value;
    });
}

async function inspectCds(win, read) {
    return inspectFacades(win, `async function() {
        const active = this.filter(facade => facade.isAvailable);
        if (active.length !== 1) throw Error('Expected exactly one desktop-owned CDS');
        return (${read})(active[0].client);
    }`);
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

async function normal(binary, operation, directory, setBrowserMarker = false, verify) {
    const win = desktop(binary, operation);
    const ready = await waitForReady({ ...win, child: win.proc, timeoutMs: 40_000 });
    const liveLock = directory === storage
        ? await until('native CDS lock', () => liveLockAt(directory))
        : directory && liveLockAt(directory);
    assert.equal(await evaluate(win, setBrowserMarker
        ? "localStorage.setItem('cds-upgrade-smoke', 'retained'); localStorage.getItem('cds-upgrade-smoke')"
        : "localStorage.getItem('cds-upgrade-smoke')"), 'retained');
    await verify?.(win, ready);
    await evaluate(win, 'setTimeout(() => window.electronAPI.closeApp(), 100); true');
    const result = await within(operation, win.closed);
    assert.deepEqual(result, { code: 0, signal: null, error: undefined });
    const pid = liveLock?.pid ?? (directory && pidAt(directory));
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

async function verifyHistoryContinuity() {
    const owner = 'cds-continuity-agent';
    const agentPath = path.join(profile, 'Agents', owner);
    fs.mkdirSync(agentPath, { recursive: true });
    fs.writeFileSync(path.join(agentPath, 'config.json'), JSON.stringify({ id: owner,
        name: 'CDS Continuity', model: 'synthetic-unused', topics: [] }));
    const original = [
        { id: 'stable', role: 'user', content: 'continuityprobe stable', timestamp: 1_790_000_000_001 },
        { id: 'edited', role: 'assistant', content: 'continuityprobe beforeedit', timestamp: 1_790_000_000_002 },
        { id: 'deleted', role: 'user', content: 'continuityprobe removed', timestamp: 1_790_000_000_003 },
    ];
    const changed = [original[0], { ...original[1], content: 'continuityprobe afteredit' },
        { id: 'added', role: 'user', content: 'continuityprobe appended', timestamp: 1_790_000_000_004 }];
    const next = [{ id: 'new-message', role: 'user', content: 'continuityprobe newtopic', timestamp: 1_790_000_000_005 }];
    let firstTopic, secondTopic;

    async function createTopic(win, title) {
        const result = await evaluate(win, `window.electronAPI.createNewTopicForAgent(${JSON.stringify(owner)}, ${JSON.stringify(title)}, false, false)`);
        assert.equal(result.success, true, JSON.stringify(result));
        return result.topicId;
    }
    async function save(win, topic, messages) {
        const result = await evaluate(win, `window.electronAPI.saveChatHistory(${JSON.stringify(owner)}, ${JSON.stringify(topic)}, ${JSON.stringify(messages)})`);
        assert.equal(result.success, true, JSON.stringify(result));
    }
    async function query(win, topics) {
        const requested = topics.map(topicId => ({ ownerType: 'agent', ownerId: owner, topicId }));
        return inspectCds(win, `async client => {
            const mirror = [];
            for await (const frame of client.requestNdjson('POST', '/v3/sync/messages/pull', { topics: ${JSON.stringify(requested)} })) {
                if (frame.kind === 'topic') mirror.push({ topicId: frame.topicId, messages: frame.messages });
            }
            const search = await client.searchMessages({ query: 'continuityprobe', ownerType: 'agent', ownerId: ${JSON.stringify(owner)}, limit: 50 });
            return { mirror,
                hits: search.hits.map(({message}) => ({topicId: message.topicId, id: message.msgId, content: message.contentRaw})) };
        }`);
    }
    const project = entries => entries.flatMap(([topicId, messages]) =>
        messages.map(({ id, content }) => ({ topicId, id, content }))).sort((a, b) => a.id.localeCompare(b.id));
    function startupLog(win) {
        return win.logs.output.split(/\r?\n/).filter(line =>
            line.includes('startup reconcile') || line.includes('startup_reconcile_required'));
    }
    async function settled(win, ready, entries) {
        const expected = project(entries);
        let first, latest;
        const deadline = Date.now() + 6000;
        do {
            latest = await query(win, entries.map(([topic]) => topic));
            const mirror = latest.mirror.every(row => Array.isArray(row.messages))
                ? project(latest.mirror.map(row => [row.topicId, row.messages])) : null;
            const search = latest.hits.toSorted((a, b) => a.id.localeCompare(b.id));
            const matches = JSON.stringify(search) === JSON.stringify(expected) &&
                JSON.stringify(mirror) === JSON.stringify(expected);
            first ??= { sampledAt: new Date().toISOString(), matches };
            if (matches) {
                if (win.operationId === 'continuity-reupgrade-b' && !notifyEnabled) {
                    assert.match(win.logs.output, /"startup_reconcile_required":true/);
                }
                console.log(JSON.stringify({ operation: win.operationId, readyAt: ready.readyAt, first,
                    consistentAt: new Date().toISOString(), notifyEnabled, hits: search, mirror,
                    startup: startupLog(win) }));
                return;
            }
            await delay(100);
        } while (Date.now() < deadline);
        console.error(JSON.stringify({ operation: win.operationId, readyAt: ready.readyAt, first, expected, latest,
            startup: startupLog(win) }));
        throw Error('CDS mirror and search did not converge');
    }
    async function seed(win) {
        firstTopic = await createTopic(win, 'Initial History');
        await save(win, firstTopic, original);
    }
    if (disabledRollback) {
        await normal(candidate, 'continuity-seed-b', storage, true, seed);
    } else {
        await normal(previous, 'continuity-a', oldStorage, true, seed);
    }
    await normal(candidate, 'continuity-b', storage, false,
        (win, ready) => settled(win, ready, [[firstTopic, original]]));

    const beforeRollback = createHash('sha256').update(fs.readFileSync(path.join(storage, dbName))).digest('hex');
    const settingsPath = path.join(profile, 'settings.json');
    const enabledSettings = fs.readFileSync(settingsPath);
    let legacyCreated = false;
    let directoryWatch;
    if (disabledRollback) {
        assert.equal(fs.existsSync(oldStorage), false);
        directoryWatch = fs.watch(profile, (_event, name) => { if (name === 'databases') legacyCreated = true; });
        fs.writeFileSync(settingsPath, JSON.stringify({ ...JSON.parse(enabledSettings), ChatDataServiceEnabled: false }));
    }
    try {
        await normal(previous, 'continuity-rollback-a', disabledRollback ? null : oldStorage, false, async win => {
            await save(win, firstTopic, changed);
            secondTopic = await createTopic(win, 'Topic created during rollback');
            await save(win, secondTopic, next);
            if (disabledRollback) {
                assert.equal(fs.existsSync(oldStorage), false);
                assert.equal(await inspectFacades(win, 'function() { return this.length; }'), 0);
                assert.doesNotMatch(win.logs.output, /\[VCP-CDS\]|VCP-CDS is ready/);
            }
        });
        if (disabledRollback) {
            assert.equal(legacyCreated, false);
            assert.equal(fs.existsSync(oldStorage), false);
            fs.writeFileSync(settingsPath, enabledSettings);
            console.log(JSON.stringify({ operation: 'rollback-with-cds-disabled', noLegacyDirectory: true }));
        } else {
            assert(fs.existsSync(oldStorage), 'The real rollback did not leave its legacy CDS directory');
        }
    } finally {
        directoryWatch?.close();
    }
    assert.equal(createHash('sha256').update(fs.readFileSync(path.join(storage, dbName))).digest('hex'), beforeRollback);
    const archivesBefore = fs.readdirSync(profile).filter(name => name.startsWith('.vcp-cds-legacy-'));
    if (interruptAfterArchive) {
        // Execute only the production preflight, then stop before CDS starts.
        // The real desktop must recover on the next launch with no legacy path.
        const preparation = start(candidateCds, ['--prepare-profile-storage', '--app-data', profile], scopedEnv);
        const outcome = await within('offline archive preparation', preparation.closed);
        assert.equal(outcome.code, 0, preparation.logs.output);
        assert.equal(fs.existsSync(oldStorage), false);
        console.log(JSON.stringify({ operation: 'archive-only-interruption', exit: outcome.code, serviceStarted: false }));
    }
    if (interruptBeforeReconcile) {
        const run = start(candidateCds, ['--app-data', profile, '--port', '0',
            '--notify-enabled', 'false', '--tantivy-enabled', 'false'], {
            ...scopedEnv, VCP_CDS_MANAGED_PARENT_PIPE: '1',
        });
        let killedAfterHandshake = false;
        run.proc.stdout.on('data', () => {
            if (!killedAfterHandshake && run.logs.output.includes('"type":"ready"')) {
                killedAfterHandshake = run.proc.kill('SIGKILL');
            }
        });
        const outcome = await within('interrupted CDS startup', run.closed);
        assert(killedAfterHandshake);
        assert.notEqual(outcome.code, 0);
        assert.match(run.logs.output, /CDS settings continuity changed; startup reconcile required/);
        assert.doesNotMatch(run.logs.output, /background startup reconcile completed/);
        confirmStopped(run.proc.pid);
        console.log(JSON.stringify({ operation: 'interrupted-before-reconcile', ...outcome }));
    }
    await normal(candidate, 'continuity-reupgrade-b', storage, false,
        (win, ready) => settled(win, ready, [[firstTopic, changed], [secondTopic, next]]));
    assert.equal(fs.readdirSync(profile).filter(name => name.startsWith('.vcp-cds-legacy-')).length,
        archivesBefore.length + (disabledRollback ? 0 : 1));
    if (!notifyEnabled) {
        await normal(candidate, 'continuity-clean-restart', storage, false, async (win, ready) => {
            await settled(win, ready, [[firstTopic, changed], [secondTopic, next]]);
            assert.match(win.logs.output, /startup reconcile skipped; durable mirror is clean/);
        });
    }
    for (const [topicId, expected] of [[firstTopic, changed], [secondTopic, next]]) {
        const saved = JSON.parse(fs.readFileSync(path.join(profile, 'UserData', owner, 'topics', topicId, 'history.json')));
        assert.deepEqual(project([[topicId, saved]]), project([[topicId, expected]]));
    }
}

try {
    fs.mkdirSync(profile);
    assert.equal(await fs.promises.realpath(profile), profile);
    fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({
        enableDistributedServer: false, enableVcpNotifications: false, useRustAssistant: false,
        ChatDataServiceNotifyEnabled: notifyEnabled
    }));
    const history = path.join(profile, 'UserData', 'history-fixture.json');
    fs.mkdirSync(path.dirname(history));
    fs.writeFileSync(history, '[]\n');
    const identity = path.join(profile, 'device-identity-fixture');
    fs.writeFileSync(identity, 'synthetic identity\n');

    if (continuity) {
        await verifyHistoryContinuity();
    } else {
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
    }
    assert.equal(fs.readFileSync(history, 'utf8'), '[]\n');
    assert.equal(fs.readFileSync(identity, 'utf8'), 'synthetic identity\n');
    console.log(JSON.stringify({
        result: continuity ? 'CDS_HISTORY_CONTINUITY_PASS' : 'CDS_PROFILE_STORAGE_ROLLBACK_PASS',
        platform: process.platform, arch: process.arch, disabledRollback,
    }));
} finally {
    for (const proc of owned) proc.kill('SIGKILL');
    if (!owned.size) fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
}
