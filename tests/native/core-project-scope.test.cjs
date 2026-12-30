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
    // Interleave two task-local invitations to the same project. Identity
    // checks above the adapter are exercised separately by the Core wake tests.
    fs.writeFileSync(root+'/shared.txt','base');
    const peer=async taskId=>{
        const invitation=await forge.invite({owner:'owner',space:root,agentId:'aa:'+taskId,
            projectId:id,access:'edit',taskId,check(){}});
        const call=(command,args={})=>runtime.runCoreTurn({...turn,assistantTransport(){},
            coreNativeAuthority:{agentId:'aa:'+taskId,assertCurrent(){}},projectInvitation:invitation},
            async()=>JSON.parse((await forge.processToolCall({command,path:'shared.txt',...args})).result));
        await call('AcceptInvitation');
        return {call,invitation};
    };
    const [a,b]=await Promise.all([peer('A'),peer('B')]);
    const replace={target:'base',content:'first'};
    await a.call('ReadCode');
    assert.equal((await b.call('EditCode',replace)).requiresRead,true);
    await b.call('ReadCode');
    await a.call('EditCode',replace);
    assert.equal((await b.call('EditCode',{target:'first',content:'stale'})).requiresRead,true);
    assert.equal(fs.readFileSync(root+'/shared.txt','utf8').trim(),'first');
    a.invitation.close();b.invitation.close();
    await assert.rejects(a.call('ReadCode'),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    t.diagnostic('two live invitations, no shared read proof, stale writer refused and expired handle refused');
});

test('input upgrades preserve signatures when new commands are inserted anywhere, with a boolean debug declaration',()=>{
    const name='PaperFold';
    const small={command:'Fold',parameters:{length:'integer'}},large={command:'Unfold'};
    const make=(cards,extra={})=>({name,permissions:[],pluginType:'synchronous',
        entryPoint:{command:'node measure.cjs'},communication:{protocol:'stdio'},
        capabilities:{invocationCommands:cards},...extra});
    const original=make([small,large]);
    const saved={name,enabled:true,contract:state.contract(original),
        configText:'DebugMode=true',commands:{Fold:{description:'local description'}}};
    const record=manifest=>({name,folderName:name,source:'core',manifest,enabled:false});
    const added=[{command:'New'},large,{command:'Another'},small];
    for(const DebugMode of ['boolean',{type:'boolean',description:'local log',default:false}]){
        const next=make(added,{configSchema:{DebugMode}});
        assert.equal(state.inputOnly(next),true);
        const current=state.apply(record(next),saved);
        assert.equal(current.enabled,true);
        assert.equal(current.manifest.capabilities.invocationCommands.at(-1).description,'local description');
        assert.deepEqual(current.managedState,saved);
    }
    for(const manifest of [make([small]),make([large,{...small,parameters:{length:'string'}}]),
        make(added,{configSchema:{DebugMode:'string'}}),make(added,{configSchema:{DebugMode:'boolean',key:'string'}}),
        make(added,{configSchema:{DebugMode:{type:'boolean',url:'external'}}}),
        make(added,{pluginType:'asynchronous'}),make(added,{communication:{protocol:'direct'}}),
        make(added,{entryPoint:{command:'python3 measure.py'}}),make(added,{permissions:['network']})]){
        assert.equal(state.apply(record(manifest),saved).staleState,true);
        const stale=state.apply({...record(manifest),enabled:true},{...saved,enabled:false});
        assert.ok(stale.staleState && !stale.enabled);
    }
});

for(const name of ['ArtistMatcher','SciCalculator'])test('verified previous release carries legacy settings forward once for '+name,()=>{
    const before=JSON.parse(fs.readFileSync(server+'/Plugin/'+name+'/plugin-manifest.json.block','utf8'));
    const saved=Object.freeze({name,enabled:true,contract:state.contract({...before,permissions:undefined}),
        configText:'DebugMode=false',description:'local help'});
    const row=manifest=>({name,folderName:name,source:'core',manifest,enabled:false});
    const added={...before,capabilities:{...before.capabilities,invocationCommands:[
        {commandIdentifier:'SyntheticExtra'},...before.capabilities.invocationCommands]}};
    assert.equal(state.apply(row(added),saved).staleState,true);
    const migration=state.migrateInputState(name,before,before,saved);
    assert.equal(migration.changed,true);
    assert.equal(migration.state.contract,saved.contract);
    assert.equal(state.migrateInputState(name,before,before,migration.state).changed,false);
    assert.equal(state.apply(row(added),migration.state).enabled,true);
    assert.equal(state.apply({...row(added),source:'external'},migration.state).staleState,true);
    assert.equal(state.apply({...row(added),folderName:'other'},migration.state).staleState,true);
    assert.equal(state.apply(row(added),{...migration.state,contract:'changed'}).staleState,true);
    const disabled=state.migrateInputState(name,before,added,{...saved,enabled:false});
    assert.equal(state.apply({...row(added),enabled:true},disabled.state).enabled,false);
    assert.equal(state.migrateInputState(name,before,added,disabled.state).changed,false);
    assert.equal(state.apply({...row({...before,permissions:['network']}),enabled:true},migration.state).enabled,false);
    for(const delta of [{name:'other'},{permissions:undefined},{permissions:['network']},{requiresAdmin:true},
        {entryPoint:{command:'node other.cjs'}},{capabilities:{invocationCommands:[{command:'Another'}]}}]){
        for(const [prev,next] of [[{...before,...delta},added],[before,{...added,...delta}]]){
            assert.throws(()=>state.migrateInputState(name,prev,next,saved),{code:'NATIVE_PLUGIN_MIGRATION_MISMATCH'});
        }
    }
});

test('admin saves a migrated setting against the current bundled manifest and keeps it on the next insertion',async t=>{
    const name='SciCalculator',previous=process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'pf-managed-'));
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=root;
    t.after(()=>{
        if(previous===undefined)delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;else process.env.VCP_NATIVE_PLUGIN_STATE_DIR=previous;
        fs.rmSync(root,{recursive:true,force:true});
    });
    const source=JSON.parse(fs.readFileSync(server+'/Plugin/'+name+'/plugin-manifest.json.block','utf8'));
    const saved={name,enabled:true,contract:state.contract({...source,permissions:undefined}),configText:'DebugMode=false'};
    await state.write(name,state.migrateInputState(name,source,source,saved).state);
    const express=require(server+'/node_modules/express'),app=express();
    let reloads=0;
    app.use(express.json(),require(server+'/routes/admin/plugins')({pluginManager:{
        async loadPlugins(){reloads++;return {ok:true};}
    }}));
    const socket=app.listen(0,'127.0.0.1');
    t.after(()=>{socket.closeAllConnections();socket.close();});
    await require('node:events').once(socket,'listening');
    const response=await fetch('http://127.0.0.1:'+socket.address().port+'/plugins/'+name+'/description',{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({description:'saved in admin'})});
    assert.equal(response.status,200);
    assert.equal(reloads,1);
    const current=await state.read(name);
    const updated={...source,capabilities:{invocationCommands:[
        {command:'SyntheticCount'},...source.capabilities.invocationCommands]}};
    const record=state.apply({manifest:updated,source:'core',folderName:name,name,enabled:false},current);
    assert.equal(record.enabled,true);
    assert.equal(record.managedState.configText,saved.configText);
    assert.equal(record.manifest.description,'saved in admin');
});
