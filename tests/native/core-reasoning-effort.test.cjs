'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {BOX, host, localProvider, coreFixture, wait} = require('./fixtures/coreSingleHarness.cjs');
const {chatReasoningEffort} = require(BOX+'/modules/chatReasoningEffort');
const model = 'doubao-seed-2.1-pro';
const Router = require(BOX+'/modules/semanticModelRouter');
function router() {
    const r=new Router();
    const routes=['low','medium','high'].map(level=>({name:level,model,description:level,reasoning_effort:level}));
    r.config=r.normalizeConfig({defaultPreset:'direct', presets:{
        direct:{effortAgent:'fixture',defaultModel:model,defaultReasoningEffort:'low',routes}
    }});
    return r;
}

test('use effort only for an opted-in direct personal conversation on the selected host model',t=>{
    const req={topic:{ownerType:'agent',ownerId:'fixture'},actor:{kind:'desktop'},config:{model},options:{},text:'早餐想吃什么？'};
    const semanticModelRouter=router();
    const check=(extra,host={semanticModelRouter})=>chatReasoningEffort({...req,...extra},host);
    assert.deepEqual(check({}),{effortPreset:'direct'});
    for (const extra of [{actor:{kind:'dws'}},{topic:{ownerId:'other',ownerType:'agent'}},
        {topic:{ownerId:'fixture',ownerType:'group'}},{config:{model:'other'}},{config:{model,game:true}},
        {options:{flowlock:true}},{options:{externalSource:{}}},{config:{model,sponsoredByWorkId:'x'}}])
        assert.equal(check(extra),undefined);
    assert.equal(check({},{semanticModelRouter,modelRedirectHandler:{redirectModelForBackend:()=> 'other'}}),undefined);
    assert.equal(check({},{semanticModelRouter:{isRoutingModel:()=>true}}),undefined);
    for (const text of ['继续','看看这段代码','分析一下原因','长'.repeat(181)])
        assert.deepEqual(check({text,hasFiles:true}),{effortPreset:'direct'});
    assert.deepEqual(check({text:'轻量回答：什么叫架构？'}),{reasoningEffort:'low'});
    assert.deepEqual(check({text:'诺宝，深度思考：去哪？'}),{reasoningEffort:'high'});
    semanticModelRouter.config.enabled=false;
    assert.equal(check({}),undefined);
});

test('default, vector failure, recovery and unrelated model safety',async()=>{
    const r=router(), p=r.config.presets.direct;
    const req={requestedModel:'direct',messages:[{role:'user',content:'问'}]};
    assert.equal((await r.resolveRoute(req)).reasoning_effort,'low');
    const rag={getSingleEmbeddingCached:async x=>x==='问'?[1,0]:null};
    req.pluginManager={messagePreprocessors:new Map([['RAGDiaryPlugin',rag]])};
    assert.equal((await r.resolveRoute(req)).reasoning_effort,'low');
    rag.getSingleEmbeddingCached=async x=>['问','high'].includes(x)?[1,0]:[0,1];
    const plan=await r.resolveRoute(req);
    assert.equal(plan.reasoning_effort,'high');
    assert.deepEqual(plan.candidates,[model]);
    p.routes[2].model='other';
    delete p.routes[2].reasoning_effort;
    assert.equal(r.effortPresetForAgent('fixture',model),undefined);
    assert.equal((await r.resolveRoute(req)).reasoning_effort,undefined);
    assert.throws(()=>r.normalizeConfig({presets:{a:{defaultReasoningEffort:'auto'}}}),TypeError);
});

test('native provider receives one effort per admitted work with no mode leak or extra inference',async t=>{
    const provider=await localProvider(t);
    const {chat,pluginManager}=host(provider);
    chat.config.semanticModelRouter=router();
    const vectors={low:[1,0,0],medium:[0,1,0],high:[0,0,1]};
    pluginManager.messagePreprocessors.set('RAGDiaryPlugin',{
        getSingleEmbeddingCached:async x=>vectors[x] || (x.includes('早上好') ? vectors.high : vectors.medium)
    });
    const f=await coreFixture(t,chat);
    const {route}=await f.define({config:{name:'Fixture',systemPrompt:'Fixture.',streamOutput:false,model}});
    const phone=await f.mobile();
    for (const [text,level] of [['早上好','high'],['需要仔细分析这个方案','medium'],['轻量回答：你好','low']]){
        const body={requestId:randomUUID(),text};
        const work=await phone.call(route+'/send',body,202);
        await wait(()=>f.core.store.work(work.id).status==='completed','answer');
        const saved=JSON.parse(f.core.store.work(work.id).frozen_config_json);
        if(level==='low') assert.equal(saved.reasoningEffort,level);
        else assert.equal(saved.effortPreset,'direct');
        assert.equal(provider.calls.at(-1).reasoning_effort,level);
        assert.equal(provider.calls.at(-1).model,model);
        assert.equal((await phone.call(route+'/send',body,202)).id,work.id);
    }
    assert.equal(provider.calls.length,3);
});

test('owner effort: no fictitious user on wake, route only the signed goal without changing model',async()=>{
    const {ownerEffort}=require(BOX+'/modules/chatReasoningEffort');
    const inputs=[];
    const host={semanticModelRouter:router(),pluginManager:{messagePreprocessors:new Map([['RAGDiaryPlugin',{
        getSingleEmbeddingCached:async text=>{inputs.push(text);return text==='low'?[1,0,0]:text==='medium'?[0,1,0]:[0,0,1];}
    }]])}};
    assert.equal(await ownerEffort(host,'fixture',model),'low');
    assert.deepEqual(inputs,[]);
    assert.equal(await ownerEffort(host,'fixture',model,'signed goal'),'high');
    assert.ok(inputs.includes('signed goal'));
    const count=inputs.length;
    assert.equal(await ownerEffort(host,'fixture','other','goal'),undefined);
    assert.equal(await ownerEffort(host,'other',model,'goal'),undefined);
    assert.equal(inputs.length,count);
});
