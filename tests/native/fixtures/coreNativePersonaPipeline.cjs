'use strict';

// Real native modules and HTTP requests, with synthetic files and a loopback
// provider. This exercises RAG's direct-text path, not vector/cold retrieval.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { createHash } = require('node:crypto');

const run = process.argv[2];
const box = process.cwd();
const alias = 'NativePersonaFixture';
const scope = 'PersonaFixtureNotes';
const otherScope = 'PersonaOtherNotes';
const allowedNote = 'NATIVE_PERSONA_ALLOWED_DIARY_MARKER';
const deniedNote = 'NATIVE_PERSONA_DENIED_DIARY_MARKER';
const persona = version => 'NATIVE_PERSONA_VERSION_' + version.toUpperCase() + '\n' +
    '{{' + scope + '日记本}}\n{{' + otherScope + '日记本}}';
const calls = [], unexpected = [], failures = [];
let pm, core, api, provider, releaseFirst, passed = false;
let issuedCreate = false;

function put(file, text) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, text, { mode: 0o600 });
}
async function until(predicate, label) {
    const end = Date.now() + 12000;
    while (Date.now() < end) {
        if (await predicate()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error('TIMEOUT ' + label);
}
function systemText(body) {
    return body.messages.filter(message => message.role === 'system')
        .map(message => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).join('\n');
}
async function closeServer(server) {
    if (!server) return;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
}

(async () => {
    const firstHeld = new Promise(resolve => { releaseFirst = resolve; });
    provider = http.createServer(async (req, res) => {
        try {
            if (req.url !== '/v1/chat/completions') {
                unexpected.push(req.url);
                throw Error('Unexpected provider route');
            }
            const chunks = [];
            for await (const chunk of req) chunks.push(chunk);
            const body = JSON.parse(Buffer.concat(chunks));
            assert.equal(body.model, 'native-persona-fixture');
            const userMessages = body.messages.filter(message => message.role === 'user').reverse();
            const label = userMessages.map(message => /PIPELINE_(ONE|TWO|THREE|FOUR|CREATE|RECALL)/.exec(
                JSON.stringify(message.content))?.[1]).find(Boolean);
            assert.ok(label, 'Synthetic Work marker is present');
            calls.push({ label, system: systemText(body) });
            if (label === 'ONE') await firstHeld;
            let content = 'PIPELINE_COMPLETED_' + label;
            if (label === 'CREATE' && !issuedCreate) {
                issuedCreate = true;
                assert.match(systemText(body), /个人日记使用 folder=/);
                assert.match(systemText(body), /DailyNote/);
                content = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」DailyNote「末」,',
                    'command:「始」create「末」,', 'folder:「始」' + scope + '「末」,',
                    'Content:「始」PERSONAL_RECALL_NATIVE_MARKER「末」,', 'Tag:「始」fixture「末」',
                    '<<<[END_TOOL_REQUEST]>>>'].join('\n');
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ choices: [{
                message: { role: 'assistant', content }, finish_reason: 'stop'
            }] }));
        } catch (error) {
            failures.push(error.message);
            res.statusCode = 500;
            res.end('{}');
        }
    });
    await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + provider.address().port;
    const agentDir = path.join(run, 'agents');
    const notes = path.join(run, 'notes');
    Object.assign(process.env, {
        PROJECT_BASE_PATH: box, KNOWLEDGEBASE_ROOT_PATH: notes,
        API_URL: url, API_Key: 'fixture-only', Key: 'fixture-only', PORT: '1',
        CONTEXT_VECTOR_ALLOW_API_HISTORY: 'false'
    });
    put(path.join(agentDir, alias + '.txt'), persona('one'));
    put(path.join(box, 'agent_map.json'), JSON.stringify({ [alias]: alias + '.txt' }));
    put(path.join(notes, scope, 'note.txt'), allowedNote);
    put(path.join(notes, otherScope, 'note.txt'), deniedNote);
    const ragDir = path.join(box, 'Plugin/RAGDiaryPlugin');
    fs.renameSync(path.join(ragDir, 'plugin-manifest.json.block'), path.join(ragDir, 'plugin-manifest.json'));

    const dailyDir = path.join(box, 'Plugin/DailyNote');
    fs.renameSync(path.join(dailyDir, 'plugin-manifest.json.block'), path.join(dailyDir, 'plugin-manifest.json'));
    const manager = require(path.join(box, 'modules/agentManager'));
    manager.setAgentDir(agentDir);
    await manager.initialize(false);
    pm = require(path.join(box, 'Plugin'));
    pm.setProjectBasePath(box);
    await pm.loadPlugins();
    assert.deepEqual([...pm.plugins.keys()].sort(), ['DailyNote', 'RAGDiaryPlugin']);
    assert.ok(pm.messagePreprocessors.get('RAGDiaryPlugin')?.directDiaryTextProcessor,
        'The native RAG preprocessor was discovered');
    assert.ok(pm.preprocessorOrder.includes('RAGDiaryPlugin'));

    const Chat = require(path.join(box, 'modules/chatCompletionHandler'));
    const chat = new Chat({
        apiUrl: url, apiKey: 'fixture-only', pluginManager: pm,
        webSocketServer: { broadcast() {}, cancelVcpLogApprovalCache() {}, formatDistributedServerListForPrompt() { return ''; } },
        activeRequests: new Map(), writeDebugLog: async () => {},
        apiRetries: 1, apiRetryDelay: 1, maxVCPLoopStream: 3, maxVCPLoopNonStream: 3,
        modelRedirectHandler: { redirectModelForBackend: model => model },
        detectors: [], superDetectors: [], cachedEmojiLists: new Map(),
        enableRoleDivider: false, VCPToolCode: false
    });
    const native = require(path.join(box, 'modules/requestExecutionContext'));
    const identities = [];
    const execute = chat.executeTurn.bind(chat);
    chat.executeTurn = (packet, sink) => {
        identities.push(native.currentCoreNativeAuthority()?.agentId);
        return execute(packet, sink);
    };
    const express = require(path.join(box, 'node_modules/express'));
    const { startCoreHost } = require(path.join(box, 'core/host'));
    const { localTopicKey } = require(path.join(box, 'core/localWorkspace'));
    const app = express();
    app.use(express.json());
    // This is an isolated save-route test, not an admin-authentication test.
    app.use('/admin_api', require(path.join(box, 'routes/admin/agents'))({ agentDirPath: agentDir, DEBUG_MODE: false }));
    const coreDir = path.join(run, 'core');
    const key = 'fixture-core-persona-key';
    core = startCoreHost({ app, chat, listenHost: '127.0.0.1', serverKey: key,
        env: { VCP_CORE_DATA_DIR: coreDir } });
    const writeGrants = diaries => {
        const file = path.join(coreDir, 'native-capability-grants.json');
        put(file + '.next', JSON.stringify({
            version: 2, workspace: 'personal', agents: { [alias]: { diaries } },
            diaryBindings: [{
                ownerId: alias, aaBaseName: alias, aaName: alias, agentAlias: alias
            }]
        }));
        fs.renameSync(file + '.next', file);
    };
    writeGrants([scope]);
    const config = { name: alias, model: 'native-persona-fixture', systemPrompt: '{{' + alias + '}}', streamOutput: false };
    await core.local.defineAgent(alias, { config }, () => {});
    const topic = localTopicKey('agent', alias, 'persona-pipeline');
    await core.local.define(topic, {
        ownerType: 'agent', ownerId: alias, topicId: 'persona-pipeline', name: 'Synthetic persona pipeline', config
    }, value => core.supportsGroup(value));
    api = app.listen(0, '127.0.0.1');
    await once(api, 'listening');
    const endpoint = 'http://127.0.0.1:' + api.address().port;
    const route = '/api/core/personal/' + topic;
    async function request(relative, body, expected) {
        const response = await fetch(endpoint + relative, {
            method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await response.json();
        assert.equal(response.status, expected, JSON.stringify(data));
        return data;
    }
    const send = label => request(route + '/send', { requestId: 'persona-' + label, text: 'PIPELINE_' + label }, 202);
    const first = await send('ONE');
    await until(() => calls.some(call => call.label === 'ONE'), 'first native request');
    const queued = await send('TWO');
    assert.equal(core.store.work(queued.workId).status, 'queued');
    await request('/admin_api/agents/' + alias + '.txt', { content: persona('two') }, 200);
    assert.equal(fs.readFileSync(path.join(agentDir, alias + '.txt'), 'utf8'), persona('two'));
    await until(async () => await manager.getAgentPrompt(alias) === persona('two'), 'native watcher readback');
    const fresh = await send('THREE');
    assert.equal(core.store.work(fresh.workId).status, 'queued');
    releaseFirst();
    async function completed(work) {
        await until(() => ['completed', 'failed', 'review_required', 'cancelled'].includes(core.store.work(work.workId)?.status),
            'Work terminal');
        const row = core.store.work(work.workId);
        assert.equal(row.status, 'completed', row.error_code || 'Work did not complete');
    }
    for (const work of [first, queued, fresh]) await completed(work);
    assert.deepEqual(calls.map(call => call.label), ['ONE', 'TWO', 'THREE']);
    assert.match(calls[0].system, /NATIVE_PERSONA_VERSION_ONE/);
    assert.match(calls[1].system, /NATIVE_PERSONA_VERSION_ONE/);
    assert.doesNotMatch(calls[1].system, /NATIVE_PERSONA_VERSION_TWO/);
    assert.match(calls[2].system, /NATIVE_PERSONA_VERSION_TWO/);
    assert.doesNotMatch(calls[2].system, /NATIVE_PERSONA_VERSION_ONE/);
    for (const call of calls) {
        assert.ok(call.system.includes(allowedNote), 'Allowed native diary reaches the actual provider request');
        assert.ok(!call.system.includes(deniedNote), 'Unrelated diary stays outside the request');
    }

    writeGrants([]);
    const revoked = await send('FOUR');
    await completed(revoked);
    assert.equal(calls.length, 4);
    assert.match(calls[3].system, /NATIVE_PERSONA_VERSION_TWO/);
    assert.ok(!calls[3].system.includes(allowedNote));
    assert.ok(!calls[3].system.includes(deniedNote));
    assert.deepEqual(failures, []);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(identities, [alias, alias, alias, alias]);
    const workIds = [first, queued, fresh, revoked].map(work => work.workId);
    assert.equal(new Set(workIds).size, 4);
    const hash = text => createHash('sha256').update(text).digest('hex');
    const frozenPersonaSha256 = workIds.map(id => hash(JSON.parse(core.store.work(id).frozen_config_json).systemPrompt));
    assert.deepEqual(frozenPersonaSha256, ['one', 'one', 'two', 'two'].map(version => hash(persona(version))));
    const messages = core.store.db.prepare('SELECT role, count(*) AS n FROM messages GROUP BY role ORDER BY role').all();
    assert.deepEqual(messages.map(row => [row.role, row.n]), [['assistant', 4], ['user', 4]]);
    // Same formal identity, now on an inline persona, with no AA binding or route-level grants.
    put(path.join(coreDir, 'native-capability-grants.json'), JSON.stringify({
        version: 3, workspace: 'personal', personalMemory: { [alias]: scope }, agents: {}
    }));
    const inline = { ...config, name: 'Changed name', systemPrompt: 'Use native memory. {{' + scope + '日记本}}' };
    await core.local.defineAgent(alias, { version: 1, config: inline }, () => {});
    const created = await send('CREATE');
    await completed(created);
    assert.equal(core.store.db.prepare("SELECT count(*) n FROM work_invocations WHERE work_id=? AND plugin_name='DailyNote' AND status='returned'").get(created.workId).n, 1);
    const freshTopic = localTopicKey('agent', alias, 'fresh-recall');
    await core.local.define(freshTopic, {
        ownerType: 'agent', ownerId: alias, topicId: 'fresh-recall', name: 'Fresh recall', config: inline
    }, value => core.supportsGroup(value));
    const recall = await request('/api/core/personal/' + freshTopic + '/send',
        { requestId: 'personal-native-recall', text: 'PIPELINE_RECALL' }, 202);
    await completed(recall);
    assert.match(calls.at(-1).system, /PERSONAL_RECALL_NATIVE_MARKER/);
    assert.ok(!calls.at(-1).system.includes(deniedNote));
    const finalCounts = Object.fromEntries(core.store.db.prepare('SELECT role, count(*) n FROM messages GROUP BY role').all()
        .map(row => [row.role, row.n]));
    assert.deepEqual(failures, []);
    passed = true;
    console.log('NATIVE_PERSONA_PIPELINE_RECEIPT ' + JSON.stringify({
        status: 'PASS', nativeModules: ['AgentManager', 'ChatCompletionHandler', 'DailyNote', 'RAGDiaryPlugin', 'Core'],
        personaVersions: ['one', 'one', 'two', 'two'], frozenPersonaSha256, stableOwner: alias,
        personalCreateAndFreshRecall: true, workCount: new Set([...workIds, created.workId, recall.workId]).size,
        userMessageCount: finalCounts.user, assistantMessageCount: finalCounts.assistant, authorizedDiaryRequests: 3,
        deniedDiaryRequests: 0, grantRevocationHonored: true, unexpectedProviderRequests: unexpected.length,
        nativeSaveRoute: true, queuedSnapshotRetained: true, network: 'loopback guard',
        ragScope: 'native direct-text diary; no vector or cold retrieval', privateDataUsed: false
    }));
})().catch(error => {
    console.error('NATIVE_PERSONA_PIPELINE_FAILURE', error.stack);
}).finally(async () => {
    releaseFirst?.();
    try {
        await core?.close();
        await closeServer(api);
        await pm?.shutdownAllPlugins();
        await closeServer(provider);
    } catch (error) {
        passed = false;
        console.error('NATIVE_PERSONA_PIPELINE_SHUTDOWN_FAILURE', error.stack);
    }
    // AgentManager owns native watchers without a shutdown API. As in the AA
    // probe, this bounded child is their lifetime boundary.
    process.exit(passed ? 0 : 1);
});
