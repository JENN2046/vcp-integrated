'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const OPS=path.resolve(__dirname,'../../scripts/ops/ncc-05');
const { CHAT, BOX, coreFixture, localProvider, host, wait }=require('./fixtures/coreSingleHarness.cjs');

test('managed public guidance reaches the provider using actual native variable expansion and registered manifests only',async t=>{
    require(BOX+'/modules/dotenvPatch');
    const env=require(BOX+'/node_modules/dotenv').parse(fs.readFileSync(path.join(OPS,'native-guidance.env.example')));
    const profile=JSON.parse(fs.readFileSync(path.join(OPS,'native-private-admission.json')));
    assert.equal(profile.referencedVariables.length,11);
    assert(profile.referencedVariables.every(row=>Object.hasOwn(env,row.key)));
    assert.equal(env.VCP_CORE_JEV_TOOL_ALLOWLIST,'');
    const policy=JSON.parse(fs.readFileSync(path.join(OPS,'jev_third_party_policy.json.example')));
    assert.deepEqual(policy,{mode:'selected',allowlist:[]});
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
        name:'Configuration fixture',model:'synthetic',systemPrompt:profile.referencedVariables.map(row=>'{{'+row.key+'}}').join('\n')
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
    assert.doesNotMatch(content,/\{\{(?:Var|Tar|Date|Time|Today)[A-Za-z0-9_]*\}\}/);
    assert.match(content,/私人用户描述尚未迁移/);
    assert.match(content,/表情包资源尚未准入/);
    assert.match(content,/独立日记插件尚未准入/);
    assert.match(content,/原生配置没有该变量的有效定义/);
    pluginManager.plugins.delete(manifest.name);
    pluginManager.buildVCPDescription();
    request=await send('native-config-guide-002');
    content=JSON.stringify(request.messages.filter(m=>m.role==='system'));
    assert.doesNotMatch(content,/SuperDice/);
    assert.match(content,/没有可用的VCP工具描述信息/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
});
