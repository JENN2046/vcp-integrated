'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {BOX}=require('./fixtures/coreSingleHarness.cjs');
const {replaceOtherVariables}=require(BOX+'/modules/messageProcessor');
const registry=require(BOX+'/modules/dynamicToolRegistry');
const query=require(BOX+'/Plugin/ToolQuery');
const prepare=require('../../scripts/unified/brief-defaults.cjs');
const template=fs.readFileSync(path.resolve(__dirname,'../../deploy/duannao2/CoreAvailableTools.txt'),'utf8');

test('unified staging uses the packaged brief without changing existing configuration fields',t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'brief-stage-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    for(const sub of ['ToolConfigs','TVStxt','Plugin/ToolQuery'])fs.mkdirSync(path.join(dir,sub),{recursive:true});
    const file=path.join(dir,'ToolConfigs/dynamic_tool_bridge.config.json');
    const cfg={enabled:true,maxExpandedPlugins:4,useRagEmbeddings:false,manualOverrides:{excludedOriginKeys:['local:Hidden']}};
    fs.writeFileSync(file,JSON.stringify(cfg));
    fs.writeFileSync(path.join(dir,'TVStxt/CoreAvailableTools.txt'),template);
    assert.throws(()=>prepare(dir),/INCOMPLETE_TOOL_GUIDE/);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),cfg);
    fs.writeFileSync(path.join(dir,'Plugin/ToolQuery/index.js'),'');
    prepare(dir);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)),{...cfg,maxExpandedPlugins:0});
});
for (const hostedNativeFc of [false,true]) test('scoped compact role preserves diary cues, FC='+hostedNativeFc,async t=>{
    const old=registry.config;
    t.after(()=>{registry.config=old;});
    registry.config={...old,enabled:true,maxExpandedPlugins:0,useRagEmbeddings:false};
    const tool=(name,detail)=>({name,pluginType:'synchronous',entryPoint:{command:'unused'},description:'short',
        capabilities:{invocationCommands:[{commandIdentifier:'Read',description:detail}]}});
    const scope={sourceServerId:'paired',getIndividualPluginDescriptions:()=>new Map(),
        plugins:new Map([['ScopedExample',tool('ScopedExample','only-current-device')],['Blocked',{...tool('Blocked','forbidden'),agentCallable:false}],
            ['ToolQuery',tool('ToolQuery','query')]])};
    const pluginManager={getResolvedPluginConfigValue:()=>undefined,requestToolScope:()=>scope,plugins:new Map([['Other',tool('Other','other-device')]])};
    const context={pluginManager,hostedNativeFc,deferStaticPluginPlaceholders:true,cachedEmojiLists:new Map(),expandedGlobalPlaceholders:new Set(),expandedVcpTools:new Set(),messages:[{role:'user',content:'hello'}]};
    const role='synthetic owner\n{{VCPDailyNote}}\n{{VCPLightMemo}}\n'+template;
    const text=await replaceOtherVariables(role,'fixture','system',context);
    assert.match(text,/synthetic owner[\s\S]*VCPDailyNote[\s\S]*VCPLightMemo/);
    assert.match(text,/ScopedExample/);
    assert.doesNotMatch(text,/forbidden|other-device|only-current-device|VCPAllTools|VCPDynamicTools/);
    assert.equal(text.includes('<<<[TOOL_REQUEST]>>>'),!hostedNativeFc);
    assert.equal(text.includes('vcptools'),hostedNativeFc);
    if (hostedNativeFc) {
        const stock=await replaceOtherVariables(template,'fixture','system',
            {...context,defaultFcDescription:true,expandedGlobalPlaceholders:new Set()});
        assert.equal(stock.split('targetCommand').length,2);
        assert.equal(stock.split('detail=full').length,2);
        assert.match(stock,/vcptools JSON.*"detail":"index"/);
        assert.doesNotMatch(stock,/业务参数同级|TOOL_REQUEST/);
        assert.match(text,/业务参数同级/);
        const standalone=await replaceOtherVariables('{{VCPToolCallFormat}}','fixture','system',
            {...context,defaultFcDescription:true});
        assert.match(standalone,/targetCommand.*detail=full/);
    }
    const second=await replaceOtherVariables('{{VCPDynamicTools}}','fixture','system',context);
    assert.doesNotMatch(second,/ScopedExample/);
    query.initialize({},{pluginManager});
    assert.match(query.processToolCall({targetTool:'ScopedExample',targetCommand:'Read'}),/only-current-device/);
    assert.doesNotMatch(query.processToolCall({targetTool:'Other'}),/other-device/);
});
