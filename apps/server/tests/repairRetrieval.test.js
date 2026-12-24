'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const root = require('node:fs').mkdtempSync(path.join(os.tmpdir(), 'synthetic-retrieval-'));
process.env.RAG_NATIVE_STATE_DIR = path.join(root,'rag');
process.env.KNOWLEDGEBASE_ROOT_PATH = path.join(root,'notes');
const diary = process.env.KNOWLEDGEBASE_ROOT_PATH;
test.after(()=>fs.rm(root,{recursive:true,force:true}));
function plugin(name,input) {
    const proc=spawnSync(process.execPath,[path.resolve(__dirname,'../Plugin',name,name+'.js')],{
        cwd:root, input:JSON.stringify(input),encoding:'utf8',timeout:10000,
        env:{PATH:process.env.PATH,HOME:root,TMPDIR:root,KNOWLEDGEBASE_ROOT_PATH:diary,
            RAG_NATIVE_STATE_DIR:process.env.RAG_NATIVE_STATE_DIR}
    });
    assert.equal(proc.status,0,proc.stderr);
    return JSON.parse(proc.stdout);
}

test('Admin, RAG and ThoughtClusterManager resolve one generation while optional word groups can be removed',async t=>{
    const express=require('express'), app=express();
    app.use(express.json(),require('../routes/admin/rag')({dailyNoteRootPath:diary}));
    const s=app.listen(0,'127.0.0.1');
    t.after(()=>s.close());
    await once(s,'listening');
    const url='http://127.0.0.1:'+s.address().port+'/thinking-chains';
    assert((await (await fetch(url)).json()).chains.default);
    const body={chains:{default:{clusters:['回声簇']}}};
    const post=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(post.status,200);
    assert.deepEqual(await (await fetch(url)).json(),body);
    const Meta=require('../Plugin/RAGDiaryPlugin/MetaThinkingManager');
    const manager=new Meta({});
    await manager.loadConfig();
    assert.deepEqual(manager.metaThinkingChains,body);
    await fs.mkdir(path.join(diary,'回声簇'),{recursive:true});
    await fs.writeFile(path.join(diary,'回声簇','note.md'),'SYNTHETIC-LIGHTHOUSE');
    assert.equal(plugin('ThoughtClusterManager',{command:'ListClusters',clusterName:'Other'}).status,'error');
    const list=()=>plugin('ThoughtClusterManager',{command:'ListClusters',chainName:'default'});
    assert.match(list().result,/SYNTHETIC-LIGHTHOUSE/);
    await fs.unlink(path.join(diary,'回声簇','note.md'));
    assert.doesNotMatch(list().result,/SYNTHETIC-LIGHTHOUSE/);
    const groups=path.join(root,'rag','semantic_groups.json');
    const memo=require('../Plugin/LightMemo/LightMemo');
    const tokens=()=>require('../Plugin/LightMemo/queryTokens').buildQueryTokens(memo,'lighthouse',true).queryTokens;
    await memo.initialize({},{});
    assert.deepEqual(tokens(),['lighthouse']);
    await fs.writeFile(groups,JSON.stringify({groups:{sea:{words:['lighthouse','beacon']}}}));
    const Groups=require('../Plugin/RAGDiaryPlugin/SemanticGroupManager');
    await fs.mkdir(path.join(root,'rag','semantic_vectors'));
    const same=new Groups({getSingleEmbeddingCached: async () => [1,0]}, {defer:true});
    await same.loadGroups();
    assert.deepEqual(same.groupVectorCache.get("sea"),[1,0]);
    await memo.initialize({},{});
    assert.deepEqual(tokens(),same.groups.sea.words);
    await fs.unlink(groups);
    await memo.loadSemanticGroups();
    assert.deepEqual(tokens(),['lighthouse']);
});

test('platform search binaries find synthetic code and diary text and enforce current diary access',async t=>{
    await fs.writeFile(path.join(root,'package.json'),'{"private":true}');
    await fs.writeFile(path.join(root,'color.js'),'const signal = "AQUAMARINE";');
    assert.match(JSON.stringify(plugin('CodeSearcher',{query:'AQUAMARINE',include:'*.js'})),/color.js/);
    const reader=require('../Plugin/DailyNoteSearcher/DailyNoteSearcher');
    const {createGrantReader,createWorkAuthority}=require('../core/nativeCapabilityGrants');
    const native=require('../modules/requestExecutionContext');
    const socket=net.createServer().listen(0,'127.0.0.1');
    await once(socket,'listening');
    const port=socket.address().port;
    await new Promise(resolve=>socket.close(resolve));
    t.after(()=>reader.shutdown());
    await reader.initialize({DAILY_NOTE_SEARCHER_PORT:port});
    const folder='Beacon';
    await fs.mkdir(path.join(diary,folder),{recursive:true});
    const file=path.join(diary,folder,'sample.md');
    await fs.writeFile(file,'AQUAMARINE lighthouse');
    const grant=async diaries=>{
        await fs.writeFile(root+'/pending',JSON.stringify({version:1,workspace:'fixture',agents:{reader:{diaries}}}),{mode:0o600});
        await fs.rename(root+'/pending',root+'/native-capability-grants.json');
    };
    await grant([folder]);
    const read=createGrantReader(root);
    const query=()=>native.runCoreTurn({workId:'test',signal:new AbortController().signal,fence(){},
        coreNativeAuthority:createWorkAuthority(read,'fixture','reader',()=>{})},()=>
        reader.processToolCall({folder,query:'AQUAMARINE'}));
    assert.match(JSON.stringify(await query()),/sample.md/);
    await grant([]);
    await assert.rejects(query(),/CAPABILITY_(DENIED|REVOKED)/);
    await fs.unlink(file);
    await grant([folder]);
    assert.doesNotMatch(JSON.stringify(await query()),/sample.md/);
});

test('mismatched signature or dimensions cannot replace a previous generation of derived vectors',async t=>{
    const root2=await fs.mkdtemp(path.join(root,'signature-'));
    const prev=process.env.RAG_NATIVE_STATE_DIR;
    t.after(()=>{process.env.RAG_NATIVE_STATE_DIR=prev;});
    process.env.RAG_NATIVE_STATE_DIR=root2;
    const Groups=require('../Plugin/RAGDiaryPlugin/SemanticGroupManager');
    const Meta=require('../Plugin/RAGDiaryPlugin/MetaThinkingManager');
    const write=(name,data)=>fs.writeFile(path.join(root2,name),JSON.stringify(data));
    await write('meta_thinking_chains.json',{chains:{Ocean:{clusters:['回声簇']}}});
    await write('semantic_groups.json',{groups:{sea:{words:['beacon']}}});
    await fs.mkdir(root2+'/semantic_vectors');
    let calls=0;
    async function load(modelSig,dimension) {
        const rag={vectorDBManager:{config:{modelSig,dimension}},getSingleEmbeddingCached:async()=>{calls++;return [0,1];}};
        const g=new Groups(rag,{defer:true}), m=new Meta(rag);
        await g.loadGroups();
        await m.loadConfig();
        return [g.groupVectorCache.size,Object.keys(m.metaChainThemeVectors).length];
    }
    assert.deepEqual(await load('A',2),[1,1]);
    const bytes=()=>Promise.all(['semantic_groups.json','meta_chain_vector_cache.json'].map(f=>fs.readFile(root2+'/'+f)));
    const before=await bytes();
    assert.deepEqual(await load('B',2),[0,0]);
    assert.deepEqual(await load('A',3),[0,0]);
    assert.deepEqual(await load('A',2),[1,1]);
    assert.equal(calls,2);
    assert.deepEqual(await bytes(),before);
});
