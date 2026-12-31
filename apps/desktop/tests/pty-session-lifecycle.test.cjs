'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const impl = require.resolve('../VCPDistributedServer/Plugin/PTYShellExecutor/PTYShellExecutor.impl.js');
const tick = () => new Promise(resolve => setImmediate(resolve));
const posix = process.platform === 'win32' ? test.skip : test;

function fixture(t) {
    const sessions = [];
    const mocks = {
        'node-pty': { spawn() {
            const session = {
                writes: [],
                write(text) { this.writes.push(text); },
                onData(fn) { this.data = fn; },
                onExit(fn) { this.exit = fn; },
                kill() {}
            };
            sessions.push(session);
            return session;
        } },
        '@xterm/headless': { Terminal: class { reset() {} write() {} } },
        electron: {}, chokidar: {},
        './AdminConfirm': {},
        './PluginErrorReporter': class {},
        './ShellThemeBridge': { createShellThemeBridge: () => ({ start: () => ({ dispose() {} }) }) },
        '../../pluginState.cjs': { readPluginConfigSync() {} },
        '../../../modules/ipc/terminalHandlers': { requestTerminalView: async () => {} }
    };
    const load = Module._load;
    const sidebar = require.resolve('../modules/ipc/terminalHandlers');
    const savedSidebar = require.cache[sidebar];
    require.cache[sidebar] = { loaded: true, exports: mocks['../../../modules/ipc/terminalHandlers'] };
    t.after(() => {
        if (savedSidebar) require.cache[sidebar] = savedSidebar;
        else delete require.cache[sidebar];
    });
    const cached = require.cache[impl];
    delete require.cache[impl];
    Module._load = function (name, parent, ...args) {
        if (parent?.filename === impl && Object.hasOwn(mocks, name)) return mocks[name];
        return load.call(this, name, parent, ...args);
    };
    let api;
    try { api = require(impl); }
    finally {
        Module._load = load;
        if (cached) require.cache[impl] = cached;
        else delete require.cache[impl];
    }
    t.after(() => api.cleanup());
    const first = api.ensureMirrorSession(process.execPath);
    return { api, first, sessions };
}

posix('retired PTY cannot feed a new mirror or disconnect its replacement', t => {
    const { api, first } = fixture(t);
    const events = [];
    api.attachMirror({ onData: data => events.push(data), onExit: code => events.push(code) });
    const second = api.restartSession(process.execPath);
    first.data('old');
    second.data('current');
    first.exit({ exitCode: 7 });
    const replay = [];
    api.attachMirror({ onData: data => replay.push(data) });
    assert.deepEqual(events, ['current']);
    assert.deepEqual(replay, ['current']);
    assert.equal(api.writeSessionInput('target'), true);
    assert.deepEqual(second.writes, ['target']);
    second.exit({ exitCode: 0 });
    assert.deepEqual(events, ['current', 0]);
    assert.equal(api.getSessionState().running, false);
});

posix('an exit without a receipt reports uncertainty and cancels queued work', async t => {
    const { api, first, sessions } = fixture(t);
    const call = script => api.processToolCall({ command: 'ExecuteCommand', script });
    const outcomes = [];
    for (const script of ['one','two']) {
        call(script).then(() => outcomes.push('success'), e => outcomes.push(e.message));
    }
    await tick();
    assert.equal(api.getSessionState().queuedTasks, 1);
    first.exit({ exitCode: 0 });
    await tick();
    assert.equal(outcomes.length, 2);
    assert.ok(outcomes.some(s => /未收到完成回执/.test(s)));
    assert.ok(outcomes.some(s => /排队/.test(s)));
    assert.equal(sessions.length, 1);
    assert.equal(first.writes.length, 1);
    assert.equal(api.getSessionState().queuedTasks, 0);
    assert.equal(api.getSessionState().unresolved, true);
    assert.equal(api.listCommandRuns()[0].status, 'unconfirmed');
    assert.throws(() => api.ensureMirrorSession(process.execPath), /未决/);
    await assert.rejects(call('three'), /未决/);
    api.restartSession(process.execPath);
    assert.equal(api.getSessionState().unresolved, false);
});

posix('a receipt already published before the exit wins over shell status', async t => {
    const { api, first } = fixture(t);
    const pending = api._runCommandForTest('fixture');
    pending.catch(() => {});
    const prefix = first.writes[0].match(/^source '(.+)-wrapper\.sh'/)[1];
    const runId = prefix.split('vcp-pty-').pop();
    fs.writeFileSync(prefix + '.log', 'done');
    fs.writeFileSync(prefix + '.json', JSON.stringify({ version: 1, runId, executionState: 'completed',
        nativeExitCode: 0, errorCount: 0, terminatingError: false, truncated: false, durationMs: 3 }));
    first.exit({ exitCode: 7 });
    assert.equal(await pending, 'done');
    assert.equal(api.getSessionState().unresolved, false);
});

posix('an interactive sequence cannot resume after a session switch', async t => {
    const { api, first } = fixture(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const seq = api.processToolCall({ command: 'RunInteractiveSequence',
        command1: 'first', wait2: '50ms', command3: 'last' });
    const result = seq.then(() => 'success', err => err.message);
    await tick();
    assert.deepEqual(first.writes, ['first\r']);
    const next = api.restartSession(process.execPath);
    t.mock.timers.tick(1000);
    assert.match(await result, /会话已切换或退出/);
    assert.deepEqual(first.writes, ['first\r']);
    assert.deepEqual(next.writes, []);
});

posix('malformed receipt followed by exit stays unresolved until reset', async t => {
    const { api, first } = fixture(t);
    const pending = api._runCommandForTest('invalid fixture');
    const prefix = first.writes[0].match(/^source '(.+)-wrapper\.sh'/)[1];
    fs.writeFileSync(prefix + '.json', '{');
    first.exit({ exitCode: 0 });
    await assert.rejects(pending, /回执解析异常/);
    assert.equal(api.getSessionState().unresolved, true);
    assert.equal(api.listCommandRuns()[0].receipt, null);
    assert.equal(api.listCommandRuns()[0].status, 'unconfirmed');
});

posix('an interrupt does not certify completion when the PTY later exits', async t => {
    const { api, first } = fixture(t);
    const pending = api._runCommandForTest('interrupted fixture');
    const rejection = assert.rejects(pending, /Ctrl\+C/);
    await api.processToolCall({ command: 'InterruptCommand' });
    await rejection;
    assert.equal(first.writes.at(-1), '\x03');
    first.exit({ exitCode: 0 });
    assert.equal(api.listCommandRuns()[0].status, 'unconfirmed');
    assert.equal(api.getSessionState().unresolved, true);
});
