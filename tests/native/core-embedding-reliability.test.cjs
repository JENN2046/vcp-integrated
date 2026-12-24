'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { BOX } = require('./fixtures/coreSingleHarness.cjs');
const { getEmbeddingsBatch } = require(BOX + '/EmbeddingUtils');
const { DynamicToolRegistry } = require(BOX + '/modules/dynamicToolRegistry');

const quota = JSON.stringify({error:{type:'new_api_error',message:'您已达到请求数限制：1分钟内最多请求25次'}});
const response = (status, body, delay='0') => ({
    status, ok: status===200, text:async()=>body, headers:{get:name=>name==='retry-after'?delay:null}
});
const success = response(200,JSON.stringify({data:[{index:0,embedding:[1,2]}]}));
const opts = {model:'synthetic',apiUrl:'http://127.0.0.1:1',apiKey:'fixture',concurrency:1};
test('same-model retry is bounded, treats 503 quota as rate limited, respects retry-after and never retries bad credentials',async()=>{
    for (const [status,body,delay,count] of [[503,quota,'0',2],[503,'down','0',2],[502,'gateway','0',2],
        [504,'gateway','0',2],[429,'','0',2],[503,quota,'60',1],[400,'','0',1],[401,'','0',1],[403,'','0',1]]) {
        const attempts=[];
        const v=await getEmbeddingsBatch(['probe'],{...opts,fetchImpl:async(_,init)=>{
            attempts.push(JSON.parse(init.body).model);
            return attempts.length===1?response(status,body,delay):success;
        }});
        assert.deepEqual(attempts,Array(count).fill(opts.model));
        assert.deepEqual(v,count===2?[[1,2]]:[null]);
    }
    let attempts=0;
    const v=await getEmbeddingsBatch(Array(96).fill('probe'),{...opts,fetchImpl:async()=>{
        attempts++;return response(503,quota);
    }});
    assert.equal(attempts,2);
    assert.ok(v.every(item=>item===null));
});
test('native abort during backoff does not dispatch another request',async()=>{
    const c=new AbortController();
    let n=0;
    await assert.rejects(getEmbeddingsBatch(['probe'],{...opts,signal:c.signal,fetchImpl:async()=>{
        n++;setTimeout(()=>c.abort(),5);return response(503,quota,'1');
    }}),{name:'AbortError'});
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(n,1);
});
test('sparse batch replies preserve item positions in the return value and cache callback',async()=>{
    let settled;
    const v=await getEmbeddingsBatch(['a','b','c'],{...opts,onBatchComplete:e=>{settled=e.vectors;},
        fetchImpl:async()=>response(200,JSON.stringify({data:[{index:2,embedding:[3]},{index:0,embedding:[1]}]}))});
    assert.deepEqual(v,[[1],null,[3]]);
    assert.deepEqual(settled,v);
});

function fixture(t,fail=false) {
    const reg=new DynamicToolRegistry();
    t.after(()=>reg.destroy());
    reg._writeCatalog=reg._writeCategories=async()=>{};
    const kv=new Map(),batches=[],singles=[];
    const rag={
        async getSingleEmbeddingCached(s){singles.push(s);return [1,0];},
        async getBatchEmbeddingsCached(texts){batches.push(texts);return texts.map(()=>fail?null:[1,0]);}
    };
    const pm=reg.pluginManager={
        plugins:new Map(),
        vectorDBManager:{async getPluginDescriptionVector(key,provider){
            if(!kv.has(key)&&provider)kv.set(key,await provider(key));
            return kv.get(key)||null;
        }},
        messagePreprocessors:new Map([['RAGDiaryPlugin',rag]]),
        toolAvailability:m=>({location:'connection '+m.serverId}),
        getIndividualPluginDescriptions:()=>new Map([...pm.plugins.values()].map(m=>[
            'VCP'+m.name,pm.toolAvailability(m).location+'\n'+m.capabilities.invocationCommands[0].description
        ]))
    };
    const register=async(id,change=false)=>{
        for(let i=0;i<28;i++){
            const name='Tool'+i;
            pm.plugins.set(name,{name,isDistributed:true,serverId:id,platform:'darwin',description:'fixture '+name,
                capabilities:{invocationCommands:[{command:'read',description:change&&i===0?'updated':'sample'}]}});
        }
        await reg.syncFromPluginManager('register');
        await reg.flushClassificationQueue();
    };
    return {reg,register,kv,batches,singles};
}
test('desktop reconnect keeps live location but reuses classification, cold misses use one native batch',async t=>{
    const {reg,register,kv,batches,singles}=fixture(t);
    let persisted;
    reg._writeCategories=async()=>{persisted=new Map(reg.categories);};
    await register('first');
    assert.equal(batches.length,1);
    assert.equal(batches[0].length,28+reg.config.classification.categoryRules.length);
    assert.ok(batches[0].every(s=>!s.includes('connection first')));
    assert.equal(kv.size,batches[0].length);
    const original=reg.categories.get('distributed:first:Tool0');
    assert.equal(original.classifiedBy,'rag_embedding_fallback');
    await register('second');
    const current=reg.catalog.get('distributed:second:Tool0');
    assert.equal(current.sourceHash,original.sourceHash);
    assert.match(current.fullDescription,/connection second/);
    assert.equal(reg.categories.get(current.originKey).classifiedAt,original.classifiedAt);
    assert.equal(persisted.get(current.originKey).sourceHash,original.sourceHash);
    assert.equal(persisted.has('distributed:first:Tool0'),false);
    reg.categories=persisted;
    assert.equal(batches.length,1);
    await register('third',true);
    assert.equal(batches.length,2);
    assert.equal(batches[1].length,1);
    assert.match(batches[1][0],/updated/);
    assert.equal(singles.length,0);
});
test('failed background batch keeps keyword fallback without per-plugin retry storm',async t=>{
    const {reg,register,kv,batches,singles}=fixture(t,true);
    await register('first');
    assert.equal(batches.length,1);
    assert.equal(singles.length,0);
    assert.equal(kv.size,0);
    assert.equal(reg.categories.size,28);
    assert.ok([...reg.categories.values()].every(item=>item.classifiedBy==='keyword_fallback'));
});
