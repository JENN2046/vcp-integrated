'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const source = path.resolve(__dirname, '../../apps/server');
const migrate = require(source + '/modules/upgradeToolGuide');
const state = require(source + '/modules/nativePluginState');
const { DEFAULT_CONFIG } = require(source + '/modules/dynamicToolSemantics');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'brief-migration-'));
    const server = root+'/apps/server', tvs = root+'/persistent/TVStxt';
    const guide = tvs+'/CoreAvailableTools.txt';
    const cfg = server+'/ToolConfigs/dynamic_tool_bridge.config.json';
    const asset = root+'/deploy/duannao2/CoreAvailableTools.txt';
    const old = fs.readFileSync(source+'/TVStxt/CoreAvailableTools.txt','utf8');
    const brief = fs.readFileSync(source+'/../../deploy/duannao2/CoreAvailableTools.txt','utf8');
    const save = {VarToolList:process.env.VarToolList, VCP_NATIVE_PLUGIN_STATE_DIR:process.env.VCP_NATIVE_PLUGIN_STATE_DIR};
    t.after(()=>{
        for (const [k,v] of Object.entries(save)) if (v===undefined) delete process.env[k]; else process.env[k]=v;
        fs.rmSync(root,{recursive:true,force:true});
    });
    process.env.VarToolList='CoreAvailableTools.txt';
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=root+'/plugins';
    for(const dir of [tvs,root+'/plugins',path.dirname(cfg),path.dirname(asset)])
        fs.mkdirSync(dir,{recursive:true,mode:0o700});
    fs.cpSync(source+'/Plugin/ToolQuery',server+'/Plugin/ToolQuery',{recursive:true});
    fs.writeFileSync(guide,old,{mode:0o600});
    fs.writeFileSync(asset,brief);
    fs.writeFileSync(cfg,JSON.stringify(DEFAULT_CONFIG),{mode:0o600});
    return {guide, cfg, asset, old, brief, run:()=>migrate(server,tvs)};
}

test('old shared defaults switch to the canonical guide and native query; subsequent operator edits survive',async t=>{
    const {guide,cfg,brief,run}=fixture(t);
    assert.equal(await run(),'upgraded');
    assert.equal(fs.readFileSync(guide,'utf8'),brief);
    assert.equal(fs.statSync(guide).mode&0o777,0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(cfg)),{...DEFAULT_CONFIG,maxExpandedPlugins:0});
    const query=await state.read('ToolQuery');
    const manifest=JSON.parse(fs.readFileSync(source+'/Plugin/ToolQuery/plugin-manifest.json.block'));
    const record={name:'ToolQuery',folderName:'ToolQuery',source:'core',manifest,enabled:false};
    assert(state.apply(record,query).enabled);
    assert.equal(state.apply({...record,folderName:'Other'},query).staleState,true);
    await state.write('ToolQuery',{...query,enabled:false});
    fs.writeFileSync(cfg,JSON.stringify(DEFAULT_CONFIG));
    assert.equal(await run(),'preserved');
    assert.equal((await state.read('ToolQuery')).enabled,false);
    assert.equal(JSON.parse(fs.readFileSync(cfg)).maxExpandedPlugins,4);
});
test('custom, alternate and unmanaged templates remain untouched',async t=>{
    const {guide,old,run}=fixture(t);
    fs.writeFileSync(guide,old+'\noperator note');
    assert.equal(await run(),'preserved');
    assert.equal(fs.readFileSync(guide,'utf8'),old+'\noperator note');
    fs.writeFileSync(guide,old);
    process.env.VarToolList='another.txt';
    assert.equal(await run(),'unmanaged');
    assert.equal(await state.read('ToolQuery'),null);
    delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    assert.equal(await run(),'unmanaged');
});
test('explicit opt-outs and stale native contracts keep the original full list',async t=>{
    const {cfg,guide,old,run}=fixture(t);
    for(const patch of [{enabled:false},{manualOverrides:{excludedOriginKeys:['local:ToolQuery']}}]){
        fs.writeFileSync(cfg,JSON.stringify({...DEFAULT_CONFIG,...patch}));
        assert.equal(await run(),'disabled');
        assert.equal(await state.read('ToolQuery'),null);
    }
    fs.writeFileSync(cfg,JSON.stringify(DEFAULT_CONFIG));
    for(const enabled of [false,true]){
        await state.write('ToolQuery',{name:'ToolQuery',enabled,contract:'stale'});
        assert.equal(await run(),'preserved-plugin');
        assert.equal((await state.read('ToolQuery')).enabled,enabled);
    }
    assert.equal(fs.readFileSync(guide,'utf8'),old);
});
test('incomplete release fails before changes; interrupted preparation resumes without resetting overrides',async t=>{
    const {guide,old,cfg,asset,brief,run}=fixture(t);
    fs.writeFileSync(asset,'incomplete');
    await assert.rejects(run(),/Incomplete brief/);
    assert.equal(await state.read('ToolQuery'),null);
    assert.equal(fs.readFileSync(guide,'utf8'),old);
    fs.writeFileSync(asset,brief);
    const custom=JSON.stringify({...DEFAULT_CONFIG,maxExpandedPlugins:2,useRagEmbeddings:false});
    fs.writeFileSync(cfg,custom);
    const link=guide+'.check';
    fs.linkSync(guide,link);
    await assert.rejects(run(),/Unsafe tool guide/);
    assert.equal(fs.readFileSync(link,'utf8'),old);
    fs.unlinkSync(link);
    assert.equal(await run(),'upgraded');
    assert.equal(fs.readFileSync(cfg,'utf8'),custom);
    assert.equal(fs.readFileSync(guide,'utf8'),brief);
});
