'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const https = require('node:https');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');

const root = process.env.R11_ROOT;
assert(root && path.isAbsolute(root) && process.env.HOME && process.env.TMPDIR, 'An isolated R11_ROOT, HOME and TMPDIR are required');
const host = path.join(root, 'host');
const plugins = path.join(host, 'plugins');
const server = path.resolve(__dirname, '../../../apps/server');
const fromServer = require('node:module').createRequire(path.join(server, 'package.json'));
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const { username, password } = read(path.join(host, 'admin.json'));
const ca = fs.readFileSync(path.join(host, 'ca.pem'));
const port = Number(process.env.R11_TLS_PORT || 19836);
const report = data => console.log(JSON.stringify(data));

function admin(route, body, method = body ? 'POST' : 'GET') {
    return new Promise((resolve, reject) => {
        const req = https.request({
            host: '127.0.0.1', port, ca, auth: username + ':' + password,
            method, path: '/admin_api/' + route, headers: { 'Content-Type': 'application/json' },
            signal: AbortSignal.timeout(150000)
        }, res => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { data += chunk; });
            res.on('error', reject);
            res.on('end', () => {
                if (res.statusCode !== 200) return reject(Error(method + ' ' + route + ' HTTP ' + res.statusCode));
                try { resolve(JSON.parse(data)); }
                catch { reject(Error('Invalid JSON from ' + route)); }
            });
        });
        req.on('error', reject);
        req.end(body && JSON.stringify(body));
    });
}

function rows(file, sql, ...args) {
    const Database = fromServer('better-sqlite3');
    const db = new Database(file, { readonly: true });
    try { return db.prepare(sql).all(...args); }
    finally { db.close(); }
}

// PID namespaces may reuse the same PID on a genuine restart.
async function bootTime() {
    const { uptime } = (await admin('system-monitor/system/resources')).system.nodeProcess;
    assert(Number.isFinite(uptime));
    return Date.now() - Math.round(uptime * 1000);
}
const config = 'task-assistant/config';
const tasks = 'task-assistant/tasks';
const status = 'task-assistant/status';
const taskFile = path.join(plugins, 'VCPTaskAssistant/task-center-data.json');
const schedulesFile = path.join(plugins, 'ScheduleManager/schedules.json');
const checkpoint = path.join(root, 'features-task.json');

function briefing() {
    return execFileSync(process.execPath, [path.join(server, 'Plugin/ScheduleBriefing/ScheduleBriefing.js')], {
        env: { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, VCP_PLUGIN_DATA_DIR: plugins },
        timeout: 10000, encoding: 'utf8'
    });
}

async function checkSaved({ task, schedule }) {
    const stored = read(taskFile);
    const live = (await admin(config)).config;
    assert.equal(live.tasks[0].runtime.nextRunTime, task.schedule.runAt);
    // nextRunTime is derived from node-schedule after the atomic file commit.
    live.tasks[0].runtime.nextRunTime = stored.tasks[0].runtime.nextRunTime;
    assert.deepEqual(stored, live);
    assert.equal(stored.tasks.length, 1);
    assert.equal(stored.tasks[0].id, task.id);
    assert.equal(stored.tasks[0].payload.promptTemplate, task.payload.promptTemplate);
    assert.deepEqual(stored.tasks[0].schedule, task.schedule);
    assert.deepEqual(stored.tasks[0].targets, task.targets);
    const state = await admin(status);
    assert.deepEqual(state.activeTimers, [task.id]);
    assert.equal(state.tasks[0].runtime.runCount, 0);
    assert.deepEqual(await admin('schedules'), [schedule]);
    assert.deepEqual(read(schedulesFile), [schedule]);
    assert(briefing().includes(schedule.content));
}

async function before() {
    assert(!fs.existsSync(checkpoint), 'Use a fresh host root');
    const original = (await admin(config)).config;
    assert(!original.globalEnabled && !original.tasks.length && !original.history.length);
    assert.equal((await admin('schedules')).length, 0);
    const oldBoot = await bootTime();
    assert(Number.isInteger(oldBoot));
    const name = 'R11-' + randomUUID();
    const time = new Date(Date.now() + 86400000).toISOString();
    const { schedule } = await admin('schedules', { time, content: name });
    assert.equal(schedule.content, name);
    const settings = { maxHistory: 127 };
    await admin(config, { tasks: [], globalEnabled: true, settings });
    const runAt = new Date(Date.now() + Number(process.env.R11_DELAY_SECONDS || 60) * 1000).toISOString();
    const { task } = await admin(tasks, {
        name, type: 'custom_prompt', schedule: { mode: 'once', runAt },
        targets: { agents: ['小竹'] }, dispatch: { temporaryContact: true },
        payload: { promptTemplate: '这是合成定时任务 ' + name + '。请只回复“收到”，不要调用工具或记录日记。' }
    });
    const data = { oldBoot, task, schedule, original };
    fs.writeFileSync(checkpoint, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
    await checkSaved(data);
    report({ case: 'L10-before', oldBoot, runAt, task: task.id, schedule: schedule.id });
}

async function after() {
    const saved = read(checkpoint);
    const { oldBoot, task, schedule, original } = saved;
    const newBoot = await bootTime();
    assert(newBoot > oldBoot + 1000, 'Restart the host first');
    await checkSaved(saved);
    assert.equal(read(taskFile).settings.maxHistory, 127);
    const due = Date.parse(task.schedule.runAt);
    await sleep(Math.max(0, due - Date.now()));
    let state;
    do {
        state = await admin(status);
        if (state.history.length && !state.activeTimerCount) break;
        await sleep(1300);
    } while (Date.now() < due + 195000);
    assert.equal(state.history.length, 1);
    const [receipt] = state.history;
    assert.equal(receipt.taskId, task.id);
    assert.equal(receipt.triggerSource, 'once-scheduler');
    assert.equal(receipt.status, 'success');
    assert.deepEqual(receipt.agents, task.targets.agents);
    assert.equal(state.activeTimerCount, 0);
    assert.equal(state.tasks[0].enabled, false);
    assert.equal(state.tasks[0].runtime.runCount, 1);
    assert.equal(state.tasks[0].runtime.successCount, 1);
    assert.deepEqual(read(taskFile).history, [receipt]);
    await admin(tasks + '/' + encodeURIComponent(task.id), undefined, 'DELETE');
    await admin('schedules/' + schedule.id, undefined, 'DELETE');
    assert.equal((await admin(tasks)).tasks.length, 0);
    assert.equal((await admin('schedules')).length, 0);
    assert.equal(read(schedulesFile).length, 0);
    assert(briefing().includes('没有待办日程'));
    await admin(config, { tasks: [], globalEnabled: false, settings: original.settings });
    const final = read(taskFile);
    assert.deepEqual(final.history, [receipt]);
    assert.equal(final.tasks.length, 0);
    assert.equal((await admin(status)).activeTimerCount, 0);
    report({ case: 'L10-after', oldBoot, newBoot, task: task.id, schedule: schedule.id,
        trigger: receipt.triggerSource, startedAt: receipt.startedAt, durationMs: receipt.durationMs,
        status: receipt.status, deleted: true, history: final.history.length });
}

async function memory() {
    const folder = 'R11-' + randomUUID();
    const notes = {
        'a.md': '天文台观测木星时使用大型反射式望远镜，辨认大红斑与四颗伽利略卫星。',
        'b.md': '面包师将高筋面粉和酵母揉成面团，发酵两小时后送入烤箱。',
        'q.md': '要看清木星的红色风暴和环绕它的几颗卫星，应该使用什么光学观测设备？'
    };
    for (const [file, content] of Object.entries(notes)) {
        await admin('dailynotes/note/' + folder + '/' + file, { content });
        assert.equal(fs.readFileSync(path.join(host, 'diary', folder, file), 'utf8'), content);
    }
    const vectorFile = path.join(host, 'vector/knowledge_base.sqlite');
    const deadline = Date.now() + 120000;
    let vectors;
    do {
        vectors = rows(vectorFile, 'SELECT f.path, length(c.vector) AS bytes FROM files f JOIN chunks c ON f.id=c.file_id WHERE f.diary_name=? ORDER BY f.path', folder);
        if (vectors.length === 3) break;
        await sleep(1000);
    } while (Date.now() < deadline);
    assert.deepEqual(vectors, Object.keys(notes).map(file => ({ path: folder + '/' + file, bytes: 3072 * 4 })));
    const query = await admin('dailynotes/associative-discovery', {
        sourceFilePath: folder + '/q.md', range: [folder], k: 3
    });
    assert(!query.warning, 'Expected a persisted query vector');
    const [hit] = query.results.filter(item => item.name !== 'q.md');
    assert.equal(hit?.name, 'a.md');
    assert(hit.chunks.join('').includes('反射式望远镜'));
    report({ case: 'L12', folder, vectors: vectors.length, dimension: vectors[0].bytes / 4,
        results: query.results.map(({ name, score }) => ({ name, score })), joint: query.metadata.nativeJointQueryUsed });
}

async function media() {
    const sharp = fromServer('sharp');
    const width = 320;
    const height = 192;
    const pattern = await sharp({ create: { width, height, channels: 3, background: '#ff0000' } })
        .composite([{ input: { create: { width: width / 2, height, channels: 3, background: '#0000ff' } }, left: width / 2, top: 0 }])
        .png().toBuffer();
    const url = 'data:image/png;base64,' + pattern.toString('base64');
    const hash = createHash('md5').update(url).digest('hex'); // ImageProcessor cache key
    const file = path.join(plugins, 'ImageProcessor/multimodal_cache.sqlite');
    const find = () => rows(file, 'SELECT hash, description, timestamp, mime_type AS mimeType, base64 FROM multimodal_cache WHERE hash=?', hash);
    const route = 'multimodal-cache';
    const cached = async () => {
        const [entry] = find();
        assert(entry && entry.base64 === url);
        assert.equal(entry.mimeType, 'data:image/png;');
        const item = (await admin(route)).items.find(row => row.hash === hash);
        assert(item && require('node:util').isDeepStrictEqual(item, entry), 'Admin and SQLite records differ');
        return entry;
    };
    const processImage = async () => {
        const response = await admin('ai/chat', {
            model: 'doubao-seed-2.1-pro', stream: false, messages: [
                { role: 'system', content: '[[VCPToolUse=Forbidden]] {{TransBase64}} Output only the two colors in English or the cache code if provided. Never write a diary.' },
                { role: 'user', content: [
                    { type: 'text', text: 'Give the two colors or the exact cache code in the description.' },
                    { type: 'image_url', image_url: { url } }
                ] }
            ]
        });
        return response.choices[0].message.content;
    };
    assert.equal(find().length, 0, 'Use a fresh isolated cache');
    await processImage();
    const entry = await cached();
    assert(/red|红/i.test(entry.description) && /blue|蓝/i.test(entry.description), 'Unexpected color description');
    const code = 'R11' + randomUUID().replaceAll('-', '').slice(0, 10);
    const description = 'The only cache code is ' + code;
    await admin(route + '/update', { hash, description });
    assert((await processImage()).includes(code), 'Edited cache value missing from response');
    const updated = await cached();
    assert.equal(updated.description, description);
    assert.equal(updated.timestamp, entry.timestamp);
    await admin(route + '/reidentify', { hash });
    const refreshed = await cached();
    assert.notEqual(refreshed.timestamp, entry.timestamp);
    assert(/red|红/i.test(refreshed.description) && /blue|蓝/i.test(refreshed.description));
    report({ case: 'L13', hash, bytes: pattern.length, width, height,
        descriptionLength: entry.description.length, cacheHit: true, reidentifiedLength: refreshed.description.length });
}

const commands = { before, after, memory, media };
const action = process.argv[2];
assert(Object.hasOwn(commands, action), 'Expected before | after | memory | media');
commands[action]().catch(error => {
    console.error(action, error.stack);
    process.exitCode = 1;
});
