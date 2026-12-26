'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {BOX,CHAT,host,localProvider,coreFixture,wait}=require('./fixtures/coreSingleHarness.cjs');
const native=require(BOX+'/modules/requestExecutionContext');
const {nativeFormatIssue}=require(BOX+'/modules/vcpLoop/protocolCorrection');

test('FC diagnostics preserve literal text, paths and unrelated payloads',()=>{
    const literal='「始」literal「末」';
    assert.match(nativeFormatIssue(literal,{}),/tool_name/);
    assert.match(nativeFormatIssue('ToolQuery',{targetTool:literal}),/targetTool/);
    assert.match(nativeFormatIssue('SciCalculator',{expression:'「始」2+3「末」'}),/expression/);
    assert.match(nativeFormatIssue('FileOperator',{command:'「始ESCAPE」ReadFile「末ESCAPE」'}),/command/);
    assert.equal(nativeFormatIssue('FileOperator',{command:'WriteFile',filePath:literal,content:literal}),undefined);
    assert.equal(nativeFormatIssue('Custom',{expression:literal,query:literal}),undefined);
});

test('ToolQuery scopes help to one native command without executing or expanding other examples',()=>{
    const q=require(BOX+'/Plugin/ToolQuery');
    const manifest=require(CHAT+'/VCPDistributedServer/Plugin/FileOperator/plugin-manifest.json');
    q.initialize({},{pluginManager:{plugins:new Map([[manifest.name,manifest]])}});
    const read=q.processToolCall({targetTool:'FileOperator',targetCommand:'readfile'});
    assert.match(read,/ReadFile/);assert.match(read,/filePath/);
    assert.doesNotMatch(read,/WriteFile|WebReadFile/);
    assert.match(q.processToolCall({targetTool:'FileOperator'}),/WriteFile/);
    assert.match(q.processToolCall({targetTool:'FileOperator',targetCommand:'Missing'}),/未找到该指令/);
});

test('only an attested initial refusal is a not-sent receipt, even for direct browser calls',async t=>{
    const bridge=require(BOX+'/Plugin/ChromeBridge/ChromeBridge');
    const browser=require(BOX+'/modules/browserRuntimeManager');
    t.mock.method(browser,'getManagedBrowserStatus',()=>({enabled:false}));
    const launch=t.mock.method(browser,'ensureManagedBrowser',async()=>{throw Error('launch unconfirmed')});
    const call={command:'open_url',url:'https://example.invalid/'};
    const events=[];
    const run=fn=>native.runCoreTurn({workId:randomUUID(),signal:AbortSignal.timeout(3000),fence(){},
        bridge:{onToolDispatch(){},onToolSettled:e=>events.push(e)}},async()=>{
        await assert.rejects(native.trackToolInvocation({pluginName:'ChromeBridge'},dispatch=>dispatch(fn)));
        native.assertDispatch();
    });
    let old;
    await run(async()=>{try{await bridge.processToolCall(call)}catch(e){old=e;throw e}});
    assert.equal(events[0].errorCode,'TOOL_NOT_SENT');
    assert.equal(events[0].evidenceVersion,1);
    assert.equal(launch.mock.calls.length,0);
    await assert.rejects(run(()=>{throw old}),/UNCONFIRMED/);
    await assert.rejects(run(()=>{throw Object.assign(Error(old.message),{code:'TOOL_NOT_SENT'})}),/UNCONFIRMED/);
    await assert.rejects(run(()=>bridge.processToolCall({command1:'wait',ms1:1,command2:'open_url',url2:call.url})),/UNCONFIRMED/);
    assert.equal(events.length,1);
});

test('Core returns individual FC format errors and disabled browser preflight to the model, then completes',async t=>{
    const provider=await localProvider(t);
    const {chat,pluginManager:pm}=host(provider);
    const browser=require(BOX+'/modules/browserRuntimeManager');
    t.mock.method(browser,'getManagedBrowserStatus',()=>({enabled:false}));
    const launch=t.mock.method(browser,'ensureManagedBrowser',async()=>{throw Error('unexpected browser launch')});
    const bridge=require(BOX+'/Plugin/ChromeBridge/ChromeBridge');
    pm.plugins.set('ChromeBridge',{name:'ChromeBridge',pluginType:'hybridservice',communication:{protocol:'direct'}});
    pm.serviceModules.set('ChromeBridge',{module:bridge});
    t.after(()=>{pm.plugins.delete('ChromeBridge');pm.serviceModules.delete('ChromeBridge')});
    const f=await coreFixture(t,chat,{jevService:null});
    const systemPrompt='Fixture {{VCPToolCallFormat}}';
    const topic=enabled=>f.define({ownerId:'Agent'+enabled,config:{name:'Agent'+enabled,systemPrompt,
        model:'synthetic',streamOutput:false,executionPolicy:{enableVcpToolInjection:enabled}}});
    const on=await topic(true),off=await topic(false);
    f.core.local.ruleAuthoring.ensureDeployed();
    const phone=await f.mobile();
    const fc=(id,args)=>({id,type:'function',function:{name:'vcptools',arguments:JSON.stringify(args)}});
    const batches=[[fc('bad1',{tool_name:'「始」ToolQuery「末」',targetTool:'ChromeBridge'}),
      fc('blocked',{tool_name:'ChromeBridge',command:'open_url',url:'https://example.invalid/'})],
      [fc('bad2',{tool_name:'SciCalculator',expression:'「始」12*12「末」'})]];
    provider.setReply((body,res)=>{
        const calls=batches.shift();
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:calls?null:'done',
            ...(calls&&{tool_calls:calls})},finish_reason:calls?'tool_calls':'stop'}]}));
    });
    async function run(topic) {
        const w=await phone.call(topic.route+'/send',{requestId:randomUUID(),text:'test'},202);
        await wait(()=>['completed','failed','review_required'].includes(f.core.store.work(w.id)?.status),'completion');
        const rows=f.core.store.db.prepare('SELECT plugin_name,status,error_code,effect_evidence FROM work_invocations WHERE work_id=?').all(w.id);
        assert.equal(f.core.store.work(w.id).status,'completed',JSON.stringify(rows));
        return rows;
    }
    const rows=await run(on);
    assert.equal(rows.length,1);
    assert.deepEqual({...rows[0]},{plugin_name:'ChromeBridge',status:'error',error_code:'TOOL_NOT_SENT',effect_evidence:1});
    assert.equal(launch.mock.calls.length,0);
    const calls=provider.calls;
    assert.match(calls[0].messages[0].content,/JSON/);
    assert.doesNotMatch(calls[0].messages[0].content,/TOOL_REQUEST|「始」|VCPToolCallFormat/);
    assert.match(JSON.stringify(calls[1].messages),/浏览器命令未发送/);
    assert.match(JSON.stringify(calls[1].messages),/本项未执行/);
    assert.match(JSON.stringify(calls[2].messages.at(-1)),/expression/);
    await run(off);
    assert.match(calls.at(-1).messages[0].content,/TOOL_REQUEST/);
    assert.equal(calls.at(-1).tools,undefined);
});

test('ToolQuery FC full and index requests settle once and preserve protected argument rejection', async t=>{
    const path=require('node:path');
    const fs=require('node:fs');
    const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'qd-'));
    const old=process.env.VCP_CORE_DATA_DIR;
    const out=path.join(dir,'tool-query-diagnostics');
    fs.mkdirSync(out,{mode:0o700});
    fs.writeFileSync(path.join(out,'armed'),'',{mode:0o600});
    t.after(()=>{
        if(old===undefined) delete process.env.VCP_CORE_DATA_DIR;
        else process.env.VCP_CORE_DATA_DIR=old;
        fs.rmSync(dir,{recursive:true,force:true});
    });
    const provider=await localProvider(t);
    const {chat,pluginManager:pm}=host(provider);
    const query=require(BOX+'/Plugin/ToolQuery');
    const names=['AgentAssistant','DailyNote','ToolQuery'];
    for(const name of names){
        const basePath=BOX+'/Plugin/'+name;
        pm.plugins.set(name,{...JSON.parse(fs.readFileSync(basePath+'/plugin-manifest.json.block')),basePath});
    }
    query.initialize({},{pluginManager:pm});
    pm.serviceModules.set('ToolQuery',{module:query,manifest:pm.plugins.get('ToolQuery')});
    t.after(()=>{pm.serviceModules.delete('ToolQuery');for(const n of names)pm.plugins.delete(n);});
    const f=await coreFixture(t,chat,{jevService:null});
    const topic=await f.define({ownerId:'ToolQueryCheck',config:{name:'ToolQueryCheck',systemPrompt:'{{VCPToolCallFormat}}',model:'synthetic',streamOutput:false,executionPolicy:{enableVcpToolInjection:true}}});
    f.core.local.ruleAuthoring.ensureDeployed();
    const phone=await f.mobile();
    const trust=require(BOX+'/modules/trustRuntime');
    const guard=trust.containsVaultMarker;
    const {containsProtectedCredentials}=require(BOX+'/modules/toolResultPrivacyGuard');
    const marker='FIXTURE_PROTECTED_ARG';
    t.mock.method(trust,'containsVaultMarker',x=>guard(x)||containsProtectedCredentials(x,[marker]));
    process.env.VCP_CORE_DATA_DIR=dir;
    const cases=['B','C','G','F'];
    for(const [targetTool,detail,expected] of [['AgentAssistant','full','query_delegation'],['DailyNote','index','create'],['AgentAssistant','index','AskMaidAgent'],['DailyNote',marker,'Protected tool arguments']]){
        let step=0;
        provider.setReply((body,res)=>{
            const calls=step++===0?[{id:randomUUID(),type:'function',function:{name:'vcptools',arguments:JSON.stringify({tool_name:'ToolQuery',targetTool,detail})}}]:null;
            res.end(JSON.stringify({choices:[{message:{role:'assistant',content:calls?null:'done',...(calls&&{tool_calls:calls})},finish_reason:calls?'tool_calls':'stop'}]}));
        });
        const label=cases.shift();
        const action=await phone.call(topic.route+'/send',{requestId:randomUUID(),text:'R3验收-QD-'+label+'。synthetic query'},202);
        await wait(()=>['completed','failed','review_required'].includes(f.core.store.work(action.id)?.status),'query completion');
        const rows=f.core.store.db.prepare('SELECT plugin_name,status FROM work_invocations WHERE work_id=?').all(action.id);
        assert.equal(f.core.store.work(action.id).status,'completed');
        assert.equal(step,2);
        if(process.platform!=='win32'){
            const report=JSON.parse(fs.readFileSync(path.join(out,label+'.json')));
            assert.equal(report.query_requested,1);
            assert.equal(report.fc_accepted,1);
            assert.equal(report.turn,1);
            assert.ok(!JSON.stringify(report).includes(marker));
            if(detail===marker){
                assert.equal(report.arguments_protected,1);
                assert.equal(report.dispatch,undefined);
            }else{
                assert.equal(report.plugin_enter,1);
                assert.equal(report.dispatch,1);
                assert.equal(report.returned,1);
            }
        }
        assert.deepEqual(rows.map(r=>[r.plugin_name,r.status]),detail===marker?[]:[['ToolQuery','returned']]);
        assert.ok(JSON.stringify(provider.calls.at(-1).messages.at(-1)).includes(expected),expected);
    }
});

test('query diagnostics are opt-in, private, bounded and never change delivery', {skip:process.platform==='win32'}, async t=>{
    const fs=require('node:fs'),path=require('node:path');
    const diag=require(BOX+'/modules/toolQueryDiagnostics');
    const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'qd-isolation-'));
    const dir=path.join(root,'tool-query-diagnostics');
    const old=process.env.VCP_CORE_DATA_DIR;
    process.env.VCP_CORE_DATA_DIR=root;
    t.after(()=>{
        if(old===undefined) delete process.env.VCP_CORE_DATA_DIR;
        else process.env.VCP_CORE_DATA_DIR=old;
        fs.rmSync(root,{recursive:true,force:true});
    });
    const body=id=>({messages:[{role:'user',content:'R3验收-QD-'+id+'。PRIVATE_FIXTURE'}]});
    const record=async()=>{diag.count('PRIVATE_FIXTURE');diag.query('Other','dispatch');diag.count('correction');return 42;};
    assert.equal(await diag.run(body('B'),record),42);
    assert.ok(!fs.existsSync(dir));
    fs.mkdirSync(dir,{mode:0o700});
    const arm=path.join(dir,'armed');
    fs.writeFileSync(arm,'',{mode:0o600});
    fs.utimesSync(arm,1,1);
    await diag.run(body('B'),record);
    fs.utimesSync(arm,new Date(),new Date());
    await diag.run(body('UNRELATED'),record);
    await diag.run({messages:[{...body('B').messages[0],role:'system'}]},record);
    assert.deepEqual(fs.readdirSync(dir),['armed']);
    await Promise.all([diag.run(body('B'),record),diag.run(body('C'),async()=>diag.count('format_invalid'))]);
    assert.equal(await diag.run(body('B'),async()=>23),23);
    const result=k=>JSON.parse(fs.readFileSync(path.join(dir,k+'.json')));
    assert.deepEqual(result('B'),{turn:1,correction:1});
    assert.deepEqual(result('C'),{turn:1,format_invalid:1});
    await assert.rejects(diag.run(body('F'),async()=>{diag.count('result_protected');throw Error('PRIVATE_FIXTURE');}), /PRIVATE_FIXTURE/);
    assert.deepEqual(result('F'),{turn:1,result_protected:1});
});
