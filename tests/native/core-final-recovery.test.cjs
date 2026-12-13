'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {BOX,wait,host,localProvider,coreFixture}=require('./fixtures/coreSingleHarness.cjs');
const execution=require(BOX+'/modules/requestExecutionContext');
async function scenario(t,tool=true){
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat);
    const topic=await f.define({});
    const phone=await f.mobile();
    let calls=0;
    const original=chat.executeTurn.bind(chat);
    if(tool)chat.executeTurn=async(...args)=>{
        execution.assertDispatch();
        await execution.runToolInvocation({pluginName:'FixtureOnce'},async()=>{calls++;return 'returned';});
        return original(...args);
    };
    const send=(expected=202)=>phone.call(topic.route+'/send',{requestId:randomUUID(),text:'synthetic once'},expected);
    const view=async id=>(await phone.call(topic.route+'/works')).works.find(w=>w.id===id);
    return {f,topic,phone,send,view,provider,calls:()=>calls};
}

for(const tool of [true,false])test('failed final staging preserves the fence only after tool dispatch / '+tool,async t=>{
    const {f,send,view,calls,provider}=await scenario(t,tool);
    const store=f.core.store;
    let writes=0;
    store.saveFinal=()=>{writes++;throw Object.assign(Error('synthetic lock'),{code:'SQLITE_BUSY'});};
    const {id}=await send();
    await wait(()=>writes===2&&!f.core.runner.running.size,'terminal classification');
    const first=await view(id);
    assert.equal(store.work(id).pending_final_json,null);
    if(!tool){assert.equal(first.status,'failed');return;}
    const res=await send(first.status==='review_required'?409:202);
    if(res.id)await wait(()=>calls()===2&&!f.core.runner.running.size,'pre-fix second execution');
    console.log('STAGING',JSON.stringify({first:first.status,tool:first.tools[0].status,code:first.errorCode,writes,calls:calls(),second:res.id?'accepted':res.error?.code}));
    assert.equal(first.status,'review_required');
    assert.equal(first.errorCode,'CORE_FINAL_NOT_STORED');
    assert.equal(first.tools[0].status,'returned');
    assert.equal(res.error.code,'WORK_REVIEW_REQUIRED');
    assert.equal(writes,2);
    assert.equal(calls(),1);
    assert.equal(provider.calls.length,1);
    await f.restart();
    assert.equal(f.core.store.work(id).status,'review_required');
    await send(409);
    assert.equal(calls(),1);
});
