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
    assert.match(content,/TopicSponsor/);
    assert.match(content,/CreateFlowlockTopic/);
    assert.match(content,/CheckTopicOwnership/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
});

test('native rendering selection follows authenticated Work source; desktop keeps the original template',async t=>{
    const values={VarRendering:'DESKTOP_NATIVE_RENDERING_FIXTURE',VarRenderingMobile:'MOBILE_NATIVE_RENDERING_FIXTURE',
        VarDivRender:'DESKTOP_DIV_RENDERING_FIXTURE',VarAdaptiveBubbleTip:'DESKTOP_BUBBLE_RENDERING_FIXTURE',
        VarDesktop:'DESKTOP_WIDGET_RENDERING_FIXTURE'};
    const previous=new Map(Object.keys(values).map(k=>[k,process.env[k]]));
    Object.assign(process.env,values);
    t.after(()=>{for(const [k,v] of previous)v===undefined?delete process.env[k]:process.env[k]=v;});
    const provider=await localProvider(t),{chat}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    const topic=await f.define({config:{name:'Render fixture',model:'synthetic',
        systemPrompt:'{{VarRendering}}\n{{VarDivRender}}\n{{VarAdaptiveBubbleTip}}\n{{VarDesktop}}'}});
    const phone=await f.mobile();
    const mobile=await phone.call(topic.route+'/send',{requestId:'native-render-mobile-001',text:'Fixture'},202);
    await wait(()=>f.core.store.work(mobile.id)?.status==='completed','mobile rendering fixture');
    let system=JSON.stringify(provider.calls.at(-1).messages.filter(m=>m.role==='system'));
    assert.match(system,/MOBILE_NATIVE_RENDERING_FIXTURE/);
    assert.doesNotMatch(system,/DESKTOP_(?:NATIVE|DIV|BUBBLE|WIDGET)_RENDERING_FIXTURE/);
    assert.doesNotMatch(system,/\{\{VarDesktop\}\}/);
    delete process.env.VarDesktop;
    const missing=await phone.call(topic.route+'/send',{requestId:'native-render-mobile-002',text:'Fixture'},202);
    await wait(()=>f.core.store.work(missing.id)?.status==='completed','mobile rendering without configured VarDesktop');
    system=JSON.stringify(provider.calls.at(-1).messages.filter(m=>m.role==='system'));
    assert.match(system,/MOBILE_NATIVE_RENDERING_FIXTURE/);
    assert.doesNotMatch(system,/\{\{VarDesktop\}\}|未配置 VarDesktop|DESKTOP_WIDGET_RENDERING_FIXTURE/);
    process.env.VarDesktop=values.VarDesktop;
    const grant=await f.pair('desktop',['read','execute']);
    const response=await f.request('/core/api/personal/'+topic.key+'/send',{headers:{Authorization:'Bearer '+grant.token},
        body:{requestId:'native-render-desktop-001',text:'Fixture'}});
    assert.equal(response.status,202);
    const desktop=await response.json();
    await wait(()=>f.core.store.work(desktop.workId||desktop.id)?.status==='completed','desktop rendering fixture');
    system=JSON.stringify(provider.calls.at(-1).messages.filter(m=>m.role==='system'));
    for(const value of [values.VarRendering,values.VarDivRender,values.VarAdaptiveBubbleTip,values.VarDesktop])assert(system.includes(value));
    assert.doesNotMatch(system,/MOBILE_NATIVE_RENDERING_FIXTURE/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
});
