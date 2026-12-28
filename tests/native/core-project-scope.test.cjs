'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const server=process.env.VCP_TEST_SERVER||path.resolve(__dirname,'../../apps/server');
const state=require(server+'/modules/nativePluginState');

test('bundled input-only additions preserve managed choices without trusting older unsigned permission fields',()=>{
    const source={name:'Sampler',permissions:[],pluginType:'synchronous',entryPoint:{command:'node sample.cjs'},
        communication:{protocol:'stdio'},capabilities:{invocationCommands:[{command:'Size',description:'size'}]}};
    const upgraded={...source,capabilities:{invocationCommands:[...source.capabilities.invocationCommands,{command:'Count'}]}};
    const record={name:'Sampler',folderName:'Sampler',source:'core',enabled:false,manifest:upgraded};
    const old={name:'Sampler',contract:state.contract(source),enabled:true,configText:'DebugMode=false',
        commands:{Size:{description:'custom'}}};
    const live=state.apply(record,old);
    assert.equal(live.enabled,true);
    assert.equal(live.managedState.configText,'DebugMode=false');
    assert.equal(live.manifest.capabilities.invocationCommands[0].description,'custom');
    assert.equal(live.manifest.capabilities.invocationCommands[1].command,'Count');
    assert.equal(state.apply({...record,enabled:true},{...old,enabled:false}).enabled,false);
    const legacy={...old,contract:state.contract({...source,permissions:undefined})};
    assert.equal(state.apply({...record,manifest:source},legacy).enabled,true);
    assert.equal(state.apply(record,legacy).staleState,true);
    assert.equal(state.apply({...record,source:'external'},old).staleState,true);
    for(const change of [{permissions:['network']},{permissions:undefined},{entryPoint:{command:'node other.js'}},
        {requiresAdmin:true},{nativeConversation:true},{configSchema:{extra:{}}},{agentCallable:false},
        {capabilities:{invocationCommands:[{command:'Other'},{command:'Count'}]}},
        {capabilities:{invocationCommands:[{command:'Size'},{command:'Size'}]}}]){
        assert.equal(state.apply({...record,manifest:{...upgraded,...change}},old).staleState,true);
    }
});

test('ProjectForge binds desktop commands to a single owner project for chat and autonomous work',async t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pf-owner-'));
    const root=fs.mkdtempSync(dir+'/workspace-');
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    for(const [key,value] of Object.entries({VCP_CORE_R3_NATIVE_OWNER:'owner',VCP_CORE_R3_NATIVE_SPACE:root,VCP_CORE_DATA_DIR:dir})){
        const previous=process.env[key];
        process.env[key]=value;
        t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
    }
    const forge=require(server+'/Plugin/ProjectForge/index.cjs');
    t.after(()=>forge.shutdown());
    const runtime=require(server+'/modules/requestExecutionContext');
    const owner={agentId:'owner',assertCurrent(){}};
    const turn={workId:'fixture',coreNativeAuthority:owner,fence(){}};
    const policy={personal:true,space:root,project:root};
    const args={command:'ListProjects',workspace:'all',projectId:'other',includeDeleted:true};
    let id;
    for(const chat of [true,false])await runtime.runCoreTurn({...turn,...(chat?
        {privateOwnerTurn:true,currentOwnerInput:'project',ownerProject:()=>root,clientKind:'desktop'}:
        {research:{ownerAuthority:owner,projectSpace:()=>root}})},async()=>{
        const cards=forge.describeScope({...policy,chat});
        assert.ok(cards.some(c=>c.command==='ListProjects'));
        assert.doesNotMatch(JSON.stringify(cards),/p1a2b|includeDeleted|overwrite|RemoveFile|MountRepo|Bash/);
        const create=cards.find(c=>c.command==='CreateFile');
        assert.deepEqual(Object.keys(create.parameters.properties),['path','content']);
        assert.deepEqual(Object.keys(JSON.parse(create.example)),['tool_name','command','path','content']);
        for(const invalid of [{title:'no seq'},{add:'  '},{seq:1},{add:'do not add',done:'[broken'}])
            await assert.rejects(forge.processToolCall({command:'UpdateTodos',...invalid}),{code:'TOOL_NOT_SENT'});
        assert.equal(forge.assertCoreAuthority(args).access,'read');
        assert.throws(()=>forge.assertCoreAuthority({command:'DeleteProjects'}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
        const sample=JSON.parse((await forge.processToolCall(args)).result);
        assert.ok(sample.projectId);
        if(!id)id=sample.projectId;
        assert.equal(sample.projectId,id);
        assert.ok(sample.text.includes(id));
        assert.doesNotMatch(sample.text,/全部工作区|other/);
    });
    await runtime.runCoreTurn({...turn,delegation:{space:root,access:'read'}},async()=>{
        assert.ok(!forge.describeScope({space:root,access:'read'}).some(c=>c.command==='ListProjects'));
        assert.throws(()=>forge.assertCoreAuthority(args),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    });
});
