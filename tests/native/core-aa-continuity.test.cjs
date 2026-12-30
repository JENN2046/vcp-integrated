'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { BOX,CHAT,host,coreFixture,localProvider,wait } = require('./fixtures/coreSingleHarness.cjs');

// Use the real status renderer and registered IPC handlers. Only the window
// objects and IPC transport are substitutes for Electron.
async function openDesktopReport(runtime,descriptor,report){
    const {JSDOM}=require(CHAT+'/node_modules/jsdom');
    const {createNativeExecutionStatus}=await import(CHAT+'/modules/renderer/nativeExecutionStatus.js');
    const {registerNativeSyncQueries}=require(CHAT+'/modules/services/nativeSync/queries');
    const url=require('node:url').pathToFileURL(CHAT+'/main.html').href;
    const {window}=new JSDOM('<main><div id="chat"></div></main>',{url});
    const doc=window.document,handlers=new Map();
    const sender={mainFrame:{url}},event={sender,senderFrame:sender.mainFrame};
    const ipc=registerNativeSyncQueries({
        ipcMain:{handle:(name,fn)=>handlers.set(name,fn),removeHandler:name=>handlers.delete(name)},
        getMainWindow:()=>({webContents:sender,isDestroyed:()=>false}),getRuntime:()=>runtime
    });
    const call=name=>(...args)=>handlers.get('native-sync:'+name)(event,...args);
    const view=createNativeExecutionStatus({container:doc.querySelector('#chat'),ownerWindow:window,
        getSelection:()=>({type:descriptor.itemType,id:descriptor.itemId}),getTopicId:()=>descriptor.topicId,
        api:{getNativeExecutionStatus:call('executions'),getNativeTaskResult:call('task-result')}});
    try{
        await view.refresh();
        const panel=doc.querySelector('.native-sync-execution-status');
        assert.equal(panel.hidden,false);
        panel.open=true;
        const task=panel.querySelector('.native-sync-aa-task[data-state="completed"]');
        assert.ok(task);
        assert.equal(panel.textContent.includes('合成调查记录'),false);
        assert.equal(task.querySelectorAll('button').length,1);
        const ids=[task.closest('[data-work-id]').dataset.workId,task.dataset.taskId];
        const rejected=await handlers.get('native-sync:task-result')({},descriptor.itemId,descriptor.itemType,descriptor.topicId,...ids);
        assert.equal(rejected.success,false);
        task.open=true;
        task.querySelector('button').click();
        await wait(()=>panel.querySelector('.native-sync-task-result pre')?.textContent===report,'desktop report');
        return ids;
    }finally{view.dispose();await ipc.close();window.close();}
}

// AgentAssistant binds its archive root on module load. Both cases use the
// isolated host's one root, with separate Core stores and native task IDs.
let stateDir;
for (const mode of ['main','fork','older']) test(mode==='older'?'S5b aged parent retains AA during concurrent admission, late completion and restart':
    (mode==='fork'?'S5 formal fork ':'')+'AA archive outlives a lost parent response, is reverified on reopen and never re-delegated', {timeout:30000}, async t=>{
    const fork=mode==='fork', older=mode==='older';
    assert.ok(process.env.VCP_TEST_SERVER);
    stateDir??=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'continuity-aa-'));
    const previous=process.env.AA_NATIVE_STATE_DIR;
    process.env.AA_NATIVE_STATE_DIR=stateDir;
    t.after(()=>{
        if(previous===undefined)delete process.env.AA_NATIVE_STATE_DIR;
        else process.env.AA_NATIVE_STATE_DIR=previous;
    });
    const provider=await localProvider(t);
    const {chat,pluginManager}=host(provider);
    const native=require(BOX+'/modules/requestExecutionContext');
    const childScopes=[];
    const probes=[];
    const permit=async owners=>fs.writeFile(path.join(f.directory,'native-capability-grants.json'),JSON.stringify({
        version:2,workspace:f.workspace,agents:{'aa:CONTINUITY':{TopicMemo:owners,DeepMemo:owners}}
    }),{mode:0o600});
    const execute=chat.executeTurn.bind(chat);
    chat.executeTurn=async(packet,sink)=>{
        if(native.isAssistantRound()){
            const auth=native.currentCoreNativeAuthority();
            const memory=native.currentCoreMemory();
            if(fork && memory){
                const probe=async (tool,args)=>{
                    try{return await memory(tool,args,{RerankSearch:false,DeepMemoExcludeCurrentTopic:true});}
                    catch(e){return e.code;}
                };
                probes.push(await probe('TopicMemo',{maid:'fixture',topic_id:'default'}));
                probes.push(await probe('DeepMemo',{keyword:'PARENT-ONLY'}));
                probes.push(await probe('TopicMemo',{maid:'separate',topic_id:'default'}));
                await permit([]);
                assert.throws(()=>auth.assertCurrent(),{code:'CORE_NATIVE_CAPABILITY_REVOKED'});
                probes.push(await probe('TopicMemo',{maid:'separate',topic_id:'default'}));
                await permit(['separate']);
            }
            childScopes.push({id:auth.agentId,read:typeof memory,caller:auth.allows('TopicMemo','fixture',{track:false})});
        }
        return execute(packet,sink);
    };
    const aaDir=path.join(BOX,'Plugin','AgentAssistant');
    const name='ContinuityDelegate', childModel='fixture-recovery-child';
    await fs.writeFile(path.join(stateDir,'config.json'),JSON.stringify({delegationMaxRounds:2,delegationTimeout:60000,
        agents:[{baseName:'CONTINUITY',modelId:childModel,chineseName:name,systemPrompt:'Isolated delegate.'}]}));
    const assistant=require(aaDir+'/AgentAssistant');
    pluginManager.plugins.set('AgentAssistant',{name:'AgentAssistant',pluginType:'hybridservice',communication:{protocol:'direct'}});
    pluginManager.serviceModules.set('AgentAssistant',{module:assistant});
    const f=await coreFixture(t,chat,{continuity:true,delegateHighlights:true});
    const parent=await f.define({});
    const phone=await f.mobile();
    const seed=async topic=>{
        const w=await phone.call(topic.route+'/send',{requestId:require('node:crypto').randomUUID(),text:topic===parent?'PARENT-ONLY':'PEER-ONLY'},202);
        await wait(()=>f.core.store.work(w.id)?.status==='completed','seed');
        return f.core.store.work(w.id);
    };
    let topic=parent, other;
    if(fork){
        const anchor=await seed(parent);
        const child=await phone.call('/core/personal/topic-creation',{requestId:'fork-aa-once',name:'branch',
            sourceKey:parent.key,branchFrom:{messageId:anchor.reply_message_id,revision:1}});
        topic={...child,route:'/core/personal/'+child.key,descriptor:{...parent.descriptor,topicId:child.topicId}};
        other=await seed(await f.define({ownerId:'separate'}));
        await permit(['separate']);
    }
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
        else if(JSON.stringify(body.messages).includes('aa-delegation-'))older?respond(res,'Background accepted.'):res.destroy();
        else if(++delegations===1)respond(res,block);
        else res.writeHead(503).end();
    });
    const {route,descriptor}=topic;
    const pwa=!older&&process.env.VCP_TEST_MV3&&await require('./fixtures/continuityClient.cjs').openObserver(t,f,topic);
    const desktop=await f.desktop('observer');
    const accepted=await phone.call(route+'/send',{requestId:'aa-interrupted-parent',text:'Delegate this once.'},202);
    const work=()=>f.core.store.work(accepted.id);
    const status=async()=> (await phone.call(route+'/works')).works[0];
    if(older){
        await wait(()=>child&&work().status==='completed','parent done before delegate');
        const running=await status();
        const [task]=running.tasks;
        assert.equal(task.state,'running');
        const original=work();
        await desktop.close();
        const db=f.core.store.db;
        let n=0;
        function later(state='completed'){
            const id='later-'+(++n);
            db.prepare("INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,created_at) VALUES(?,?,?,?,?,?,'{}',?)")
                .run(id,topic.key,original.principal,id,state,original.admitted_seq+n,Date.now()+n);
            return id;
        }
        function unresolved(state){
            const id=later(state), invocationId='inv-'+id,nativeTaskId='aa-delegation-'+n+'-1234abcd';
            db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES(?,?,'AgentAssistant','returned')").run(invocationId,id);
            const identity={invocationId,nativeTaskId,agentBaseName:'fixture',pluginName:'AgentAssistant',nativeRequestId:id};
            db.prepare("INSERT INTO core_aa_tasks(id,work_id,invocation_id,identity_json,state) VALUES(?,?,?,?,'unknown')")
                .run(nativeTaskId,id,invocationId,JSON.stringify(identity));
            return id;
        }
        const cancelled=unresolved('cancelled');
        const failed=unresolved('failed');
        const wrong=await f.define({ownerId:'wrong'});
        const read=await f.mobile(['read']);
        const discover=async client=>(await client.call(route+'/works')).works;
        const byDelegate=list=>list.find(w=>w.tasks.some(v=>v.agent==='CONTINUITY'));
        const receipt=async(client,w)=>client.call(route+'/works/'+w.id+'/tasks/'+w.tasks[0].id);
        let arrived;
        const originalQuery=native.queryNativeTask;
        const hook=t.mock.method(native,'queryNativeTask',async(name,identity)=>{
            const value=await originalQuery(name,identity);
            if(identity.nativeTaskId===task.id && !arrived)arrived=unresolved('completed');
            return value;
        });
        const during=await discover(read);
        hook.mock.restore();
        const concurrent=during.find(w=>w.id===arrived)?.tasks?.[0]?.state;
        while(n<7)later();
        const at7=byDelegate(await discover(read));
        const revoked=await f.pair('desktop',['read']);
        const expiry=t.mock.method(native,'queryNativeTask',async(name,identity)=>{
            const result=await originalQuery(name,identity);
            if(identity.nativeTaskId===task.id)
                db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(revoked.deviceId);
            return result;
        });
        const rejected=await f.request('/core/api/'+f.workspace+'/'+topic.key+'/works',{
            headers:{authorization:'Bearer '+revoked.token,'x-vcp-core-storage-id':f.core.store.storageId}});
        expiry.mock.restore();
        assert.ok([401,403].includes(rejected.status));
        assert.ok(!(await rejected.text()).includes(task.id));
        while(n<105)later();
        const old=await discover(read);
        const active=byDelegate(old);
        const device=await f.desktop('after-depth');
        const executions=(await device.runtime.getExecutionStatus(descriptor)).executions;
        const remote=executions.find(w=>w.nativeTasks.some(x=>x.agentBaseName==='CONTINUITY'));
        await device.close();
        // Complete the task after its live lookup, before another lookup returns.
        const delayed=unresolved('failed');
        db.prepare("UPDATE core_aa_tasks SET state='running' WHERE work_id=?").run(delayed);
        const race=t.mock.method(native,'queryNativeTask',async(name,identity)=>{
            const value=await originalQuery(name,identity);
            if(identity.nativeRequestId===delayed){
                await new Promise(resolve=>setImmediate(resolve));
                respond(child,'[[Flowlock::Complete]]\n'+report);
                await wait(()=>f.core.runner.agentAssistant.row(task.id).state==='completed','late archive');
            }
            return value;
        });
        const simultaneous=byDelegate(await discover(read));
        race.mock.restore();
        const fresh=await f.mobile(['read']);
        const historical=byDelegate(await discover(fresh));
        t.diagnostic(JSON.stringify({concurrent:concurrent??null,at7:!!at7,at105:!!active,olderUnknown:old.filter(w=>w.tasks[0]?.state==='unknown').length,
            desktop:!!remote,late:!!historical,byId:(await receipt(fresh,running)).content===report}));
        t.diagnostic('simultaneous archive: '+simultaneous?.tasks[0]?.state);
        assert.equal(concurrent,'unknown');
        assert.equal(simultaneous.tasks[0].state,'completed');
        assert.equal(simultaneous.tasks[0].revision,1);
        assert.equal(at7.id,accepted.id);
        assert.equal(active.id,accepted.id);
        assert.equal(active.tasks[0].state,'running');
        assert.equal(remote.id,accepted.id);
        assert.equal(remote.nativeTasks[0].stopAllowed,false);
        for(const id of [cancelled,failed,arrived])assert.equal(old.find(w=>w.id===id).tasks[0].state,'unknown');
        assert.equal(old.length,104);
        assert.equal(new Set(old.map(w=>w.id)).size,old.length);
        assert.equal(old.filter(w=>w.id.startsWith('later-')&&!w.tasks.length).length,100);
        assert.equal(historical.id,accepted.id);
        assert.equal(historical.tasks[0].id,task.id);
        assert.equal(historical.tasks[0].state,'completed');
        assert.doesNotMatch(JSON.stringify(historical),/合成调查记录|已保留原排期/);
        assert.equal((await receipt(fresh,historical)).content,report);
        const expired=await f.pair('desktop',['read']);
        const headers={authorization:'Bearer '+expired.token,'x-vcp-core-storage-id':f.core.store.storageId};
        db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(expired.deviceId);
        const denied=await f.request('/core/api/'+f.workspace+'/'+topic.key+'/works',{headers});
        assert.ok([401,403].includes(denied.status));
        assert.ok(!(await denied.text()).includes(task.id));
        await fresh.call(route+'/works/'+historical.id+'/tasks/'+task.id+'/stop',{},403);
        await fresh.call(wrong.route+'/works/'+historical.id+'/tasks/'+task.id,undefined,404);
        assert.equal(byDelegate((await fresh.call(wrong.route+'/works')).works),undefined);
        assert.ok([401,403].includes((await f.request('/mobile/api'+route+'/works')).status));
        await f.restart();
        const aa=f.core.runner.agentAssistant;
        const verify=t.mock.method(aa,'checkedArchive');
        const reopened=await f.desktop('after-finish',await f.pair('desktop',['read']));
        const restored=(await reopened.runtime.getExecutionStatus(descriptor)).executions.find(w=>w.nativeTasks.some(a=>a.agentBaseName==='CONTINUITY'));
        assert.equal(verify.mock.callCount(),0,'no eager reads of old verified bodies');
        assert.equal(restored.id,accepted.id);
        assert.deepEqual(await openDesktopReport(reopened.runtime,descriptor,report),[accepted.id,task.id]);
        t.diagnostic('read-only desktop: status renderer -> IPC handler -> original report');
        assert.equal(verify.mock.callCount(),1);
        t.diagnostic('historical checkedArchive calls: 0 on list and 1 after opening the report');
        await reopened.close();
        assert.equal((await receipt(fresh,byDelegate(await discover(fresh)))).content,report);
        const after=await discover(fresh);
        assert.equal(after.find(w=>w.id===cancelled).tasks[0].state,'unknown');
        if(process.env.VCP_TEST_MV3){
            const {page}=await require('./fixtures/continuityClient.cjs').openObserver(t,f,topic);
            const card=await page.waitForSelector('.native-aa-task[data-state="completed"]',{visible:true});
            assert.equal(await card.evaluate(el=>el.dataset.taskId),task.id);
            assert.equal(await card.evaluate(el=>el.closest('[data-exec-id]').dataset.execId),accepted.id);
            assert.equal(await card.evaluate(el=>el.textContent.includes('合成调查记录')),false);
            await card.$eval('summary',el=>el.click());
            await card.$eval('.native-result-read',el=>el.click());
            await page.waitForFunction(text=>document.querySelector('#native-task-result pre')?.textContent===text,{},report);
            t.diagnostic('read-only PWA: found via work panel and verified report on demand');
        }
        const archive=path.join(stateDir,'AgentTask',task.agent+'_'+task.id+'.md');
        await fs.appendFile(archive,'synthetic alteration');
        const unavailable=await fresh.call(route+'/works/'+accepted.id+'/tasks/'+task.id,undefined,409);
        assert.doesNotMatch(JSON.stringify(unavailable),/合成调查记录|synthetic alteration/);
        assert.equal(attempts,1);
        assert.equal(delegations,1);
        assert.deepEqual(work(),original);
        return;
    }
    await wait(()=>child&&['failed','review_required'].includes(work().status),'lost native parent response');
    const running=await status();
    assert.equal(running.continuity.delegation.waiting,1);
    assert.equal(running.continuity.delegation.parentInterrupted,true);
    await pwa?.expect(accepted.id,'仍在跟踪委托任务');
    const original=work();
    if(fork) {
        const base=route+'/works/'+accepted.id+'/tasks';
        const observer=await f.mobile();
        const read=await f.mobile(['read']);
        const [task]=(await read.call(base)).tasks;
        assert.equal(task.id,running.tasks[0].id);
        await observer.call(base+'/'+task.id+'/stop',{},403);
        await read.call(base+'/'+task.id+'/stop',{},403);
        await read.call(parent.route+'/works/'+accepted.id+'/tasks',undefined,404);
        assert.equal(f.core.store.compactionHistory(parent.key).length,2);
        assert.doesNotMatch(JSON.stringify(provider.calls.find(v=>v.model===childModel).messages),/PARENT-ONLY|PEER-ONLY/);
        await desktop.close();
    }
    respond(child,'[[Flowlock::Complete]]\n'+report);
    await wait(async()=>(await status()).continuity.delegation.verified===1,'native report');
    await wait(async()=>!!(await status()).tasks[0].highlight,'verified extractive digest');
    const closed=await status(), task=closed.tasks[0];
    assert.equal(task.summary,report.replace('\n',' '));
    assert.equal(task.highlight,report.split('\n')[1]);
    const reopened=fork?await f.desktop('reopened'):desktop;
    const observer=(await reopened.runtime.getExecutionStatus(descriptor)).executions[0];
    await pwa?.expect(accepted.id,'已核验 1/1');
    await pwa?.expect(accepted.id,'<b>不是页面标签</b>');
    assert.equal(observer.nativeTasks[0].summary,task.summary);
    assert.equal(observer.nativeTasks[0].highlight,task.highlight);
    assert.equal(observer.canAbandon,false);
    assert.equal(observer.nativeTasks[0].stopAllowed,false);
    assert.deepEqual(work(),original);
    assert.equal(work().reply_message_id,null);
    await reopened.close();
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
    assert.equal(f.core.store.history(work()).filter(m=>!m.isInherited).length,1);
    if(fork){
        const aa=f.core.runner.agentAssistant;
        const identity=JSON.parse(aa.row(task.id).identity_json);
        for(const state of ['completed','running','unknown'])aa.update(work(),identity,{state});
        assert.equal(aa.row(task.id).state,'completed');
        assert.equal(aa.row(task.id).revision,1);
        assert.equal(attempts,1);
        const ctx=w=>f.core.runner.assistantContext(w,f.core.resolveAcceptedTopic(w));
        t.diagnostic(JSON.stringify({crossControl:!!aa.ownedTask(other,task.id),
            sharedSession:ctx(work()).session('same')===ctx(other).session('same'),childScopes}));
        const target=route+'/works/'+accepted.id+'/tasks/'+task.id;
        const reader=await f.pair('desktop',['read']);
        const url='/core/api/'+f.workspace+'/'+topic.key+'/works/'+accepted.id+'/tasks/'+task.id;
        const get=()=>f.request(url,{headers:{authorization:'Bearer '+reader.token,'x-vcp-core-storage-id':f.core.store.storageId}});
        assert.equal((await (await get()).json()).content,report);
        f.core.store.db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(reader.deviceId);
        const denied=await get();
        assert.ok([401,403].includes(denied.status));
        assert.doesNotMatch(await denied.text(),/合成调查/);
        assert.equal((await phone.call(target)).content,report);
        assert.equal(aa.ownedTask(work(),task.id).work.id,accepted.id);
        assert.equal(aa.ownedTask(other,task.id)===null,true,'same device must not grant a different Agent task control');
        assert.notEqual(ctx(work()).session('same'),ctx(other).session('same'));
        await assert.rejects(aa.controlOwnedTask(other,task.id,'stop'),{code:'NATIVE_TASK_NOT_FOUND'});
        await assert.rejects(aa.controlOwnedTask(other,task.id,'query'),{code:'NATIVE_TASK_NOT_FOUND'});
        assert.equal(probes[0],'CORE_NATIVE_CAPABILITY_DENIED');
        assert.equal(probes[1],'INVALID_MEMORY_QUERY');
        assert.match(probes[2],/PEER-ONLY/);
        assert.equal(probes[3],'CORE_NATIVE_CAPABILITY_DENIED');
        assert.deepEqual(childScopes,[{id:'aa:CONTINUITY',read:'function',caller:false}]);
    }
});
