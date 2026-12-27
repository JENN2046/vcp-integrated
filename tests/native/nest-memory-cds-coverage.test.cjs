const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const BOX=process.env.VCP_TEST_SERVER || path.resolve(__dirname,'../../apps/server');
const {CoreCdsIndex}=require(BOX+'/core/cdsIndex');

for(const [name,stats,code] of [
    ['invalid',{filesInvalid:1,repairsPending:false},'CORE_CDS_RECONCILE_INCOMPLETE'],
    ['pending',{filesInvalid:0,repairsPending:true},'CORE_CDS_RECONCILE_INCOMPLETE'],
    ['unknown',undefined,'CORE_CDS_RECONCILE_UNKNOWN'],
])test('CDS '+name+' reconcile never claims coverage or caches sequence; identical sequence retries',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nest-coverage-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    let reconciles=0,searches=0,reads=0;
    const index=new CoreCdsIndex(dir);
    const client={
        reconcile:async()=>({stats:++reconciles===1?stats:{filesInvalid:0,repairsPending:false}}),
        searchMemories:async()=>{searches++;return {windows:[]};}
    };
    index.client=async()=>client;
    const topic={ownerType:'agent',ownerId:'owner',key:'current'};
    const rows=()=>[{id:'current',name:'current',sequence:3,readMessages(){reads++;return [{id:'m',content:'fixture'}];}}];
    await assert.rejects(index.search(topic,rows,{excludeCurrentTopic:true}),{code});
    assert.equal(index.applied.size,0);
    assert.equal(searches,0);
    const response=await index.search(topic,rows,{excludeCurrentTopic:true});
    assert.equal(reconciles,2);
    assert.equal(reads,2);
    assert.equal(response.coverage.readableTopics,1);
    assert.equal(response.coverage.searchedTopics,0);
    assert.match(response.coverage.version,/^[a-f0-9]{16}$/);
    await index.search(topic,rows,{excludeCurrentTopic:true});
    assert.equal(reconciles,2);
    assert.equal(reads,2);
});
test('CDS accepted incremental ingest with repair pending is not cached; retry rebuilds authoritative snapshot',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'nest-coverage-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    let seq=1,reconciles=0,ingests=0,searches=0;
    const index=new CoreCdsIndex(dir), client={
        reconcile:async()=>{reconciles++;return {stats:{filesInvalid:0,repairsPending:false}};},
        ingestHistoryPath:async()=>{ingests++;return {accepted:true,historyRepairPending:true};},
        searchMemories:async()=>{searches++;return {windows:[]};}
    };
    index.client=async()=>client;
    const topic={ownerType:'agent',ownerId:'owner',key:'current'};
    const rows=()=>[{id:'current',name:'current',sequence:seq,readMessages:()=>[{id:'m',content:'fixture '+seq}]}];
    const original=await index.search(topic,rows,{});
    seq=2;
    await assert.rejects(index.search(topic,rows,{}),{code:'CORE_CDS_INGEST_INCOMPLETE'});
    assert.equal(index.applied.size,0);
    assert.equal(ingests,1);
    assert.equal(searches,1);
    const recovered=await index.search(topic,rows,{});
    assert.equal(reconciles,2);
    assert.notEqual(recovered.coverage.version,original.coverage.version);
});
