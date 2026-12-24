'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {BOX, host, localProvider, coreFixture, wait} = require('./fixtures/coreSingleHarness.cjs');
const {chatReasoningEffort} = require(BOX+'/modules/chatReasoningEffort');
const model = 'doubao-seed-2.1-pro';
function enable(t) {
    const old=process.env.VCP_CHAT_EFFORT_AGENT;
    process.env.VCP_CHAT_EFFORT_AGENT='fixture';
    t.after(()=>{ if(old===undefined)delete process.env.VCP_CHAT_EFFORT_AGENT;else process.env.VCP_CHAT_EFFORT_AGENT=old; });
}

test('use effort only for an opted-in direct personal conversation on the selected host model',t=>{
    enable(t);
    const req={topic:{ownerType:'agent',ownerId:'fixture'},actor:{kind:'desktop'},config:{model},options:{},text:'早餐想吃什么？'};
    const check=(extra,host)=>chatReasoningEffort({...req,...extra},host);
    assert.equal(check({}),'low');
    for (const extra of [{actor:{kind:'dws'}},{topic:{ownerId:'other',ownerType:'agent'}},
        {topic:{ownerId:'fixture',ownerType:'group'}},{config:{model:'other'}},{config:{model,game:true}},
        {options:{flowlock:true}},{options:{externalSource:{}}},{config:{model,sponsoredByWorkId:'x'}}])
        assert.equal(check(extra),undefined);
    assert.equal(check({},{modelRedirectHandler:{redirectModelForBackend:()=> 'other'}}),undefined);
    assert.equal(check({},{semanticModelRouter:{isRoutingModel:()=>true}}),undefined);
    for (const text of ['给我一个最优解，只报数字','继续','诺宝，深度思考：今天去哪？','看看这段代码','分析一下原因','长'.repeat(181)])
        assert.equal(check({text}),'high');
    assert.equal(check({hasFiles:true}),'high');
    assert.equal(check({text:'轻量回答：什么叫架构？'}),'low');
    delete process.env.VCP_CHAT_EFFORT_AGENT;
    assert.equal(check({}),undefined);
});

test('native provider receives one effort per admitted work with no mode leak or extra inference',async t=>{
    enable(t);
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat);
    const {route}=await f.define({config:{name:'Fixture',systemPrompt:'Fixture.',streamOutput:false,model}});
    const phone=await f.mobile();
    for (const [text,level] of [['早上好','low'],['需要仔细分析这个方案','high'],['晚上好','low']]){
        const body={requestId:randomUUID(),text};
        const work=await phone.call(route+'/send',body,202);
        await wait(()=>f.core.store.work(work.id).status==='completed','answer');
        const saved=JSON.parse(f.core.store.work(work.id).frozen_config_json);
        assert.equal(saved.reasoningEffort,level);
        assert.equal(provider.calls.at(-1).reasoning_effort,level);
        assert.equal(provider.calls.at(-1).model,model);
        assert.equal((await phone.call(route+'/send',body,202)).id,work.id);
    }
    assert.equal(provider.calls.length,3);
});
