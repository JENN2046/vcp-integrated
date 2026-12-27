'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const memo = require('../Plugin/OneRing/OneRingMemo');
const db = require('../Plugin/OneRing/OneRingDB');

const settings = { model: 'fixture', reasoningEffortByAgent: { Nova: 'low' } };

async function fixture(t) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'memo-meter-'));
    const prev = process.env.ONERING_NATIVE_STATE_DIR;
    process.env.ONERING_NATIVE_STATE_DIR = dir;
    const app = express();
    app.use(express.json());
    const calls = [];
    const response = { usage: { prompt_tokens: 70, completion_tokens: 17,
        completion_tokens_details: { reasoning_tokens: 4 }, prompt_tokens_details: { cached_tokens: 0 } },
        choices: [{ finish_reason: 'stop', message: { content: 'summary', reasoning_content: 'not retained' } }] };
    app.post('/v1/chat/completions', (req, res) => {
        calls.push(req.body);
        res.json(response);
    });
    const server = await new Promise(resolve => {
        const handle = app.listen(0, '127.0.0.1', () => resolve(handle));
    });
    const port = server.address().port;
    t.after(async () => {
        await new Promise(resolve => server.close(resolve));
        db.closeAll();
        if (prev === undefined) delete process.env.ONERING_NATIVE_STATE_DIR;
        else process.env.ONERING_NATIVE_STATE_DIR = prev;
        await fs.rm(dir, { recursive: true, force: true });
    });
    memo.configure({ runtimeConfig: { PORT: port, Key: 'fixture' } });
    for (const agent of ['Nova', 'Another']) db.insertMessage(agent, {
        role:'user', senderName:'Fixture', frontendSource:'VCPChat', timestamp:'2026-01-01 00:00:00', content:'a'.repeat(3400)
    });
    return { app, dir, calls, response, url: 'http://127.0.0.1:' + port };
}

test('aggregate every chunk and merge request, isolate effort and omit private content', async t => {
    const {calls} = await fixture(t);
    const result = await memo.generateMemo('Nova', { ...settings, maxContextTokens: 1440, maxOutputTokens: 128 }, 'auto');
    assert.equal(calls.length, 4);
    assert.ok(calls.every(c => c.reasoning_effort === 'low' && c.max_tokens === 128));
    assert.match(calls.at(-1).messages[0].content, /合并/);
    assert.ok(result.usage.durationMs >= 0);
    assert.deepEqual(result.usage, {calls:4, requestedEffort:'low', inputTokens:280, outputTokens:68,
        reasoningTokens:16, cachedInputTokens:0, durationMs:result.usage.durationMs});
    assert.deepEqual(memo.readMemo('Nova'), result);
    assert.doesNotMatch(JSON.stringify(result), /not retained|aaaa/);
    const other = await memo.generateMemo('Another', settings);
    assert.equal(other.usage.requestedEffort, null);
    assert.equal(Object.hasOwn(calls.at(-1),'reasoning_effort'), false);
    assert.equal(other.usage.calls, 1);
    assert.equal(memo.updateMemoText('Nova','edited').usage.outputTokens, 68);
});

test('missing counters remain unknown and a truncated result cannot replace a complete memo', async t => {
    const {response} = await fixture(t);
    delete response.usage;
    const {usage} = await memo.generateMemo('Nova',settings);
    for (const k of ['inputTokens','outputTokens','cachedInputTokens','reasoningTokens']) assert.equal(usage[k],null);
    response.choices[0] = {finish_reason:'length',message:{content:'incomplete'}};
    await assert.rejects(memo.generateMemo('Nova',settings), /未完整/);
    assert.equal(memo.readMemo('Nova').summary,'summary');
});

test('admin preserves per-agent effort on older client saves and rejects unsupported settings', async t => {
    const {app,dir,url} = await fixture(t);
    const chokidar = require('chokidar');
    const saved = chokidar.watch;
    try {
        chokidar.watch = () => new (require('node:events').EventEmitter)();
        app.use(require('../routes/admin/finalContext')());
    } finally { chokidar.watch = saved; }
    const put = body => fetch(url+'/onering-config',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({memo:body})});
    assert.equal((await put(settings)).status,200);
    assert.equal((await put({model:'fixture'})).status,200);
    assert.equal((await put({reasoningEffortByAgent:{Nova:'other'}})).status,400);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir,'OneRingConfig.json'))).memo.reasoningEffortByAgent,{Nova:'low'});
    const clear = await (await put({reasoningEffortByAgent:{}})).json();
    assert.deepEqual(clear.config.memo.reasoningEffortByAgent,{});
});
