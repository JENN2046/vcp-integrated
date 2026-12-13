'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const path=require('node:path');
const {BOX,wait}=require('./fixtures/coreSingleHarness.cjs');
const {studioContinuity}=require('./fixtures/studioContinuity.cjs');
const native=require(BOX+'/modules/requestExecutionContext');

test('ordinary advice, native delegate highlights and JSO share capacity on one live Core',
    {skip:!process.env.JSO_TEST_ROOT,timeout:35000},async t=>{
    assert.ok(process.env.VCP_TEST_SERVER);
    const previous=process.env.AA_NATIVE_STATE_DIR;
    const dir=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'mixed-aa-'));
    process.env.AA_NATIVE_STATE_DIR=dir;
    t.after(()=>{
        if(previous===undefined)delete process.env.AA_NATIVE_STATE_DIR;
        else process.env.AA_NATIVE_STATE_DIR=previous;
    });
    const c=await studioContinuity(t,{mixedRecovery:true});
    const {f,provider,pluginManager}=c;
    const name='MixedDelegate',childModel='mixed-child';
    await fs.writeFile(path.join(dir,'config.json'),JSON.stringify({delegationMaxRounds:2,delegationTimeout:60000,
        agents:[{baseName:'MIXED',modelId:childModel,chineseName:name,systemPrompt:'Synthetic report.'}]}));
    const assistant=require(BOX+'/Plugin/AgentAssistant/AgentAssistant');
    pluginManager.plugins.set('AgentAssistant',{name:'AgentAssistant',pluginType:'hybridservice',communication:{protocol:'direct'}});
    pluginManager.serviceModules.set('AgentAssistant',{module:assistant});
    assistant.initialize({PORT:new URL(f.endpoint).port,Key:'fixture-only'},{});
    t.after(()=>{assistant.shutdown();pluginManager.serviceModules.delete('AgentAssistant');pluginManager.plugins.delete('AgentAssistant');});
    const block=['<<<[TOOL_REQUEST]>>>','tool_name:「始」AgentAssistant「末」,','agent_name:「始」'+name+'「末」,',
        'task_delegation:「始」true「末」,','prompt:「始」Prepare an isolated report.「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
    const held=new Map(),arrivals=[];
    const reply=(res,content)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
    let child,peak=0,delegated=0;
    provider.setReply((body,res)=>{
        const evidence=body.messages.find(m=>m.content.includes('"recoveryEvidence"'));
        if(evidence){
            const facts=JSON.parse(evidence.content).recoveryEvidence;
            if(facts.linkedTasks)return reply(res,'CHECK_TASK');
            const kind=facts.reports?'highlights':facts.originalCommandReserved?'investigation':'advice';
            arrivals.push(kind);
            held.set(res,kind);
            peak=Math.max(peak,held.size);
            res.once('close',()=>held.delete(res));
        }else if(body.model===childModel)child=res;
        else if(JSON.stringify(body.messages).includes('aa-delegation-'))res.destroy();
        else if(++delegated===1)reply(res,block);
        else res.writeHead(503).end();
    });
    const chat=f.options.chat,normal=chat.executeTurn.bind(chat);
    chat.executeTurn=async(...args)=>{
        if(args[0].body.model!=='mixed-error'||args[0].recoveryAdvice)return normal(...args);
        native.assertDispatch();
        const lost=Error('synthetic loss');
        return native.runToolInvocation({pluginName:'SyntheticUnknown',unconfirmedError:lost},async()=>{throw lost;});
    };
    const phone=await f.mobile();
    async function start(topicId,model){
        const {route}=await f.define({topicId,config:{name:'Synthetic',model,systemPrompt:'Isolated.'}});
        const {id}=await phone.call(route+'/send',{requestId:randomUUID(),text:'synthetic work'},202);
        return {id,read:async()=>(await phone.call(route+'/works')).works[0]};
    }
    const aa=await start('delegate','mixed-parent');
    await wait(async()=>child&&(await aa.read()).recovery?.advice?.state==='ready','independent parent review');
    await start('ordinary','mixed-error');
    await wait(()=>held.size===1,'advice holds one slot');
    reply(child,'[[Flowlock::Complete]]\nSynthetic source.\nA verified finding.');
    await wait(()=>held.size===2,'AA holds another slot');
    const checking=c.confirm();
    await wait(()=>held.size===3,'JSO uses final slot');
    assert.deepEqual([...held.values()].sort(),['advice','highlights','investigation']);
    const overflow=await start('overflow','mixed-error');
    await wait(async()=>(await overflow.read()).recovery?.advice?.state==='unavailable','denied without queue');
    assert.equal(arrivals.length,3);
    // Let the real JSO provider deadline expire. Independent read-only checks still complete.
    const r=await checking;
    assert.equal(r.data.recovery.source,'rules');
    assert.equal(r.data.recovery.operation,'verified');
    await wait(()=>held.size===2,'timeout freed the JSO slot');
    await start('new-after-timeout','mixed-error');
    await wait(()=>held.size===3,'new request can take released slot');
    assert.deepEqual(arrivals,['advice','highlights','investigation','advice']);
    assert.equal((await overflow.read()).recovery.advice.state,'unavailable');
    const runner=f.core.runner;
    f.core.beginDrain();
    await wait(()=>!held.size&&!runner.advice.pending.size&&!runner.agentAssistant.highlights.pending.size&&
        !f.core.studioCoordination.checks.active.size,'shutdown drained all three paths');
    assert.equal(peak,3);
    assert.equal(delegated,1);
    assert.equal(c.counters().executions,1);
    console.log('MIXED_RECOVERY',JSON.stringify({arrivals,peak,active:held.size,overflow:'unavailable',
        timeoutFallback:r.data.recovery.source,delegated,writes:c.counters().executions}));
});
