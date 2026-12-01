'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const { CHAT, BOX, coreFixture, localProvider, host, wait }=require('./fixtures/coreSingleHarness.cjs');

test('managed public guidance reaches the provider using actual native variable expansion and registered manifests only',async t=>{
    const env=Object.fromEntries(fs.readFileSync(path.join(BOX,'core/configDefaults/native-guidance.env.example'),'utf8')
        .split(/\r?\n/).filter(line=>line&&!line.startsWith('#')).map(line=>line.split('=',2)));
    assert.equal(env.JEV_THIRD_PARTY_EXP,'false');
    assert.equal(env.VCP_FC_DEBUG,'false');
    assert(!Object.keys(env).some(k=>/(API_KEY|PASSWORD|TOKEN|SECRET)/.test(k)));
    const previous=new Map(Object.keys(env).map(key=>[key,process.env[key]]));
    Object.assign(process.env,env);
    t.after(()=>{for(const [key,value] of previous)value===undefined?delete process.env[key]:process.env[key]=value;});
    const provider=await localProvider(t);
    const {chat,pluginManager}=host(provider);
    const tvs=require(BOX+'/modules/tvsManager');
    tvs.setTvsDir(path.join(BOX,'TVStxt'));
    const manifest=JSON.parse(fs.readFileSync(path.join(CHAT,'VCPDistributedServer/Plugin/VCPSuperDice/plugin-manifest.json'),'utf8'));
    const prior=pluginManager.plugins.get(manifest.name);
    // Description-only fixture: no production node, no dispatcher or dice result.
    pluginManager.plugins.set(manifest.name,{...manifest,isDistributed:true,serverId:'fixture-description-only'});
    pluginManager.buildVCPDescription();
    t.after(()=>{
        if(prior)pluginManager.plugins.set(manifest.name,prior);
        else pluginManager.plugins.delete(manifest.name);
        pluginManager.buildVCPDescription();
    });
    const f=await coreFixture(t,chat,{jevService:null});
    const topic=await f.define({ownerId:'ConfigFixture',topicId:'tool-discovery',config:{
        name:'Configuration fixture',model:'synthetic',systemPrompt:'{{VarToolList}}\n{{VarJEVTool}}'
    }});
    const phone=await f.mobile();
    async function send(requestId){
        const result=await phone.call(topic.route+'/send',{requestId,text:'Read the available tool guidance only.'},202);
        await wait(()=>f.core.store.work(result.id)?.status==='completed','configuration fixture request completes');
        return provider.calls.at(-1);
    }
    let request=await send('native-config-guide-001');
    let content=JSON.stringify(request.messages.filter(m=>m.role==='system'));
    assert.match(content,/SuperDice/);
    assert.match(content,/<<<\[TOOL_REQUEST\]>>>/);
    assert.match(content,/notation/);
    assert.match(content,/第三方 JEV 实验保持关闭/);
    assert.doesNotMatch(content,/\{\{(?:VarToolList|VarJEVTool|VCPAllTools)\}\}/);
    assert(!Object.hasOwn(request,'tools'));
    pluginManager.plugins.delete(manifest.name);
    pluginManager.buildVCPDescription();
    request=await send('native-config-guide-002');
    content=JSON.stringify(request.messages.filter(m=>m.role==='system'));
    assert.doesNotMatch(content,/SuperDice/);
    assert.match(content,/没有可用的VCP工具描述信息/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
});
