'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createGrantReader, createWorkAuthority } = require('../core/nativeCapabilityGrants');
const execution = require('../modules/requestExecutionContext');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'memory-recall-'));
    const diary = 'Private';
    const relative = diary + '/event.txt';
    const source = path.join(root, relative);
    const content = 'synthetic receipt D84';
    fs.mkdirSync(path.dirname(source));
    fs.writeFileSync(source, content);
    const grant = diaries => fs.writeFileSync(path.join(root,'native-capability-grants.json'),
        JSON.stringify({version:3,workspace:'personal',agents:{Reader:{diaries}}}), {mode:0o600});
    grant([diary]);
    const reader = createGrantReader(root, () => true);
    const run = (fn, id='Reader', workspace='personal') => execution.runCoreTurn({
        coreNativeAuthority:createWorkAuthority(reader,workspace,id,()=>{},{kind:'owner'})
    },fn);
    t.after(() => fs.rmSync(root,{recursive:true,force:true}));
    return {root,diary,relative,source,content,grant,run};
}

test('AIMemo does not reuse a summary after the source disappears or the scope changes', async t => {
    const {root,diary,source,content,grant,run} = fixture(t);
    const previous = process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH = root;
    t.after(() => {
        if (previous === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = previous;
    });
    const Cache = require('../Plugin/RAGDiaryPlugin/CacheManager');
    const Memo = require('../Plugin/RAGDiaryPlugin/AIMemoHandler');
    const cache = new Cache();
    cache.createCache('aimemo');
    const memo = new Memo({},cache);
    memo.config = {model:'fixture',url:'fixture',apiKey:'fixture',maxTokensPerBatch:60000};
    memo.promptTemplate = 'fixture';
    let calls = 0;
    memo._processSingleAggregated = async (_,files) => {
        calls++;
        return {content:'summary '+files[0].content};
    };
    const query = () => memo.processAIMemoAggregated([diary],'receipt','','receipt');
    assert.match(await query(),/D84/);
    assert.match(await query(),/D84/);
    assert.equal(calls,1);
    assert.match(await run(query),/D84/);
    fs.unlinkSync(source);
    assert.doesNotMatch(await run(query),/D84/);
    fs.writeFileSync(source,'replacement C12');
    assert.match(await run(query),/C12/);
    assert.doesNotMatch(await run(query,'Other'),/D84|C12/);
    assert.doesNotMatch(await run(query,'Reader','elsewhere'),/D84|C12/);
    grant([]);
    assert.doesNotMatch(await run(query),/D84|C12/);
    assert.equal(calls,3);
    grant([diary]);
    const plus = () => memo.processAIMemoPlusAggregated([diary],'receipt','','receipt',null,{
        sourceFiles:[{dbName:diary,name:'event.txt',content:'replacement C12'}]
    });
    for (const [request,change] of [[query,()=>fs.unlinkSync(source)], [plus,()=>grant([])]]) {
        fs.writeFileSync(source,'replacement C12');
        const started = Promise.withResolvers();
        const response = Promise.withResolvers();
        memo._processSingleAggregated = async () => { started.resolve(); return response.promise; };
        const pending = run(request);
        await started.promise;
        change();
        response.resolve({content:'in-flight summary C12'});
        assert.doesNotMatch(await pending,/C12/);
        assert.equal(cache.getStats('aimemo').size,1);
    }
    assert.doesNotMatch(await run(plus),/C12/);
});

test('Core private diary source changes override stale Vexus rows',async t => {
    const {root,diary,relative,source,content,grant,run} = fixture(t);
    const {VexusIndex,NativeKnowledgeRuntime} = require('../rust-vexus-lite');
    const dbPath = path.join(root,'memory.sqlite');
    function open() {
        const runtime = new NativeKnowledgeRuntime(new VexusIndex(4,32));
        runtime.openAndInitStore(dbPath);
        return runtime;
    }
    open().shutdown();
    const db = new (require('better-sqlite3'))(dbPath);
    try {
        db.prepare('INSERT INTO files(id,path,diary_name,checksum,mtime,size,updated_at) VALUES(1,?,?,?,0,0,1)')
            .run(relative,diary,createHash('md5').update(content).digest('hex'));
        db.prepare('INSERT INTO chunks(id,file_id,chunk_index,content,vector) VALUES (8,1,0,?,?)')
            .run(content, Buffer.from(new Float32Array([1,0,0,0]).buffer));
    } finally {db.close();}
    let runtime = open();
    t.after(()=>runtime.shutdown());
    const manager = Object.create(require('../KnowledgeBaseManager'));
    Object.assign(manager,{dbPath,config:{rootPath:root,dimension:4},nativeKnowledgeRuntime:runtime});
    const recall = async () => ({
        scope:await manager.getFileIdsByDiaries([diary]),
        ids:(await manager.hydrateChunksByIds([8])).map(r=>r.text),
        paths:(await manager.hydrateChunksByFilePaths([relative])).map(r=>r.text),
        stars:(await manager.readMetaStarPool([diary])).rows.map(r=>r.fileId)
    });
    const available = {scope:[1],ids:[content],paths:[content],stars:[1]};
    const empty = {scope:[],ids:[],paths:[],stars:[]};
    assert.deepEqual(await run(recall),available);
    const Meta = require('../Plugin/RAGDiaryPlugin/MetaThinkingManager');
    const meta = new Meta({});
    const pool = () => meta._v3LoadStarPoolCache(manager,[diary],null);
    assert.ok(await run(pool));
    assert.equal(await run(() => meta._v3LoadStarPoolCache({dbPath},[diary],null)),null);
    fs.unlinkSync(source);
    assert.equal(await run(pool),null);
    assert.deepEqual(await recall(),available);
    assert.deepEqual(await run(recall),empty);
    runtime.shutdown();
    runtime = open();
    manager.nativeKnowledgeRuntime = runtime;
    assert.deepEqual(await run(recall),empty);
    fs.writeFileSync(source,'superseded');
    assert.deepEqual(await run(recall),empty);
    fs.writeFileSync(source,content);
    assert.deepEqual(await run(recall),available);
    assert.deepEqual(await run(recall,'Other'),empty);
    assert.deepEqual(await run(recall,'Reader','other'),empty);
    grant([]);
    assert.deepEqual(await run(recall),empty);
});

test('AIMemo+ pins the first source before the second diary is collected, including LightMemo fallback',async t => {
    const {root,diary,source,content,grant,run} = fixture(t);
    const previous = process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH = root;
    t.after(() => {
        if (previous === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = previous;
    });
    const Memo = require('../Plugin/RAGDiaryPlugin/AIMemoHandler');
    const Cache = require('../Plugin/RAGDiaryPlugin/CacheManager');
    const rag = new (require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin').constructor)();
    const memo = rag.aiMemoHandler = new Memo(rag,new Cache());
    memo.config = {model:'fixture',url:'fixture',apiKey:'fixture',maxTokensPerBatch:60000};
    memo.promptTemplate = 'fixture';
    let calls = 0;
    memo._processSingleAggregated = async (_,files) => {
        calls++;
        return {content:'summary '+files[0].content};
    };
    grant([diary,'Control']);
    fs.mkdirSync(path.join(root,'Control'));
    fs.writeFileSync(path.join(root,'Control','ref.txt'),'safe');
    let change;
    rag._processRAGPlaceholder = async ({dbName}) => {
        if(dbName === diary) return [{text:fs.readFileSync(source,'utf8')}];
        change?.();
        return [{text:'safe'}];
    };
    const grouped = () => rag._processSingleSystemMessage('[[Private|Control日记本::AIMemo+]]',
        [1],'receipt','','receipt',5,[],new Set(),true);
    assert.match(await run(grouped),/D84/);
    for (change of [()=>fs.unlinkSync(source),()=>fs.writeFileSync(source,'replacement'),()=>grant(['Control'])]) {
        fs.writeFileSync(source,content);
        assert.doesNotMatch(await run(grouped),/D84/);
        assert.equal(calls,1);
    }
    grant([diary]);
    const light = new (require('../Plugin/LightMemo/LightMemo').constructor)();
    light.aiMemoBridge = require('../Plugin/RAGDiaryPlugin/AIMemoBridge')(rag);
    light.getSingleEmbedding = async () => [1];
    light.vectorDBManager = {
        executeLightMemoQuery:async () => ({results:[{id:8,text:content,dbName:diary,sourceFile:source}]}),
        hydrateChunksByIds:async () => fs.existsSync(source) ? [{id:8,text:content,diaryName:diary}] : []
    };
    const search = () => light.handleSearch({folder:diary,query:'receipt',aimemo:true,engineMode:'knn'});
    assert.match(await run(search),/summary .*D84/);
    assert.equal(calls,2);
    memo._processSingleAggregated = async () => {
        calls++;
        fs.unlinkSync(source);
        return {content:'stale summary D84'};
    };
    assert.doesNotMatch(await run(search),/D84/);
    assert.equal(calls,3);
    assert.doesNotMatch(await run(search),/D84/);
    assert.equal(calls,3);
});

test('LightMemo rechecks ranked hits before later batches, summaries and display',async t => {
    const {root,diary,source,content,run} = fixture(t);
    const other = path.join(root,diary,'control.txt');
    fs.writeFileSync(other,'safe control');
    const light = new (require('../Plugin/LightMemo/LightMemo').constructor)();
    light.getSingleEmbedding = async () => [1];
    const rows = [
        {id:8,fileId:1,text:content,dbName:diary,sourceFile:source},
        {chunkId:9,fileId:2,text:'safe control',dbName:diary,sourceFile:other}
    ];
    light.vectorDBManager = {
        config:{rootPath:root},
        executeLightMemoQuery:async () => ({results:rows.map(r=>({...r})),comparisonPool:rows}),
        hydrateChunksByIds:async ids => rows.filter(r=>ids.includes(r.id ?? r.chunkId) && fs.existsSync(r.sourceFile))
            .map(r=>({...r,id:r.id ?? r.chunkId,diaryName:diary,sourceFile:path.relative(root,r.sourceFile)}))
    };
    light.rerankConfig = {url:'http://127.0.0.1/',model:'fixture',apiKey:'fixture',
        maxTokens:512,maxConcurrentRequests:1,maxDocumentsPerRequest:1};
    const sent = [];
    t.mock.method(require('axios'),'post',async (_,body) => {
        sent.push(body.documents);
        await Promise.resolve();
        fs.rmSync(source,{force:true});
        return {data:{results:[{index:0,relevance_score:0.9}]}};
    });
    const args = {folder:diary,query:'receipt',engineMode:'knn',k:2};
    const search = opts => run(()=>light.handleSearch({...args,...opts}));
    const first = await search({rerank:true});
    assert.deepEqual(sent,[[content],['safe control']]);
    assert.doesNotMatch(first,/D84/);
    assert.match(first,/safe control/);
    rows.reverse();
    fs.writeFileSync(source,content);
    sent.length=0;
    await search({rerank:true});
    assert.deepEqual(sent,[['safe control']]);
    let jevCalls=0;
    light.jevClient = {isConfigured:()=>true,decide:async () => {
        jevCalls++;
        await Promise.resolve();
        fs.unlinkSync(source);
        return {answers:{best_memory:{choice:'doc_001',probabilities:{doc_000:0.1,doc_001:0.9}}}};
    }};
    fs.writeFileSync(source,content);
    const jev = await search({jev:true});
    assert.equal(jevCalls,1);
    assert.doesNotMatch(jev,/D84/);
    assert.match(jev,/safe control/);
    const summaries = [];
    light._summarizeWithAIMemo = async ({results}) => {
        summaries.push(results.map(row=>row.text));
        await Promise.resolve();
        fs.unlinkSync(other);
        return 'stale summary';
    };
    fs.writeFileSync(source,content);
    const summary = await search({jev:true,aimemo:true});
    assert.equal(jevCalls,2);
    assert.deepEqual(summaries,[['safe control']]);
    assert.doesNotMatch(summary,/stale summary|safe control|D84/);
    fs.writeFileSync(source,content);
    fs.writeFileSync(other,'safe control');
    const comparison = await run(()=>light.handleMemoryAB(args));
    assert.match(comparison,/来源已变化/);
    assert.equal(jevCalls,2);
});
