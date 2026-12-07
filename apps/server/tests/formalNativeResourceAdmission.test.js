'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const enabled = process.env.VCP_TEST_FORMAL_NATIVE_ADMISSION === '1';
const execution = require('../modules/requestExecutionContext');
const grants = require('../core/nativeCapabilityGrants');

async function freePort() {
    const server = net.createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise(resolve => server.close(resolve));
    return port;
}

test('private native diary search and RAG share the actual authenticated Rust instance', { skip: !enabled }, async t => {
    const searcher = require('../Plugin/DailyNoteSearcher/DailyNoteSearcher');
    const Processor = require('../Plugin/RAGDiaryPlugin/DirectDiaryTextProcessor');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ncc-diary-'));
    const oldRoot = process.env.KNOWLEDGEBASE_ROOT_PATH;
    t.after(async () => {
        await searcher.shutdown();
        if (oldRoot === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = oldRoot;
        fs.rmSync(root, { recursive: true, force: true });
    });
    for (const [name, body] of [['Allowed', 'shared test marker'], ['Denied', 'private synthetic marker']]) {
        fs.mkdirSync(path.join(root, name));
        fs.writeFileSync(path.join(root, name, 'note.txt'), 'NCCDAILYPROBE ' + body + '\nTag: NCCDAILYPROBE\n');
    }
    process.env.KNOWLEDGEBASE_ROOT_PATH = root;
    await assert.rejects(searcher.searchRunningService({query:'NCCDAILYPROBE'}), /not available/);
    await searcher.initialize({ DAILY_NOTE_SEARCHER_HOST: '127.0.0.1', DAILY_NOTE_SEARCHER_PORT: await freePort() });
    const payload = { query: 'NCCDAILYPROBE', folder: 'Allowed', root_path: root, allowed_extensions: 'txt' };
    for (const route of ['/search','/']) for (const auth of [undefined,'Bearer invalid']) {
        const response = await fetch(new URL(route, searcher.getServiceEndpoint()), {
            method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? {Authorization: auth} : {}) },
            body: JSON.stringify(payload),
        });
        assert.equal(response.status, 403);
        assert.equal((await response.json()).status, 'error');
    }
    let current = { diaries: ['Allowed'] };
    const scope = { workId: 'fixture', coreNativeAuthority: grants.createWorkAuthority(() => current, 'fixture', 'agent', () => {}) };
    const run = fn => execution.runCoreTurn(scope, fn);
    const result = await run(() => searcher.processToolCall(payload));
    assert.equal(result.status, 'success');
    assert.match(JSON.stringify(result), /shared test marker/);
    assert.doesNotMatch(JSON.stringify(result), /private synthetic marker/);
    await assert.rejects(run(() => searcher.processToolCall({...payload, folder: 'Denied'})), {code:'CORE_NATIVE_CAPABILITY_DENIED'});
    await assert.rejects(run(() => searcher.searchRunningService({...payload, root_path: os.tmpdir()})), {code:'CORE_NATIVE_CAPABILITY_DENIED'});
    const rag = new Processor({ dailyNoteRootPath: root, logger: {log(){},warn(){}} });
    assert.equal(await rag.resolveDailyNoteSearcherExecutable(), await searcher.findExecutable());
    const pre = await run(() => rag.tryDailyNoteSearcherKeywordPrefilterViaHttp('Allowed', ['NCCDAILYPROBE'], 10));
    assert.equal(pre.length, 1);
    assert.equal(await run(() => rag.tryDailyNoteSearcherKeywordPrefilterViaHttp('Denied', ['NCCDAILYPROBE'], 10)), null);
    const bm = await run(() => rag.tryRustBM25DiaryContentViaHttp('Allowed', 'NCCDAILYPROBE', ['NCCDAILYPROBE'], [], 10, 'body'));
    assert.equal(bm.matched, true);
    assert.equal(bm.acceleratedBy, 'rust-dailynote-searcher-http');
    current = {diaries: []};
    await assert.rejects(run(() => searcher.searchRunningService(payload)), /CORE_NATIVE_CAPABILITY_REVOKED|CORE_NATIVE_CAPABILITY_DENIED/);
    await searcher.shutdown();
    await assert.rejects(searcher.searchRunningService(payload), /not available/);
    current = {diaries: ['Allowed']};
    const fallbackScope = {workId:'stdio-fixture',coreNativeAuthority:grants.createWorkAuthority(() => current, 'fixture', 'agent', () => {})};
    const fallback = await execution.runCoreTurn(fallbackScope, () =>
        rag.tryRustBM25DiaryContent('Allowed', 'NCCDAILYPROBE', ['NCCDAILYPROBE'], [], 10, 'body'));
    assert.equal(fallback?.matched, true);
    assert.equal(fallback.acceleratedBy, 'rust-dailynote-searcher-stdio');
    // The native admin route must use the same resolved production executable,
    // not silently fall back to the JS worker due to a different target triple.
    const express = require('express');
    const app = express();
    app.use(require('../routes/dailyNotesRoutes')(root, false));
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const original = searcher.findExecutable;
    let resolved;
    searcher.findExecutable = async () => (resolved = await original());
    try {
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/search?term=NCCDAILYPROBE&folder=Allowed');
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.total, 1);
        assert.match(JSON.stringify(result), /shared test marker/);
        assert.equal(resolved, await original());
    } finally {
        searcher.findExecutable = original;
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
    }
    await searcher.initialize({ DAILY_NOTE_SEARCHER_HOST: '127.0.0.1', DAILY_NOTE_SEARCHER_PORT: await freePort() });
    assert.equal((await searcher.processToolCall(payload)).status, 'success');
});

test('actual Vexus cold store, LightMemo and RAG inherit native cold scope in a Core turn', { skip: !enabled }, async t => {
    const store = require('../modules/coldKnowledgeStore');
    const { digest } = require('../modules/coldLegacyReader');
    const { NativeColdKnowledge } = require('../modules/nativeColdKnowledge');
    const RAG = require('../Plugin/RAGDiaryPlugin/TDBPlaceholderProcessor');
    const light = require('../Plugin/LightMemo/LightMemo');
    const { applyLightMemoCompatibility } = require('../modules/lightMemoCompatibility');
    assert.ok(process.env.VCP_TEST_COLD_ADDON, 'explicit candidate native addon required');
    const binding = {exports:{}};
    process.dlopen(binding, path.resolve(process.env.VCP_TEST_COLD_ADDON));
    const one = [1,0,0,0,0,0,0,0], vec = store.encodeVector(one, 8);
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ncc-cold-'));
    const root = path.join(base, 'source'), operator = path.join(base, 'operator');
    fs.mkdirSync(root); fs.mkdirSync(operator);
    fs.writeFileSync(path.join(operator, 'native-capability-grants.json'), JSON.stringify({
        version:2, workspace:'fixture', agents:{ Kerr:{ diaries:['Alpha'] } }
    }), {mode:0o600});
    const controller = new AbortController();
    let embeds = 0;
    let cancelDuringEmbed = false;
    const runtime = new NativeColdKnowledge({}, {binding:binding.exports, embed:async () => {
        embeds++;
        if (cancelDuringEmbed) controller.abort();
        return [vec];
    }});
    t.after(async () => { await runtime.shutdown(); fs.rmSync(base,{recursive:true,force:true}); });
    runtime.config = store.configuration({root, store:path.join(base,'store'), dimension:8, model:'fixture', modelSig:'fixture'});
    runtime.generation = store.createGeneration(runtime.config);
    runtime.sourceIdentity = runtime.rootIdentity();
    runtime.initialized = true;
    for (const [name, body] of [['Alpha','alpha native fixture document'],['Beta','beta synthetic private fixture']]) {
        fs.mkdirSync(path.join(root,name)); fs.writeFileSync(path.join(root,name,'test.txt'),body);
        await runtime.db(name).replaceFile(name+'/test.txt', digest(body), [{text:body, vector:vec}]);
    }
    const reader = grants.createGrantReader(operator);
    const run = (fn, agentId = 'Kerr') => execution.runCoreTurn({
        workId:'fixture', workspace:'fixture', fence:() => {}, signal:controller.signal,
        coreNativeAuthority:grants.createWorkAuthority(reader,'fixture',agentId,()=>{})
    }, fn);
    for (const [libraries, expected] of [[['Alpha'],['Alpha']], [['Alpha','Beta'],['Alpha','Beta']],
        [undefined,['Alpha','Beta']], [[],['Alpha','Beta']], [['Beta','Missing'],['Beta']], [['Missing'],[]]]) {
        for (const execute of [run, fn => fn()]) {
            const hits = await execute(() => runtime.search('probe', {libraries}));
            assert.deepEqual(hits.map(hit => hit.library).sort(), expected);
        }
    }
    assert.deepEqual((await run(() => runtime.searchWithVector(one,'probe',{
        modelSig:'fixture',libraries:['Alpha'],expand:true
    }))).map(x=>x.text), ['alpha native fixture document']);
    const before = embeds;
    assert.deepEqual(await run(() => runtime.search('probe',{libraries:['../Beta']})), []);
    assert.equal(embeds,before);
    light.tdbKnowledgeManager = runtime;
    applyLightMemoCompatibility(light);
    const lightSearch = knowledge_base => light.processToolCall({
        query:knowledge_base ? 'probe' : '[知识库] probe', knowledge_base,
        cold_result_mode:'structured', cold_text_mode:'legacy_full_body', rerank:false, k:3
    });
    const single = await run(() => lightSearch('Alpha'));
    assert.match(JSON.stringify(single), /alpha native fixture document/);
    assert.doesNotMatch(JSON.stringify(single), /beta synthetic private fixture/);
    for (const selector of ['Alpha,Beta', undefined]) {
        const result = await run(() => lightSearch(selector));
        assert.match(JSON.stringify(result), /alpha native fixture document/);
        assert.match(JSON.stringify(result), /beta synthetic private fixture/);
    }
    const assistant = await run(() => lightSearch('Beta'), 'aa:FixtureAssistant');
    assert.match(JSON.stringify(assistant), /beta synthetic private fixture/);
    const rag = new RAG({getSingleEmbeddingCached:async()=>one,cosineSimilarity:()=>1});
    rag.setTdbKnowledgeManager(runtime);
    assert.match(await run(() => rag.processDirect('Alpha','',one,'probe',3)), /alpha native fixture document/);
    const hybrid = await run(() => rag.processHybrid('Beta|Missing','',one,'probe',3));
    assert.match(hybrid, /beta synthetic private fixture/);
    assert.doesNotMatch(hybrid, /Missing/);
    assert.equal(await run(() => rag.processHybrid('Missing','',one,'probe',3)), '');
    assert.throws(() => run(() => execution.currentCoreNativeAuthority().assert('diaries','Beta')), {
        code:'CORE_NATIVE_CAPABILITY_DENIED'
    });
    const textOnly = fn => execution.runCoreTurn({
        workId:'compaction', textOnly:true, fence:() => {}, signal:controller.signal
    }, fn);
    const beforeCompaction = embeds;
    await assert.rejects(textOnly(() => runtime.search('probe',{libraries:['Alpha']})), {
        code:'CONTROLLED_TEXT_TOOLS_FORBIDDEN'
    });
    await assert.rejects(textOnly(() => runtime.searchBytes(vec,{libraries:['Alpha']})), {
        code:'CONTROLLED_TEXT_TOOLS_FORBIDDEN'
    });
    assert.doesNotMatch(await textOnly(() => rag.processHybrid('Beta','',one,'probe',3)), /beta synthetic private fixture/);
    assert.equal(embeds,beforeCompaction);
    cancelDuringEmbed = true;
    await assert.rejects(run(() => runtime.search('probe',{libraries:['Alpha']})), {
        code:'NATIVE_EXECUTION_CANCELLED'
    });
});

test('native diary manager lists only the already authorized diary and skips escaping links', async t => {
    const manager = require('../Plugin/DailyNoteManager/daily-note-manager');
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'parity-diary-manager-'));
    const previous=process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH=root;
    t.after(async()=>{
        await manager.shutdown();
        if (previous===undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH=previous;
        fs.rmSync(root,{recursive:true,force:true});
    });
    for(const [name,text] of [['Granted','authorized content'],['Outside','private content']]){
        fs.mkdirSync(path.join(root,name));
        fs.writeFileSync(path.join(root,name,'2026-12-02-entry.txt'),text);
    }
    fs.symlinkSync(path.join(root,'Outside','2026-12-02-entry.txt'),path.join(root,'Granted','2026-12-02-alias.txt'));
    manager.initialize({});
    const coreNativeAuthority=grants.createWorkAuthority(()=>({diaries:['Granted']}),'fixture','agent',()=>{});
    const list=folder=>execution.runCoreTurn({workId:'fixture',coreNativeAuthority},()=>manager.processToolCall({
        command:'list',folder,startDate:'2026-12-01',endDate:'2026-12-03'
    }));
    const result=await list('Granted');
    assert.match(result.result,/authorized content/);
    assert.doesNotMatch(result.result,/private content|alias\.txt/);
    await assert.rejects(list('Outside'),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    await assert.rejects(execution.runCoreTurn({workId:'fixture',coreNativeAuthority}, () =>
        manager.processToolCall({command:'organize', folder:'Granted'})), grants.isDeniedBeforeEffect);
});

test('native diary association checks the source and recall scope before query dispatch', async t => {
    const discovery = require('../modules/associativeDiscovery');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-diary-association-'));
    const originalManager = discovery.kbm;
    t.after(() => {
        discovery.kbm = originalManager;
        fs.rmSync(root, { recursive: true, force: true });
    });
    for (const folder of ['Granted', 'Outside']) {
        fs.mkdirSync(path.join(root, folder));
        for (const name of ['seed.txt', 'result.txt']) fs.writeFileSync(path.join(root, folder, name), name);
    }
    fs.symlinkSync(path.join(root, 'Outside', 'seed.txt'), path.join(root, 'Granted', 'alias.txt'));
    const queryScopes = [];
    discovery.kbm = {
        config: { rootPath: root, dimension: 2 },
        listDistinctDiaries: async () => ['Granted', 'Outside'],
        getChunksByFilePaths: async () => [{ vector: [1, 0] }],
        executeNativeRiverQuery: async (_, { diaryNames }) => {
            queryScopes.push(diaryNames);
            return { results: [
                { sourceFile: 'Granted/result.txt', text: 'granted result', score: 0.9 },
                { sourceFile: 'Outside/result.txt', text: 'outside result', score: 0.8 },
            ] };
        },
    };
    t.mock.method(discovery, '_getFileVectorFromDb', async () => new Float32Array([1, 0]));
    const authority = grants.createWorkAuthority(() => ({ diaries: ['Granted'] }), 'fixture', 'agent', () => {});
    const run = args => execution.runCoreTurn({ workId: 'fixture', coreNativeAuthority: authority }, () => discovery.discover(args));
    for (const args of [
        { sourceFilePath: 'Outside/seed.txt' },
        { sourceFilePath: 'Granted/alias.txt' },
        { sourceFilePath: 'Granted/seed.txt', range: ['Granted', 'Outside'] },
    ]) await assert.rejects(run(args), grants.isDeniedBeforeEffect);
    assert.deepEqual(queryScopes, []);
    const result = await run({ sourceFilePath: 'Granted/seed.txt' });
    assert.deepEqual(queryScopes, [['Granted']]);
    assert.deepEqual(result.results.map(entry => entry.path), ['Granted/result.txt']);
    assert.deepEqual(result.metadata.range, ['Granted']);
});
