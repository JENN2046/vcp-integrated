'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { once } = require('node:events');
const { CHAT, BOX, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

const native = require(BOX+'/modules/requestExecutionContext');
const ToolExecutor = require(BOX+'/modules/vcpLoop/toolExecutor');
const planner = require(BOX+'/modules/jevToolCallExp');
const { JevThirdPartyRegistry } = require(BOX+'/modules/jevThirdPartyRegistry');
const { JevClient } = require(BOX+'/modules/jevClient');
const { coreJevToolAdmission } = require(BOX+'/core/jevToolAdmission');
const name = 'NccDecisionFixture';
const manifest = {
    name, displayName: name, pluginType:'synchronous', serverId:'fixture',
    capabilities:{invocationCommands:[{commandIdentifier:'describe',description:'Format a synthetic test label.'}]},
    jev:{schemaVersion:1,enabled:true,category:'媒体娱乐',jevDescPrompt:'Format a synthetic label.',
        jevPrompt:'Choose the label style.',defaultCommand:'describe',
        commands:[{commandIdentifier:'describe',description:'Format label',aliases:['格式化'],parameters:{
            text:{type:'text',required:true,source:'primary',maxLength:100,description:'Synthetic label'},
            style:{type:'enum',required:false,description:'Label style',values:{plain:'Plain label',ornate:'Decorated label'},default:'plain'}
        }}]}
};
const expr = '请使用 {媒体娱乐} 中的 '+String.fromCharCode(96)+name+String.fromCharCode(96)+'，格式化【NCC05-SYNTHETIC】。';
const virtualName = planner.config.virtualToolName;
const call = expression => ({ name:virtualName, args:{expression} });
function envFixture(t, values) {
    const old=Object.fromEntries(Object.keys(values).map(k=>[k,process.env[k]]));
    for(const [k,v] of Object.entries(values)) v===undefined?delete process.env[k]:process.env[k]=v;
    t.after(()=>{for(const [k,v] of Object.entries(old))v===undefined?delete process.env[k]:process.env[k]=v;});
}
async function decisionServer(t) {
    const calls=[];
    const server=http.createServer(async(req,res)=>{
        const chunks=[];for await(const c of req)chunks.push(c);
        const body=JSON.parse(Buffer.concat(chunks));
        calls.push({body,authorized:req.headers.authorization==='Bearer ncc05-synthetic-fixture'});
        const answers=Object.fromEntries(Object.entries(body.questions).map(([key,q])=>[
            key,q.type==='choice'?{type:'choice',choice:Object.hasOwn(q.criteria,'ornate')?'ornate':Object.keys(q.criteria)[0],confidence:.99}:{type:'noul',noul:0}
        ]));
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({answers}));
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    const client=new JevClient({apiKey:'ncc05-synthetic-fixture',provider:'typesafe',url:'http://127.0.0.1:'+server.address().port,model:'fixture',maxRetries:0,keepAlive:false});
    t.after(async()=>{client.destroy();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
    return {client,calls};
}

test('Core native planner denies missing, wildcard, unselected, offline and unrestricted JEV before provider I/O',async t=>{
    const d=await fs.mkdtemp(path.join(os.tmpdir(),'ncc05-policy-'));
    t.after(()=>fs.rm(d,{recursive:true,force:true}));
    const policyPath=path.join(d,'selected.json');
    const registry=new JevThirdPartyRegistry({policyPath});
    const {client,calls}=await decisionServer(t);
    const original={client:planner.jevClient,registry:planner.thirdPartyRegistry,env:planner.env};
    t.after(()=>{planner.jevClient=original.client;planner.thirdPartyRegistry=original.registry;planner.env=original.env;});
    planner.jevClient=client;planner.thirdPartyRegistry=registry;planner.env=process.env;
    envFixture(t,{VCP_CORE_JEV_TOOL_ALLOWLIST:undefined,JEV_THIRD_PARTY_EXP:'true',JEV_THIRD_PARTY_ALLOWLIST:undefined});
    registry.build([{manifest,enabled:true,origin:'cloud',serverId:'fixture'}]);
    assert.equal(registry.getEntry(name).validation.status,'valid',JSON.stringify(registry.getEntry(name).validation));
    const pluginManager={plugins:new Map([[name,manifest]]),getPlugin:n=>pluginManager.plugins.get(n)};
    const executor=new ToolExecutor({pluginManager,webSocketServer:{broadcast(){}}});
    let fences=0,revoked=false;
    const scope={workId:'synthetic-ncc05',signal:new AbortController().signal,fence(){fences++;if(revoked)throw Object.assign(Error('WORK_AUTHORITY_REVOKED'),{code:'WORK_AUTHORITY_REVOKED'});}};
    const expand=()=>native.runCoreTurn(scope,()=>executor.expandCalls([call(expr)]));
    const reject=async(code)=>{
        const expanded=await expand();
        assert.equal(expanded.length,1);assert.equal(expanded[0].name,virtualName);
        const result=await native.runCoreTurn(scope,()=>executor.execute(expanded[0]));
        assert.equal(result.success,false);assert.match(JSON.stringify(result),new RegExp(code));
        assert.equal(calls.length,0,'denied planning must never contact provider');
    };
    await reject('CORE_JEV_TOOL_NOT_ADMITTED');
    process.env.JEV_THIRD_PARTY_ALLOWLIST=name;
    assert.deepEqual(registry.getAllowlist(process.env),[name]);
    // A legacy environment fallback is not the explicit selected document.
    await reject('CORE_JEV_TOOL_NOT_ADMITTED');
    await fs.writeFile(policyPath,JSON.stringify({mode:'unrestricted'}));
    assert.equal(registry.getAllowlist(process.env),null);
    await reject('CORE_JEV_TOOL_NOT_ADMITTED');
    await fs.writeFile(policyPath,'{invalid');
    await reject('CORE_JEV_TOOL_NOT_ADMITTED');
    await fs.writeFile(policyPath,JSON.stringify({mode:'selected',allowlist:[]}));
    await reject('CORE_JEV_TOOL_NOT_ADMITTED');
    await fs.writeFile(policyPath,JSON.stringify({mode:'selected',allowlist:['OtherTool']}));
    await reject('CORE_JEV_TOOL_NOT_ADMITTED');
    await fs.writeFile(policyPath,JSON.stringify({mode:'selected',allowlist:[name]}));
    pluginManager.plugins.delete(name);
    await reject('CORE_JEV_TOOL_UNAVAILABLE');
    pluginManager.plugins.set(name,{...manifest,serverId:'different'});
    await reject('CORE_JEV_TOOL_UNAVAILABLE');
    pluginManager.plugins.set(name,manifest);
    const admitted=await expand();
    assert.equal(admitted[0].name,name);
    assert.equal(admitted[0].args.command,'describe');
    assert.equal(admitted[0].args.text,'NCC05-SYNTHETIC');
    assert.equal(admitted[0].args.style,'ornate');
    assert.equal(calls.length,1);
    assert.equal(calls[0].authorized,true);
    assert(calls[0].body.questions.p_style);
    assert(fences>0);
    // No real plugin dispatcher is installed. This is a native semantic
    // planning/transport test, not tool execution or an external provider test.
    revoked=true;
    const denied=await expand();
    assert.equal(denied[0].name,virtualName);assert.equal(calls.length,1);
});

test('admission requires the complete builtin target set before any argument decision and rechecks native state',async t=>{
    const {client,calls}=await decisionServer(t);
    const {JevToolCallExp}=require(BOX+'/modules/jevToolCallExp');
    const nativePlanner=new JevToolCallExp({jevClient:client});
    const plugins=new Map(['VSearch','UrlFetch'].map(n=>[n,{name:n}]));
    const d=await fs.mkdtemp(path.join(os.tmpdir(),'ncc-native-jev-builtin-'));
    t.after(()=>fs.rm(d,{recursive:true,force:true}));
    const policyPath=path.join(d,'policy.json');
    const registry=new JevThirdPartyRegistry({policyPath});
    nativePlanner.thirdPartyRegistry=registry;
    const env={};
    const policy=names=>fs.writeFile(policyPath,JSON.stringify({mode:'selected',allowlist:names}));
    await policy(['VSearch']);
    const admit=coreJevToolAdmission({planner:nativePlanner,pluginManager:{plugins},env,assertCurrent(){}});
    const expression='请使用 {联网搜索} 中的 '+String.fromCharCode(96)+'VSearch'+String.fromCharCode(96)+' 与 '+String.fromCharCode(96)+'UrlFetch'+String.fromCharCode(96)+'，检索【NCC05-SYNTHETIC】并读取[https://example.invalid/]。';
    await assert.rejects(nativePlanner.plan(expression,{},admit),{code:'CORE_JEV_TOOL_NOT_ADMITTED'});
    assert.equal(calls.length,0);
    await policy(['VSearch','UrlFetch']);
    assert.doesNotThrow(()=>admit(['VSearch','UrlFetch']));
    await policy(['VSearch']);
    assert.throws(()=>admit(['VSearch','UrlFetch']),{code:'CORE_JEV_TOOL_NOT_ADMITTED'});
    await policy(['VSearch','UrlFetch']);
    plugins.delete('UrlFetch');
    assert.throws(()=>admit(['VSearch','UrlFetch']),{code:'CORE_JEV_TOOL_UNAVAILABLE'});
    const unconfigured={jevClient:{isConfigured:()=>false},thirdPartyRegistry:registry};
    const unconfiguredAdmission=coreJevToolAdmission({planner:unconfigured,pluginManager:{plugins},env,assertCurrent(){}});
    assert.throws(()=>unconfiguredAdmission(['VSearch']),{code:'CORE_JEV_PROVIDER_NOT_CONFIGURED'});
    assert.doesNotThrow(()=>unconfiguredAdmission(['VSearch'],{localOnly:true}));
});

test('built-in local JEV planning needs no Provider or selected policy', async () => {
    const {JevToolCallExp}=require(BOX+'/modules/jevToolCallExp');
    const nativePlanner=new JevToolCallExp({jevClient:{isConfigured:()=>false}});
    nativePlanner.thirdPartyRegistry={getAllowlist(){throw Error('Local planning accessed Provider policy');}};
    const plugins=new Map([['LightMemo',{name:'LightMemo'}]]);
    const admit=coreJevToolAdmission({planner:nativePlanner,pluginManager:{plugins},assertCurrent(){},
        assertExternalDispatch(){throw Error('Local planning attempted external dispatch');}});
    const [planned]=await nativePlanner.plan('请使用 {日用工具} 中的 `LightMemo` 检索【隔离检索标记】。',{},admit);
    assert.equal(planned.name,'LightMemo');
    assert.equal(planned.args.query,'隔离检索标记');
});

test('pinned SuperDice semantic declaration remains rejected by native registry; direct description is unchanged',async()=>{
    const original=JSON.parse(await fs.readFile(path.join(CHAT,'VCPDistributedServer/Plugin/VCPSuperDice/plugin-manifest.json'),'utf8'));
    const registry=new JevThirdPartyRegistry();
    registry.build([{manifest:original,enabled:true,origin:'cloud',serverId:'fixture'}]);
    const entry=registry.getEntry('SuperDice');
    assert.equal(entry.validation.status,'invalid');
    assert.match(entry.validation.errors.join('\n'),/gemstone.*gemstoneMarble/);
    assert.equal(registry.getRunnableEntry('SuperDice'),null);
    const direct=original.capabilities.invocationCommands.find(c=>c.commandIdentifier==='roll');
    assert.match(direct.description,/notation/);
});

test('real Core Work receives a denied semantic receipt with no actual invocation when policy is empty',async t=>{
    envFixture(t,{VCP_CORE_JEV_TOOL_ALLOWLIST:'',JEV_THIRD_PARTY_EXP:'false'});
    const provider=await localProvider(t),{chat}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    const a=await f.define({config:{name:'Synthetic',model:'synthetic',systemPrompt:'Isolated fixture.'}});
    const text=['<<<[TOOL_REQUEST]>>>','JEV:「始」'+'请使用 {联网搜索} 中的 `VSearch` 检索【NCC05-SYNTHETIC】。'+'「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
    provider.setReply((body,res)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:JSON.stringify(body.messages).includes('CORE_JEV_TOOL_NOT_ADMITTED')?'Semantic planning was denied.':text},finish_reason:'stop'}]})));
    const phone=await f.mobile();
    const result=await phone.call(a.route+'/send',{requestId:'ncc05-denied-001',text:'Synthetic planning test'},202);
    await wait(()=>f.core.store.work(result.id)?.status==='completed','denied JEV settles');
    assert.equal(provider.calls.length,2);
    assert.match(JSON.stringify(provider.calls[1].messages),/CORE_JEV_TOOL_NOT_ADMITTED/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
});

test('Core group decision credential and actual native client transport are independent of semantic tool admission',async t=>{
    envFixture(t,{
        VCP_CORE_JEV_API_KEY:undefined,VCP_CORE_JEV_PROVIDER:undefined,VCP_CORE_JEV_URL:undefined,VCP_CORE_JEV_MODEL:undefined,
        JEV_API_KEY:'tool-channel-synthetic-fixture',JEV_API_URL:undefined,JEV_PROXY_URL:undefined,
        VCP_CORE_JEV_TOOL_ALLOWLIST:'',JEV_THIRD_PARTY_EXP:'false'
    });
    const {configuredJev}=require(BOX+'/core/jev');
    assert.equal(configuredJev(),null,'tool credential does not enable group decisions');
    const calls=[];
    const server=http.createServer(async(req,res)=>{
        const chunks=[];for await(const c of req)chunks.push(c);
        const body=JSON.parse(Buffer.concat(chunks));
        calls.push({body,groupCredential:req.headers.authorization==='Bearer group-channel-synthetic-fixture'});
        res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({answers:{continue_discussion:{type:'noul',noul:.1}}}));
    });
    server.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
    process.env.VCP_CORE_JEV_API_KEY='group-channel-synthetic-fixture';
    process.env.VCP_CORE_JEV_PROVIDER='typesafe';
    process.env.VCP_CORE_JEV_URL='http://127.0.0.1:'+server.address().port;
    process.env.VCP_CORE_JEV_MODEL='group-fixture';
    const service=configuredJev();
    assert.equal((await service.getStatus()).configured,true);
    const decision=await service.decide('Synthetic group state',{continue_discussion:{type:'noul',instructions:'Whether to continue the synthetic discussion'}},{maxRetries:0,timeoutMs:5000});
    assert.equal(decision.answers.continue_discussion.noul,.1);
    assert.equal(calls.length,1);
    assert(calls[0].groupCredential);
    assert.equal(calls[0].body.model,'group-fixture');
    process.env.VCP_CORE_JEV_MODEL='gemini-decision-2';
    await configuredJev().decide('Synthetic group state',{vote:{type:'noul',instructions:'Continue?'}},{maxRetries:0});
    assert.equal(calls[1].body.input,'Synthetic group state');
    assert.equal(calls[1].body.state,undefined);
    assert(calls[1].groupCredential);
    delete process.env.VCP_CORE_JEV_URL;
    assert.equal(configuredJev(),null,'no implicit decision endpoint');
    assert.equal(calls.length,2);
    const admit=coreJevToolAdmission({planner,pluginManager:{plugins:new Map()},assertCurrent(){}});
    assert.throws(()=>admit([name]),{code:'CORE_JEV_TOOL_NOT_ADMITTED'});
});
