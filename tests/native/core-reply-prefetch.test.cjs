'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const { randomUUID }=require('node:crypto');
const { BOX,host,coreFixture,wait,localProvider }=require('./fixtures/coreSingleHarness.cjs');
const root=BOX+'/Plugin/RAGDiaryPlugin';
const service=require(root+'/EmbeddingService');
const Cache=require(root+'/CacheManager');
const {sanitizeForEmbedding}=require(root+'/TextSanitizer');

function fixture(embed){
    const cacheManager=new Cache();
    cacheManager.createCache('embedding');
    return { cacheManager, pendingEmbeddingRequests:new Map(), sanitizeForEmbedding,
        _findFuzzyEmbeddingFromCache:()=>null, _rememberEmbeddingText(){},
        getSingleEmbedding:embed,
        getSingleEmbeddingCached(text,opts){return service.getSingleEmbeddingCached(this,text,opts);} };
}
test('native prefetch shares projected cache keys and pending work with a live role-aware read',async()=>{
    const sent=[];
    let resolve;
    const rag=fixture(t=>{sent.push(t);return new Promise(r=>{resolve=r;});});
    const answer='早上好，去河边吧。';
    const warming=service.prefetchReply(rag,'<think>\ninternal-only\n</think>\n'+answer+'\n[[VCP调用结果信息汇总: [HIDDEN] private VCP调用结果结束]]');
    assert.deepEqual(sent,[answer]);
    const stats={};
    const next=rag.getSingleEmbeddingCached(answer,{contextRole:'assistant',stats});
    assert.equal(stats.source,'pending');
    resolve([1,2]);await warming;
    assert.deepEqual(await next,[1,2]);
    assert.deepEqual(await rag.getSingleEmbeddingCached(answer,{contextRole:'assistant',stats}),[1,2]);
    assert.equal(stats.source,'hit');
    assert.equal(sent.length,1);
    assert.equal(rag.pendingEmbeddingRequests.size,0);
});
test('failed prefetch cannot poison cache; edited content is a new query; raw payloads are skipped',async()=>{
    const sent=[];
    const rag=fixture(async t=>{sent.push(t);return sent.length===1?null:[2,1];});
    for (const value of [undefined,' ','<<<[TOOL_REQUEST]>>> note','data:image/png;base64,AABC', '<think>\ninternal-only'])
        await service.prefetchReply(rag,value);
    assert.equal(sent.length,0);
    await service.prefetchReply(rag,'hello');
    assert.equal(rag.pendingEmbeddingRequests.size,0);
    await rag.getSingleEmbeddingCached('hello',{contextRole:'assistant'});
    await rag.getSingleEmbeddingCached('edited',{contextRole:'assistant'});
    assert.deepEqual(sent,['hello','hello','edited']);
});
test('only the opted-in owner with semantic retrieval can warm a durable answer, never block its settlement',async t=>{
    const old=process.env.VCP_RAG_PREFETCH_AGENT;
    process.env.VCP_RAG_PREFETCH_AGENT='fixture';
    t.after(()=>{if(old===undefined)delete process.env.VCP_RAG_PREFETCH_AGENT;else process.env.VCP_RAG_PREFETCH_AGENT=old});
    const provider=await localProvider(t);
    const {chat,pluginManager:pm}=host(provider);
    const seen=[];
    let semantic=true,release;
    const pending=new Promise(r=>{release=r});
    t.after(()=>release());
    pm.plugins.set('RAGDiaryPlugin',{name:'RAGDiaryPlugin'});
    pm.preprocessorOrder.push('RAGDiaryPlugin');
    pm.messagePreprocessors.set('RAGDiaryPlugin',{processMessages(ms,conf){
        if(semantic && conf.replyEmbedding)conf.replyEmbedding.prepare=async text=>{
            seen.push([text,f.core.store.db.prepare("SELECT count(*) n FROM works WHERE status='completed'").get().n]);
            await pending;
        };
        return ms;
    }});
    const f=await coreFixture(t,chat,{jevService:null});
    const phone=await f.mobile();
    const one=await f.define({ownerId:'fixture',config:{model:'synthetic',systemPrompt:'Fixture',name:'fixture',streamOutput:false}});
    const other=await f.define({ownerId:'other',config:{model:'synthetic',systemPrompt:'Other',name:'other',streamOutput:false}});
    async function send(topic){
        const w=await phone.call(topic.route+'/send',{requestId:randomUUID(),text:'hi'},202);
        await wait(()=>f.core.store.work(w.id).status==='completed','committed');
        await new Promise(setImmediate);
    }
    await send(one);
    await wait(()=>seen.length===1,'prefetch');
    await send(other);
    semantic=false;
    await send(one);
    assert.deepEqual(seen,[['core reply',1]]);
    assert.equal(provider.calls.length,3);
});
