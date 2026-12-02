'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const { BOX, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

function env(t, key, value) {
    const old = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}

async function state(t, prefix) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

async function fixtureFile(t, file, value) {
    let original;
    try { original = await fs.readFile(file); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.writeFile(file, JSON.stringify(value));
    t.after(async () => {
        if (original === undefined) await fs.rm(file, { force: true });
        else await fs.writeFile(file, original);
    });
}

// This suite only operates on the host runner's disposable source copy.
// Verify an actual kernel write denial, not just the nominal chmod mode.
async function readonly(directory) {
    assert.ok(process.env.VCP_TEST_SERVER && path.resolve(BOX) === path.resolve(process.env.VCP_TEST_SERVER));
    assert.notEqual(process.getuid?.(), 0, 'read-only acceptance requires an unprivileged runtime');
    const modes = [];
    async function walk(dir) {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
            const file = path.join(dir, entry.name);
            assert.ok(!entry.isSymbolicLink(), 'unexpected plugin fixture link');
            if (entry.isDirectory()) await walk(file);
            else if (entry.isFile()) {
                const mode = (await fs.stat(file)).mode & 0o777;
                modes.push([file, mode]);
                await fs.chmod(file, mode & ~0o222);
            }
        }
        const mode = (await fs.stat(dir)).mode & 0o777;
        modes.push([dir, mode]);
        await fs.chmod(dir, 0o555);
    }
    try {
        await walk(directory);
        await assert.rejects(fs.writeFile(path.join(directory, 'must-not-write.fixture'), 'x', { flag: 'wx' }),
            error => ['EACCES', 'EROFS'].includes(error.code));
    } catch (error) {
        for (const [file, mode] of modes.reverse()) await fs.chmod(file, mode);
        throw error;
    }
    return async () => { for (const [file, mode] of modes.reverse()) await fs.chmod(file, mode); };
}

async function routerClient(t, router) {
    const express = require(BOX + '/node_modules/express');
    const app = express();
    app.use(express.json());
    app.use(router);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    return async (route, body) => {
        const response = await fetch('http://127.0.0.1:' + server.address().port + route, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'content-type': 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        const result = await response.json();
        assert.equal(response.status, 200, JSON.stringify(result));
        return result;
    };
}

test('read-only native RAG starts, writes one semantic state and reloads it with real FoldingStore', async t => {
    const root = await state(t, 'rag-readonly-');
    env(t, 'RAG_NATIVE_STATE_DIR', root);
    env(t, 'SEMANTIC_GROUPS_PATH', undefined);
    const dir = path.join(BOX, 'Plugin', 'RAGDiaryPlugin');
    await fixtureFile(t, path.join(dir, 'rag_tags.json'), { Fixture: { tags: ['fixture'] } });
    await fixtureFile(t, path.join(dir, 'meta_thinking_chains.json'), { chains: { Fixture: { description: 'synthetic chain' } } });
    const edit = path.join(root, 'semantic_groups.edit.json');
    const groups = { config: {}, groups: { fruit: { words: ['apple', 'pear'], weight: 1 } } };
    await fs.writeFile(edit, JSON.stringify(groups));
    const restore = await readonly(dir);
    let rag;
    try {
        const RAG = require(dir + '/RAGDiaryPlugin').constructor;
        const open = async () => {
            rag = new RAG();
            // Synthetic embeddings only: exercise real native state I/O, no provider requests.
            rag.getSingleEmbeddingCached = async () => [1, 0];
            rag.getBatchEmbeddings = async texts => texts.map(() => [1, 0]);
            await rag.initialize({}, {});
        };
        await open();
        assert.equal(rag.foldingStore.getStats().available, true);
        assert.deepEqual(rag.semanticGroups.groupVectorCache.get('fruit'), [1, 0]);
        rag.foldingStore.upsertVector('fixture-hash', { textPreview: 'fixture fold', vector: [1, 0] });
        assert.equal(rag.foldingStore.getEntry('fixture-hash').text_preview, 'fixture fold');
        for (const name of ['folding_store.db', 'vector_cache.json', 'meta_chain_vector_cache.json', 'semantic_groups.json', 'semantic_vectors']) {
            await fs.access(path.join(root, name));
            await assert.rejects(fs.access(path.join(dir, name)), { code: 'ENOENT' });
        }
        const light = require(BOX + '/Plugin/LightMemo/LightMemo');
        light.projectBasePath = BOX;
        await light.loadSemanticGroups();
        assert.deepEqual(light.wordToGroupMap.get('apple'), ['apple', 'pear']);
        const call = await routerClient(t, require(BOX + '/routes/admin/rag')({}));
        assert.equal((await call('/semantic-groups')).groups.fruit.weight, 1);
        const edited = { ...groups, groups: { fruit: { words: ['apple', 'plum'], weight: 2 } } };
        await call('/semantic-groups', edited);
        const editor = spawnSync(process.execPath, [BOX + '/Plugin/SemanticGroupEditor/SemanticGroupEditor.js'], {
            input: JSON.stringify({ command: 'SetWeight', groupname: 'fruit', weight: 3 }),
            encoding: 'utf8', timeout: 5000,
        });
        assert.equal(editor.status, 0, editor.stderr);
        assert.equal(JSON.parse(editor.stdout).status, 'success');
        assert.equal((await call('/semantic-groups')).groups.fruit.weight, 3);
        await rag.shutdown(); rag = null;
        await open();
        assert.deepEqual(rag.semanticGroups.groups.fruit.words, ['apple', 'plum']);
        assert.equal(rag.semanticGroups.groups.fruit.weight, 3);
        assert.equal(rag.foldingStore.getEntry('fixture-hash').text_preview, 'fixture fold');
        await light.loadSemanticGroups();
        assert.deepEqual(light.wordToGroupMap.get('apple'), ['apple', 'plum']);
        // An invalid state target is an observed rejection, not an unhandled constructor failure.
        const Manager = require(dir + '/SemanticGroupManager');
        const old = process.env.RAG_NATIVE_STATE_DIR;
        process.env.RAG_NATIVE_STATE_DIR = path.join(root, 'folding_store.db');
        try {
            const invalid = new Manager(rag);
            await new Promise(resolve => setImmediate(resolve));
            await assert.rejects(invalid.ensureReady(), error => ['ENOTDIR','EEXIST'].includes(error.code));
        } finally { process.env.RAG_NATIVE_STATE_DIR = old; }
    } finally {
        try { if (rag) await rag.shutdown(); }
        finally { await restore(); }
    }
});

test('read-only native AA writes report, identity receipt and score outside release, then reopens archive', async t => {
    const root = await state(t, 'aa-readonly-');
    env(t, 'AA_NATIVE_STATE_DIR', root);
    const dir = path.join(BOX, 'Plugin', 'AgentAssistant');
    const name = 'ReadOnlyFixtureDelegate', model = 'readonly-child-model';
    const config = { delegationMaxRounds: 2, delegationTimeout: 60000, agents: [
        { baseName: 'ROFIXTURE', modelId: model, chineseName: name, systemPrompt: 'Isolated AA fixture.' }
    ] };
    const restore = await readonly(dir);
    let assistant;
    try {
        const entry = dir + '/AgentAssistant';
        assistant = require(entry);
        assert.throws(() => assistant.initialize({ PORT: '1', Key: 'fixture' }, {}), /AA_NATIVE_CONFIG_NOT_STAGED/);
        await fs.writeFile(path.join(root, 'config.json'), JSON.stringify(config), { flag: 'wx' });
        const provider = await localProvider(t);
        const { chat, pluginManager } = host(provider);
        pluginManager.plugins.set('AgentAssistant', { name: 'AgentAssistant', pluginType: 'hybridservice', communication: { protocol: 'direct' } });
        pluginManager.serviceModules.set('AgentAssistant', { module: assistant });
        const f = await coreFixture(t, chat);
        const { core } = f;
        const { route } = await f.define({});
        assistant.initialize({ PORT: new URL(f.endpoint).port, Key: 'fixture-only' }, {});
        core.local.delegationAgents.add(name);
        const block = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」AgentAssistant「末」,',
            'agent_name:「始」' + name + '「末」,', 'task_delegation:「始」true「末」,',
            'prompt:「始」Return the isolated readonly report.「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
        const pattern = /\{\{VCP_ASYNC_RESULT::AgentAssistant::(aa-delegation-[a-zA-Z0-9-]+)\}\}/;
        provider.setReply((body, res) => {
            const content = JSON.stringify(body.messages);
            const text = body.model === model ? '[[Flowlock::Complete]]\nRead-only native report.' : content.match(pattern)?.[0] || block;
            res.end(JSON.stringify({ model: body.model, choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
        });
        const phone = await f.mobile();
        const accepted = await phone.call(route + '/send', { requestId: 'readonly-aa-work', text: 'Ask the delegate.' }, 202);
        let task;
        await wait(async () => {
            if (core.store.work(accepted.id)?.status !== 'completed') return false;
            task = (await phone.call(route + '/works/' + accepted.id + '/tasks')).tasks[0];
            return task?.state === 'completed';
        }, 'readonly native AA archive');
        assert.equal((await phone.call(route + '/works/' + accepted.id + '/tasks/' + task.id)).content, 'Read-only native report.');
        const row = core.store.db.prepare('SELECT identity_json FROM core_aa_tasks WHERE id=?').get(task.id);
        const identity = JSON.parse(row.identity_json);
        const archive = path.join(root, 'AgentTask', 'ROFIXTURE_' + identity.nativeTaskId + '.md');
        const receipt = path.join(root, 'AgentTask', identity.nativeTaskId + '.native.json');
        assert.match(await fs.readFile(archive, 'utf8'), /Read-only native report/);
        const saved = JSON.parse(await fs.readFile(receipt, 'utf8'));
        assert.equal(saved.resultRef, 'file/document/AgentTask/' + path.basename(archive));
        await wait(async () => {
            try { return JSON.parse(await fs.readFile(path.join(root, 'agent_scores.json'), 'utf8')).ROFIXTURE.totalPoints === 5; }
            catch { return false; }
        }, 'native score persisted');
        const admin = await routerClient(t, require(BOX + '/routes/admin/agentAssistant')({}));
        assert.equal((await admin('/agent-assistant/config')).agents[0].baseName, 'ROFIXTURE');
        assert.equal((await admin('/agent-assistant/scores')).ROFIXTURE.totalPoints, 5);
        const native = require(BOX + '/modules/requestExecutionContext');
        assistant.shutdown();
        delete require.cache[require.resolve(entry)];
        assistant = require(entry);
        assistant.initialize({ PORT: new URL(f.endpoint).port, Key: 'fixture-only' }, {});
        assert.equal(native.verifyNativeTaskArchive('AgentAssistant', identity).resultContent, 'Read-only native report.');
        assert.deepEqual(JSON.parse(await fs.readFile(receipt, 'utf8')), saved);
    } finally {
        try { assistant?.shutdown(); }
        finally { await restore(); }
    }
});
