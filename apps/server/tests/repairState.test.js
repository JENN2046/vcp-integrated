'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFile } = require('node:child_process');
const root = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'plugin-state-'));
const previous = process.env.VCP_PLUGIN_DATA_DIR;
process.env.VCP_PLUGIN_DATA_DIR = root;
test.after(async () => {
    if (previous === undefined) delete process.env.VCP_PLUGIN_DATA_DIR;
    else process.env.VCP_PLUGIN_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
});

function run(file, input, env = {}) {
    return new Promise((resolve, reject) => {
        const child = execFile(process.execPath, [path.join(__dirname, '../Plugin', file + '.js')], {
            env: { HOME: root, TMPDIR: root, VCP_PLUGIN_DATA_DIR: root, ...env },
            timeout: 10000
        }, (err, stdout) => err ? reject(err) : resolve(stdout));
        child.stdin.end(JSON.stringify(input));
    });
}

test('B01 durable configuration, scheduler ownership, conflict and damaged file', async t => {
    const mod = require('../Plugin/VCPTaskAssistant/vcp-task-assistant');
    const aa = require('../Plugin/AgentAssistant/AgentAssistant');
    const dispatch = t.mock.method(aa, 'processToolCall', async () => ({ status: 'success' }));
    const dir = path.join(root, 'VCPTaskAssistant');
    const file = path.join(dir, 'task-center-data.json');
    const task = { id: 'one', name: 'one', agents: ['Synthetic'], type: 'custom_prompt',
        schedule: { mode: 'interval' }, payload: { promptTemplate: 'test' } };
    const config = { globalEnabled: true, tasks: [task], settings: { maxHistory: 127 } };
    t.after(async () => { await fs.chmod(dir, 0o700); await mod.shutdown(); });
    await mod.initialize({});
    await mod.processToolCall({ command: 'saveConfig', config });
    await mod.shutdown();
    await mod.initialize({});
    assert.equal(mod.getConfig().config.settings.maxHistory, 127);
    assert.equal(mod.getStatus().activeTimerCount, 1);
    const restarted = require('node:child_process').execFileSync(process.execPath, ['-e', `
        const tasks = require('./Plugin/VCPTaskAssistant/vcp-task-assistant');
        tasks.initialize({}).then(async () => {
            require('node:assert/strict').equal(tasks.getConfig().config.settings.maxHistory, 127);
            await tasks.shutdown();
        });
    `], { cwd: path.join(__dirname, '..'), env: { HOME: root, TMPDIR: root, VCP_PLUGIN_DATA_DIR: root } });
    assert.match(String(restarted), /初始化完成/);
    const original = await fs.readFile(file, 'utf8');
    const write = fs.writeFile;
    const faultWrite = t.mock.method(fs, 'writeFile', async (target, ...rest) => {
        if (target.startsWith(file + '.') && !target.startsWith(file + '.bak')) {
            throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' });
        }
        return write(target, ...rest);
    });
    await assert.rejects(mod.updateTask('one', { name: 'not-saved' }), /ENOSPC/);
    faultWrite.mock.restore();
    assert.equal(mod.getStatus().tasks[0].name, 'one');
    assert.equal(await fs.readFile(file, 'utf8'), original);
    await fs.chmod(dir, 0o500);
    await assert.rejects(mod.deleteTask('one'), /EACCES/);
    await assert.rejects(mod.triggerTask('one'), /EACCES/);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.equal(mod.getStatus().activeTimerCount, 1);
    assert.equal(await fs.readFile(file, 'utf8'), original);
    await fs.chmod(dir, 0o700);
    await fs.writeFile(file, original + ' ');
    await assert.rejects(mod.deleteTask('one'), /冲突/);
    await mod.initialize({});
    const scheduler = require('node-schedule');
    const fault = t.mock.method(scheduler, 'scheduleJob', () => null);
    await assert.rejects(mod.updateTask('one', { name: 'new' }), /已保存、未激活/);
    assert.equal(mod.getStatus().activation, 'saved-inactive');
    assert.equal(mod.getStatus().activeTimerCount, 0);
    fault.mock.restore();
    await mod.initialize({});
    assert.equal(mod.getStatus().tasks[0].name, 'new');
    assert.equal(mod.getStatus().activeTimerCount, 1);
    await Promise.allSettled([mod.triggerTask('one'), mod.triggerTask('one')]);
    assert.equal(dispatch.mock.callCount(), 1);
    assert.equal(mod.getStatus().history.length, 1);
    const once = { mode: 'once', runAt: new Date(Date.now() + 800).toISOString() };
    await mod.updateTask('one', { schedule: once });
    await mod.initialize({});
    await new Promise(resolve => setTimeout(resolve, 1200));
    assert.equal(dispatch.mock.callCount(), 2);
    await mod.initialize({});
    assert.equal(mod.getStatus().activeTimerCount, 0);
    const pending = mod.getConfig().config;
    pending.tasks[0].runtime.running = true;
    await fs.writeFile(file, JSON.stringify(pending));
    await mod.initialize({});
    await assert.rejects(mod.triggerTask('one'), /待核/);
    assert.deepEqual(mod.getStatus().pendingReview, ['one']);
    await fs.writeFile(file, '{');
    await mod.initialize({});
    await assert.rejects(mod.updateConfig(config), /存储不可用/);
    assert.equal(await fs.readFile(file, 'utf8'), '{');
});

test('B02 stdio writers and briefing with admin readback', async t => {
    const invoke = async request => JSON.parse(await run('ScheduleManager/ScheduleManager', request));
    const add = time => invoke({ command: 'AddSchedule', time, content: 'demo' });
    for (const bad of ['2025-02-29 12:00', '2030-04-31', '2029-01-01 24:55']) {
        assert.match((await add(bad)).error, /有效日程/);
    }
    assert.match((await invoke({ command: 'AddSchedule', time: '2099-01-01', content: ' ' })).error, /非空/);
    await add('2000-01-01');
    const app = require('express')();
    app.use(require('express').json());
    app.use(require('../routes/admin/schedules')({}));
    const url = await serve(t, app) + '/schedules';
    const invalid = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ time: '2100-02-29T01:02', content: 'bad date' }) });
    assert.equal(invalid.status, 400);
    const results = await Promise.all([
        ...Array.from({ length: 8 }, () => add('2099-12-01')),
        run('ScheduleBriefing/ScheduleBriefing', {})
    ]);
    const store = require('../Plugin/ScheduleManager/store');
    assert.equal((await store.read()).length, 8);
    assert.equal((await (await fetch(url)).json()).length, 8);
    const id = results[0].result.split('ID: ')[1];
    assert.ok((await invoke({ command: 'ListSchedules' })).result.includes(id));
    assert.equal((await invoke({ command: 'DeleteSchedule', id })).status, 'success');
    assert.equal((await store.read()).length, 7);
    await fs.chmod(path.join(root, 'ScheduleManager'), 0o500);
    assert.match((await add('2099-01-01')).error, /存储失败.*EACCES/);
    await fs.chmod(path.join(root, 'ScheduleManager'), 0o700);
    assert.equal((await store.read()).length, 7);
});

test('B03 static refresh, locate, edit permissions and immutable prior generation', async () => {
    const project = path.join(root, 'sample');
    await fs.mkdir(project);
    const env = { PLACEHOLDER_SCAN_ROOT: project };
    const file = path.join(project, 'config.env');
    await fs.writeFile(file, 'VarSample=sample\n');
    const query = async (command, extra = {}) => JSON.parse(await run(
        'PlaceholderExplorerCommand/PlaceholderExplorerCommand',
        { command, placeholder: 'VarSample', newValue: 'updated' }, { ...env, ...extra }));
    const refresh = () => run('PlaceholderExplorer/PlaceholderExplorer', {}, env);
    const first = await query('Locate');
    assert.equal(first.status, 'success', first.error);
    await Promise.all([refresh(), query('Locate'), query('CheckDeadLinks')]);
    assert.match((await query('Edit')).error, /未授权/);
    assert.equal(await fs.readFile(file, 'utf8'), 'VarSample=sample\n');
    const edit = await query('Edit', { PLACEHOLDER_ALLOW_EDIT: 'true' });
    assert.equal(edit.status, 'success', edit.error);
    assert.match(await fs.readFile(file, 'utf8'), /updated/);
    const current = await query('Locate');
    assert.notEqual(current.result.generatedAt, first.result.generatedAt);
    const dir = path.join(root, 'PlaceholderExplorer/generated');
    await fs.chmod(dir, 0o500);
    assert.match((await query('Scan')).error, /EACCES.*沿用索引/);
    assert.equal((await query('Locate')).result.generatedAt, current.result.generatedAt);
    await fs.chmod(dir, 0o700);
});

async function serve(t, app) {
    const server = app.listen(0, '127.0.0.1');
    await require('node:events').once(server, 'listening');
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
}

test('B04 real SQLite, loopback translator, admin readback, disabled cache', async t => {
    const image = require('../Plugin/ImageProcessor/image-processor');
    const express = require('express');
    const app = express();
    const url = await serve(t, app);
    const config = { API_Key: 'synthetic', API_URL: url, MultiModalModel: 'synthetic', MultiModalPrompt: 'describe' };
    const old = Object.fromEntries(Object.keys(config).map(k => [k, process.env[k]]));
    Object.assign(process.env, config);
    t.after(async () => {
        await image.shutdown();
        for (const [k, v] of Object.entries(old)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });
    app.use(express.json());
    app.use(require('../routes/admin/cache')({}));
    const media = 'data:image/png;base64,QUJD';
    const calls = [];
    const arrived = Promise.withResolvers();
    const release = Promise.withResolvers();
    app.post('/v1/chat/completions', async (req, res) => {
        calls.push(req.body.messages[0].content[1].image_url.url);
        if (calls.length === 3) {
            arrived.resolve();
            await release.promise;
        }
        res.json({ choices: [{ message: { content: 'Synthetic media with sufficient descriptive content, description number ' + calls.length } }] });
    });
    const translate = () => image.processMessages([{ role: 'user', content: [{ type: 'image_url', image_url: { url: media } }] }]);
    await image.initialize(config);
    assert.match(JSON.stringify(await translate()), /description number 1/);
    await image.shutdown();
    await image.initialize(config);
    assert.match(JSON.stringify(await translate()), /description number 1/);
    assert.deepEqual(calls, [media]);
    const read = async () => (await fetch(url + '/multimodal-cache')).json();
    const { total, items } = await read();
    assert.equal(total, 1);
    assert.equal(items[0].base64, media);
    const response = await fetch(url + '/multimodal-cache/reidentify', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ hash: items[0].hash })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(calls, [media, media]);
    assert.match((await read()).items[0].description, /number 2/);
    const post = (route, fields) => fetch(url + '/multimodal-cache/' + route, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hash: items[0].hash, ...fields })
    });
    const inflight = post('reidentify');
    await arrived.promise;
    assert.equal((await post('update', { description: 'manual correction' })).status, 200);
    release.resolve();
    assert.equal((await inflight).status, 409);
    assert.equal((await read()).items[0].description, 'manual correction');
    await image.shutdown();
    const blocked = path.join(root, 'readonly');
    await fs.mkdir(blocked, { mode: 0o500 });
    const logs = t.mock.method(console, 'log', () => {});
    process.env.VCP_PLUGIN_DATA_DIR = blocked;
    try {
        await image.initialize(config);
        assert.match(JSON.stringify(await translate()), /description number 4/);
        assert.ok(!logs.mock.calls.some(call => call.arguments.join(' ').includes('SQLite connected')));
    } finally {
        process.env.VCP_PLUGIN_DATA_DIR = root;
        await fs.chmod(blocked, 0o700);
    }
});

test('B05 mandatory audit failure precedes dispatch, independent shell task state', async t => {
    process.env.AUDIT_LOG_DIR = path.join(root, 'LinuxShellExecutor/logs/audit');
    const shell = require('../Plugin/LinuxShellExecutor/LinuxShellExecutor');
    const executor = await shell.__testing.getExecutor();
    const { taskStore } = shell.__testing;
    const { TaskStore } = require('../Plugin/LinuxShellExecutor/core/TaskStore');
    const audit = process.env.AUDIT_LOG_DIR;
    delete process.env.AUDIT_LOG_DIR;
    t.after(async () => { await fs.chmod(audit, 0o700); await shell.shutdown(); });
    const dispatch = t.mock.method(executor, '_executeDetachedCommand', async () => ({ status: 'completed' }));
    const execute = () => executor._executeHostCommands('local', ['pwd'], { securityLevel: 'maximum' });
    await fs.chmod(audit, 0o500);
    const denied = await execute();
    assert.match(denied.output, /未派发.*审计写入失败/);
    assert.equal(dispatch.mock.callCount(), 0);
    const task = taskStore.createTask({ hostId: 'local', command: 'pwd' });
    await taskStore.flush();
    assert.equal(new TaskStore().getTask(task.runId).command, 'pwd');
    await fs.chmod(audit, 0o700);
    await execute();
    assert.equal(dispatch.mock.callCount(), 1);
    const files = await fs.readdir(audit);
    const lines = await fs.readFile(path.join(audit, files[0]), 'utf8');
    const [before, after] = lines.trim().split('\n').map(line => JSON.parse(line));
    assert.equal(before.status, 'pending');
    assert.equal(after.dispatchId, before.id);
    assert.equal(after.status, 'success');
    const auditFile = path.join(audit, files[0]);
    dispatch.mock.mockImplementationOnce(async () => {
        await fs.chmod(auditFile, 0o400);
        return { status: 'completed', durationMs: 1, output: 'first' };
    });
    const partial = await executor._executeHostCommands('local', ['pwd', 'pwd'], { securityLevel: 'maximum' });
    await fs.chmod(auditFile, 0o600);
    assert.equal(partial.status, 'error');
    assert.equal(partial.auditPending.executionStatus, 'completed');
    assert.equal(partial.completedCount, 1);
    assert.equal(partial.notDispatchedCount, 1);
    assert.equal(dispatch.mock.callCount(), 2);
    assert.match(partial.note, /审计回执待核/);
});

test('B05 optional logs, independent preset writes and admin reload', async t => {
    const log = require('../Plugin/VCPLog/VCPLog');
    await log.registerRoutes(null, {}, root);
    const file = path.join(root, 'VCPLog/log/VCPlog.txt');
    await log.pushVcpLog({ type: 'reply', content: 'sensitive' });
    assert.doesNotMatch(await fs.readFile(file, 'utf8'), /sensitive/);
    await fs.chmod(file, 0o400);
    await log.pushVcpLog({ type: 'next' });
    await fs.chmod(file, 0o600);
    const express = require('express');
    const app = express();
    process.env.VCP_TAVERN_PRESETS_DIR = path.join(root, 'presets');
    t.after(() => { delete process.env.VCP_TAVERN_PRESETS_DIR; });
    const tavern = require('../Plugin/VCPTavern/VCPTavern');
    await tavern.initialize({});
    tavern.registerRoutes(null, app);
    const url = await serve(t, app) + '/vcptavern/presets/sample';
    const preset = { rules: [{ enabled: true, type: 'embed', target: 'last_user', position: 'before', content: '{{LastChatTime}}' }] };
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(preset) });
    assert.equal(response.status, 200);
    await tavern.initialize({});
    assert.deepEqual(await (await fetch(url)).json(), preset);
    const interaction = {};
    await tavern.processMessages([{ role: 'system', content: '{{VCPTavern::sample::X}}' },
        { role: 'user', content: 'test' }], { tavernInteraction: interaction });
    await interaction.commit();
    assert.ok(JSON.parse(await fs.readFile(path.join(root, 'VCPTavern/access_logs.json')))['sample:X']);
    await tavern.shutdown();
});

test('B01 reject damaged persisted fields without inferring defaults or truncating history', async t => {
    const mod = require('../Plugin/VCPTaskAssistant/vcp-task-assistant');
    const file = path.join(root, 'VCPTaskAssistant/task-center-data.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    const data = { version: 1, globalEnabled: true, tasks: [], settings: { maxHistory: 300 },
        history: Array.from({ length: 260 }, (_, i) => ({ id: 'event-' + i })) };
    await fs.writeFile(file, JSON.stringify(data));
    t.after(() => mod.shutdown());
    await mod.initialize({});
    await mod.createTask({ name: 'sample', agents: ['Synthetic'], type: 'custom_prompt',
        schedule: { mode: 'interval' }, payload: { promptTemplate: 'test' } });
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(saved.history, data.history);
    const id = saved.tasks[0].id;
    await assert.rejects(mod.updateTask(id, { enabled: 'false' }), /无效/);
    await assert.rejects(mod.updateTask(id, { schedule: { mode: 'cron', cronValue: 'invalid' } }));
    assert.equal(mod.getStatus().activeTimerCount, 1);
    for (const change of [
        (task, state) => state.globalEnabled = 'false',
        (task, state) => state.settings.maxHistory = -1,
        task => task.enabled = 'false', task => delete task.enabled, task => task.type = 'missing',
        task => delete task.runtime, task => delete task.runtime.running, task => task.runtime.running = 'false',
        task => task.dispatch.taskDelegation = 'false', task => delete task.payload,
        task => task.schedule.intervalMinutes = -1, task => delete task.targets
    ]) {
        const state = structuredClone(saved);
        change(state.tasks[0], state);
        const original = JSON.stringify(state);
        await fs.writeFile(file, original);
        await mod.initialize({});
        assert.equal(mod.getStatus().activation, 'unavailable');
        assert.equal(mod.getStatus().activeTimerCount, 0);
        await assert.rejects(mod.triggerTask(id), /存储不可用/);
        assert.equal(await fs.readFile(file, 'utf8'), original);
    }
    await fs.writeFile(file, JSON.stringify(saved));
    await mod.initialize({});
    const fault = t.mock.method(require('node-schedule'), 'scheduleJob', () => null);
    await assert.rejects(mod.updateTask(id, { schedule: { mode: 'once', runAt: new Date(Date.now() + 60000).toISOString() } }), /已保存、未激活/);
    assert.equal(mod.getStatus().activation, 'saved-inactive');
    assert.equal(mod.getStatus().activeTimerCount, 0);
    fault.mock.restore();
    await mod.initialize({});
    assert.equal(mod.getStatus().activeTimerCount, 1);
    assert.deepEqual(mod.getConfig().config.history, data.history);
});

test('B01 Agent timeout remains pending through late success and reload', async t => {
    const mod = require('../Plugin/VCPTaskAssistant/vcp-task-assistant');
    const aa = require('../Plugin/AgentAssistant/AgentAssistant');
    const file = path.join(root, 'VCPTaskAssistant/task-center-data.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify({ version: 1, globalEnabled: true, tasks: [],
        settings: { maxHistory: 200 }, history: [] }));
    await mod.initialize({});
    t.after(() => mod.shutdown());
    const { id } = await mod.createTask({ name: 'timeout', agents: ['Synthetic', 'Other'], type: 'custom_prompt',
        schedule: { mode: 'interval' }, payload: { promptTemplate: 'test' } });
    const late = Promise.withResolvers();
    const dispatch = t.mock.method(aa, 'processToolCall', () => late.promise);
    const original = global.setTimeout;
    t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
        if (ms !== 180000) return original(fn, ms, ...args);
        const timer = original(fn, 1);
        return { unref() {}, [Symbol.toPrimitive]: () => +timer };
    });
    await assert.rejects(mod.triggerTask(id), /执行结果待核/);
    assert.equal(mod.getStatus().activeTimerCount, 0);
    assert.deepEqual(mod.getStatus().pendingReview, [id]);
    assert.deepEqual(mod.getStatus().history[0].unsentAgents, ['Other']);
    late.resolve({ status: 'success' });
    await mod.initialize({});
    assert.equal(mod.getStatus().activeTimerCount, 0);
    assert.deepEqual(mod.getStatus().pendingReview, [id]);
    await assert.rejects(mod.triggerTask(id), /待核/);
    assert.equal(dispatch.mock.callCount(), 1);
});

test('LinuxShellExecutor keeps terminal durations across reloads, including zero', async t => {
    const { TaskStore, FINAL_STATUSES } = require('../Plugin/LinuxShellExecutor/core/TaskStore');
    const stateDir = path.join(root, 'duration');
    const start = Date.parse('2026-12-31T12:00:00Z');
    t.mock.method(Date, 'now', () => start);
    const store = new TaskStore({ stateDir });
    const make = () => store.createTask({ hostId: 'local', command: 'fixture' }).runId;
    const ids = Array.from(FINAL_STATUSES, status => {
        const id = make();
        store.updateTask(id, { status, endTime: start });
        return id;
    });
    const positive = make();
    store.updateTask(positive, { status: 'completed', endTime: start + 17 });
    const active = make();
    await store.flush();

    Date.now.mock.mockImplementation(() => start + 3600000);
    const restored = new TaskStore({ stateDir });
    for (const id of ids) assert.equal(restored.getTask(id).durationMs, 0);
    assert.equal(restored.getTask(positive).durationMs, 17);
    assert.equal(restored.getTask(active).durationMs, 3600000);
});
