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
    const original = await fs.readFile(file, 'utf8');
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

test('B02 stdio writers and briefing with admin readback', async () => {
    const invoke = async request => JSON.parse(await run('ScheduleManager/ScheduleManager', request));
    const add = time => invoke({ command: 'AddSchedule', time, content: 'demo' });
    await add('2000-01-01');
    const results = await Promise.all([
        ...Array.from({ length: 8 }, () => add('2099-12-01')),
        run('ScheduleBriefing/ScheduleBriefing', {})
    ]);
    const store = require('../Plugin/ScheduleManager/store');
    assert.equal((await store.read()).length, 8);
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
    app.post('/v1/chat/completions', (req, res) => {
        calls.push(req.body.messages[0].content[1].image_url.url);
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
    await image.shutdown();
    const blocked = path.join(root, 'readonly');
    await fs.mkdir(blocked, { mode: 0o500 });
    const logs = t.mock.method(console, 'log', () => {});
    process.env.VCP_PLUGIN_DATA_DIR = blocked;
    try {
        await image.initialize(config);
        assert.match(JSON.stringify(await translate()), /description number 3/);
        assert.ok(!logs.mock.calls.some(call => call.arguments.join(' ').includes('SQLite connected')));
    } finally {
        process.env.VCP_PLUGIN_DATA_DIR = root;
        await fs.chmod(blocked, 0o700);
    }
});
