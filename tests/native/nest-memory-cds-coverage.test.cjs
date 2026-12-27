const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const BOX=process.env.VCP_TEST_SERVER || path.resolve(__dirname,'../../apps/server');
const {CoreCdsIndex}=require(BOX+'/core/cdsIndex');

const owner={ownerType:'agent',ownerId:'owner',key:'current'};
const clean={accepted:true,sourceReady:true,historyRepairPending:true};

for(const [name,unready] of [
    ['invalid',{accepted:false,sourceReady:false,historyRepairPending:false}],
    ['pending',{accepted:true,sourceReady:false,historyRepairPending:true}],
    ['unknown',{accepted:true,historyRepairPending:true}],
])test('CDS '+name+' scoped source never claims coverage or caches sequence; identical sequence retries',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nest-coverage-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    let reconciles=0,ingests=0,searches=0,reads=0;
    const index=new CoreCdsIndex(dir);
    const client={
        // Another owner has invalid data and outstanding repair. Neither is
        // evidence that this authorized source is unavailable.
        reconcile:async()=>{reconciles++;return {stats:{filesInvalid:1,repairsPending:true}};},
        ingestHistoryPath:async()=>++ingests===1?unready:clean,
        searchMemories:async()=>{searches++;return {windows:[]};}
    };
    index.client=async()=>client;
    const rows=()=>[{id:'current',name:'current',sequence:3,readMessages(){reads++;return [{id:'m',content:'fixture'}];}}];
    await assert.rejects(index.search(owner,rows,{excludeCurrentTopic:true}),{code:'CORE_CDS_RECONCILE_INCOMPLETE'});
    assert.equal(index.applied.size,0);
    assert.equal(searches,0);
    const response=await index.search(owner,rows,{excludeCurrentTopic:true});
    assert.equal(reconciles,2);
    assert.equal(ingests,2);
    assert.equal(reads,2);
    assert.equal(response.coverage.readableTopics,1);
    assert.equal(response.coverage.searchedTopics,0);
    assert.match(response.coverage.version,/^[a-f0-9]{16}$/);
    await index.search(owner,rows,{excludeCurrentTopic:true});
    assert.equal(reconciles,2);
    assert.equal(ingests,2);
    assert.equal(reads,2);
});

test('CDS accepted incremental ingest with its own repair pending is not cached; retry rebuilds authoritative snapshot',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nest-coverage-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    let seq=1,reconciles=0,ingests=0,searches=0;
    const index=new CoreCdsIndex(dir), client={
        reconcile:async()=>{reconciles++;return {stats:{filesInvalid:0,repairsPending:true}};},
        ingestHistoryPath:async()=>++ingests===2?{accepted:true,sourceReady:false,historyRepairPending:true}:clean,
        searchMemories:async()=>{searches++;return {windows:[]};}
    };
    index.client=async()=>client;
    const rows=()=>[{id:'current',name:'current',sequence:seq,readMessages:()=>[{id:'m',content:'fixture '+seq}]}];
    const original=await index.search(owner,rows,{});
    seq=2;
    await assert.rejects(index.search(owner,rows,{}),{code:'CORE_CDS_INGEST_INCOMPLETE'});
    assert.equal(index.applied.size,0);
    assert.equal(ingests,2);
    assert.equal(searches,1);
    const recovered=await index.search(owner,rows,{});
    assert.equal(reconciles,2);
    assert.equal(ingests,3);
    assert.notEqual(recovered.coverage.version,original.coverage.version);
});

test('CDS old compatible clean ingest remains usable, unready explicit receipt cannot be overridden',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nest-coverage-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const index=new CoreCdsIndex(dir);
    let seq=1,reply={accepted:true,historyRepairPending:false};
    const client={
        reconcile:async()=>({stats:{filesInvalid:0,repairsPending:false}}),
        ingestHistoryPath:async()=>reply,searchMemories:async()=>({windows:[]})
    };
    index.client=async()=>client;
    const rows=()=>[{id:'current',name:'current',sequence:seq,readMessages:()=>[]}];
    assert.equal((await index.search(owner,rows,{})).coverage.readableTopics,1);
    seq++;
    reply={accepted:true,sourceReady:false,historyRepairPending:false};
    await assert.rejects(index.search(owner,rows,{}),{code:'CORE_CDS_INGEST_INCOMPLETE'});
});

test('native CDS: broken owner A cannot stop healthy B, but A is not attested until recovered',{
    skip:!process.env.VCP_CORE_CDS_BINARY
},async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nest-coverage-native-'));
    const index=new CoreCdsIndex(dir,process.env.VCP_CORE_CDS_BINARY);
    await fs.mkdir(index.root,{recursive:true});
    t.after(async()=>{await index.close();await fs.rm(dir,{recursive:true,force:true});});
    const a={ownerType:'agent',ownerId:'scope_A',key:'a_topic'};
    const b={ownerType:'agent',ownerId:'scope_B',key:'b_topic'};
    let bad=true;
    const rowsA=()=>[{id:a.key,name:'A',sequence:1,readMessages:()=>bad?{invalid:'not an array'}:[
        {id:'recovered-a',role:'user',content:'A recovery marker',timestamp:1}
    ]}];
    const rowsB=()=>[{id:b.key,name:'B',sequence:1,readMessages:()=>[
        {id:'healthy-b',role:'user',content:'B durable blueberry',timestamp:1}
    ]}];
    await assert.rejects(index.search(a,rowsA,{query:'recovery',excludeCurrentTopic:false}));
    assert.equal(index.applied.has(a.ownerId),false);
    const actual=await index.search(b,rowsB,{query:'blueberry',excludeCurrentTopic:false});
    assert.equal(actual.coverage.readableTopics,1);
    assert.equal(actual.coverage.searchedTopics,1);
    assert.deepEqual(actual.windows.map(w=>w.topicId),[b.key]);
    assert.ok(actual.windows[0].messages.some(m=>m.msgId==='healthy-b'));
    const global=await (await index.client()).reconcile();
    assert.ok(global.stats.filesInvalid>0,'prove A is still invalid globally');
    const direct=await (await index.client()).ingestHistoryPath(path.join(index.root,'UserData',b.ownerId,'topics',b.key,'history.json'),'core');
    assert.equal(direct.accepted,true);
    assert.equal(direct.sourceReady,true);
    await assert.rejects(index.search(a,rowsA,{query:'recovery',excludeCurrentTopic:false}));
    assert.equal(index.applied.has(a.ownerId),false);
    bad=false;
    const recovered=await index.search(a,rowsA,{query:'recovery',excludeCurrentTopic:false});
    assert.equal(recovered.coverage.readableTopics,1);
    assert.deepEqual(recovered.windows.map(w=>w.topicId),[a.key]);
    assert.ok(recovered.windows[0].messages.some(m=>m.msgId==='recovered-a'));
});
