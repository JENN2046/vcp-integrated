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
