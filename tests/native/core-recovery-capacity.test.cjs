'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {BOX,host,localProvider,coreFixture,wait}=require('./fixtures/coreSingleHarness.cjs');
const native=require(BOX+'/modules/requestExecutionContext');

test('concurrent recovery across topics and Core instances is bounded through timeout and shutdown',{timeout:30000},async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const normal=chat.executeTurn.bind(chat);
    let tools=0,active=0,peak=0;
    const sockets=[];
    provider.setReply((_,res)=>{
        active++;peak=Math.max(peak,active);
        sockets.push(res);
        res.once('close',()=>active--);
    });
    chat.executeTurn=async(...args)=>{
        if(args[0].recoveryAdvice)return normal(...args);
        native.assertDispatch();
        const lost=Error('synthetic effect unknown');
        return native.runToolInvocation({pluginName:'FixtureOnce',unconfirmedError:lost},async()=>{
            tools++;
            throw lost;
        });
    };
    const a=await coreFixture(t,chat,{recoveryAdvice:true});
    const b=await coreFixture(t,chat,{recoveryAdvice:true});
    const clients=new Map([[a,await a.mobile()],[b,await b.mobile()]]);
    async function submit(f,n){
        const {route}=await f.define({topicId:'topic-'+n});
        const client=clients.get(f);
        const {id}=await client.call(route+'/send',{requestId:randomUUID(),text:'isolated'},202);
        return {id,status:async()=>(await client.call(route+'/works')).works[0]};
    }
    const jobs=[];
    for(let i=0;i<8;i++)jobs.push(await submit(i%2?a:b,i));
    await wait(()=>tools===8&&sockets.length===3,'three model calls');
    assert.equal(peak,3);
    assert.equal((await jobs.at(-1).status()).recovery.advice.state,'unavailable');
    assert.equal((await jobs.at(-1).status()).status,'review_required');
    a.core.beginDrain();
    await wait(()=>!a.core.runner.advice.pending.size&&active===2,'drain only its own pending call');
    const extra=await submit(b,8);
    await wait(()=>sockets.length===4,'free slot after drain');
    sockets[3].end(JSON.stringify({choices:[{message:{role:'assistant',content:'VERIFY_EFFECTS'},finish_reason:'stop'}]}));
    await wait(async()=>(await extra.status()).recovery.advice?.state==='ready','live result');
    // The original 15s deadline must also close an actual hanging HTTP request.
    await Promise.all([...b.core.runner.advice.pending.values()].map(item=>item.done));
    await wait(()=>active===0,'timeout retired pending connections');
    assert.equal((await jobs[0].status()).recovery.advice.state,'unavailable');
    assert.equal(provider.calls.length,4);
    assert.equal(tools,9);
    assert.equal(peak,3);
    console.log('RECOVERY_CAPACITY',JSON.stringify({work:tools,peak,model:provider.calls.length,active}));
});
