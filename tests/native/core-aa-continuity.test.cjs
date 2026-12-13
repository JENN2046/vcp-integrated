'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { BOX,host,coreFixture,localProvider,wait } = require('./fixtures/coreSingleHarness.cjs');

test('AA archive outlives a lost parent response, is reverified on reopen and never re-delegated', {timeout:30000}, async t=>{
    assert.ok(process.env.VCP_TEST_SERVER);
    const stateDir=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'continuity-aa-'));
    const previous=process.env.AA_NATIVE_STATE_DIR;
    process.env.AA_NATIVE_STATE_DIR=stateDir;
    t.after(()=>{
        if(previous===undefined)delete process.env.AA_NATIVE_STATE_DIR;
        else process.env.AA_NATIVE_STATE_DIR=previous;
    });
    const provider=await localProvider(t);
    const {chat,pluginManager}=host(provider);
    const aaDir=path.join(BOX,'Plugin','AgentAssistant');
    const name='ContinuityDelegate', childModel='fixture-recovery-child';
    await fs.writeFile(path.join(stateDir,'config.json'),JSON.stringify({delegationMaxRounds:2,delegationTimeout:60000,
        agents:[{baseName:'CONTINUITY',modelId:childModel,chineseName:name,systemPrompt:'Isolated delegate.'}]}));
    const assistant=require(aaDir+'/AgentAssistant');
    pluginManager.plugins.set('AgentAssistant',{name:'AgentAssistant',pluginType:'hybridservice',communication:{protocol:'direct'}});
    pluginManager.serviceModules.set('AgentAssistant',{module:assistant});
    const f=await coreFixture(t,chat,{continuity:true,delegateHighlights:true});
    const topic=await f.define({});
    assistant.initialize({PORT:new URL(f.endpoint).port,Key:'fixture-only'},{});
    t.after(()=>{assistant.shutdown();pluginManager.serviceModules.delete('AgentAssistant');pluginManager.plugins.delete('AgentAssistant');});
    const block=['<<<[TOOL_REQUEST]>>>','tool_name:「始」AgentAssistant「末」,','agent_name:「始」'+name+'「末」,',
        'task_delegation:「始」true「末」,','prompt:「始」Prepare an isolated report.「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
    const report='合成调查记录。\n已核实 3 份合成清单。<b>不是页面标签</b> 已保留原排期。';
    let child,delegations=0,attempts=0,highlights=0;
    const respond=(res,content)=>res.end(JSON.stringify({choices:[{message:{content},finish_reason:'stop'}]}));
    provider.setReply((body,res)=>{
        if(JSON.stringify(body.messages).includes('recoveryEvidence')){
            highlights++;
            assert.equal(body.tools,undefined);
            assert.doesNotMatch(JSON.stringify(body.messages),/Delegate this once|aa-delegation-/);
            respond(res,'2');
        }
        else if(body.model===childModel){attempts++;child=res;}
        else if(JSON.stringify(body.messages).includes('aa-delegation-'))res.destroy();
        else if(++delegations===1)respond(res,block);
        else res.writeHead(503).end();
    });
    const {route,descriptor}=topic;
    const pwa=process.env.VCP_TEST_MV3&&await require('./fixtures/continuityClient.cjs').openObserver(t,f,topic);
    const phone=await f.mobile(),desktop=await f.desktop('observer');
    const accepted=await phone.call(route+'/send',{requestId:'aa-interrupted-parent',text:'Delegate this once.'},202);
    const work=()=>f.core.store.work(accepted.id);
    const status=async()=> (await phone.call(route+'/works')).works[0];
    await wait(()=>child&&['failed','review_required'].includes(work().status),'lost native parent response');
    const running=await status();
    assert.equal(running.continuity.delegation.waiting,1);
    assert.equal(running.continuity.delegation.parentInterrupted,true);
    await pwa?.expect(accepted.id,'仍在跟踪委托任务');
    const original=work();
    respond(child,'[[Flowlock::Complete]]\n'+report);
    await wait(async()=>(await status()).continuity.delegation.verified===1,'native report');
    await wait(async()=>!!(await status()).tasks[0].highlight,'verified extractive digest');
    const closed=await status(), task=closed.tasks[0];
    assert.equal(task.summary,report.replace('\n',' '));
    assert.equal(task.highlight,report.split('\n')[1]);
    const observer=(await desktop.runtime.getExecutionStatus(descriptor)).executions[0];
    await pwa?.expect(accepted.id,'已核验 1/1');
    await pwa?.expect(accepted.id,'<b>不是页面标签</b>');
    assert.equal(observer.nativeTasks[0].summary,task.summary);
    assert.equal(observer.nativeTasks[0].highlight,task.highlight);
    assert.equal(observer.canAbandon,false);
    assert.equal(observer.nativeTasks[0].stopAllowed,false);
    assert.deepEqual(work(),original);
    assert.equal(work().reply_message_id,null);
    await desktop.close();
    await f.restart();
    assert.equal((await status()).tasks[0].highlight,task.highlight);
    assert.equal((await phone.call(route+'/works/'+accepted.id+'/tasks/'+task.id)).content,report);
    const file=path.join(stateDir,'AgentTask',task.agent+'_'+task.id+'.md');
    const bytes=await fs.readFile(file);
    await fs.appendFile(file,'synthetic mismatch');
    const unverified=await status();
    assert.equal(unverified.continuity.delegation.unverified,1);
    assert.equal(unverified.tasks[0].summary,undefined);
    assert.equal(unverified.tasks[0].highlight,undefined);
    await phone.call(route+'/works/'+accepted.id+'/tasks/'+task.id,undefined,409);
    assert.equal(unverified.tasks[0].revision,0);
    assert.equal(f.core.store.db.prepare('SELECT revision FROM core_aa_tasks WHERE id=?').get(task.id).revision,1);
    await fs.writeFile(file,bytes);
    assert.equal((await status()).tasks[0].archive,'verified');
    assert.equal(highlights,1);
    assert.equal(attempts,1);
    assert.equal(delegations,1);
    assert.equal(f.core.store.history(work()).length,1);
});
