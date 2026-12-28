'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {BOX}=require('./fixtures/coreSingleHarness.cjs');
const state=require(BOX+'/modules/nativePluginState');
const row=(manifest,folderName=manifest.name)=>({source:'core',folderName,manifest,name:manifest.name,enabled:false});
const cards=['One','Two','Three'].map(command=>({command,description:command}));
function release(n,protocol='stdio'){
    return {name:'Fixture',displayName:'Example '+n,version:'1.0.'+n,
        pluginType:protocol==='direct'?'hybridservice':'synchronous', communication:{protocol},
        entryPoint:protocol==='direct'?{script:'example.js'}:{command:'node example.js'},
        configSchema:{Setting:{type:'string'}},
        capabilities:{invocationCommands:cards.slice(0,n).reverse()}};
}

for(const protocol of ['stdio','direct'])test('managed '+protocol+' survives two upgrades, settings edits and two rollbacks',()=>{
    const [a,b,c]=[1,2,3].map(n=>release(n,protocol));
    const record=manifest=>row(manifest,'FolderAlias');
    const original={name:a.name,enabled:false,contract:state.contract(a),configText:'Setting=original'};
    const prior={...original,cardUpdate:{folder:'FolderAlias',original:original.contract,next:state.contract(b)}};
    assert.equal(state.apply(record(c),prior).staleState,true);
    let live=state.migrateCommandCards('FolderAlias',b,c,prior);
    assert.equal(state.migrateCommandCards('FolderAlias',b,c,live),live);
    const binding=live.resourceContract;
    for(const manifest of [a,b,c,b,a,c]){
        const before=state.apply(record(manifest),live);
        assert.ok(!before.staleState && before.enabled===live.enabled);
        live=state.updateSettings(before,{enabled:!before.enabled,configText:'Setting=updated',
            commands:{Three:{description:'operator text',permissions:[]}}});
        assert.equal(live.resourceContract,binding);
        assert.equal(live.contract,original.contract);
        assert.deepEqual(live.cardUpdate,prior.cardUpdate);
        const after=state.apply(record(manifest),live);
        assert.equal(after.enabled,!before.enabled);
        assert.equal(after.managedState.configText,'Setting=updated');
        assert.deepEqual(after.manifest.capabilities.invocationCommands.map(c=>c.command),
            manifest.capabilities.invocationCommands.map(c=>c.command));
        if(manifest===c){
            assert.equal(after.manifest.capabilities.invocationCommands[0].description,'operator text');
            assert.equal(after.manifest.capabilities.invocationCommands[0].permissions,undefined);
        }
    }
    for(const delta of [{entryPoint:{}},{communication:{protocol:'other'}},{permissions:['network']},
        {requiresAdmin:true},{configSchema:{}},{hasApiRoutes:true},{nativeConversation:{}},
        {agentCallable:false},{scheduledTasks:[{}]},{webSocketPush:{}},{requiresKnowledgeBaseManager:true}]){
        const changed={...a,...delta};
        const rejected=state.apply({...record(changed),enabled:true},{...live,enabled:true});
        assert.ok(rejected.staleState && !rejected.enabled);
        assert.throws(()=>state.migrateCommandCards('FolderAlias',a,changed,live));
    }
    for(const changed of [{...record(a),source:'external'},row(a,'Other')])
        assert.equal(state.apply(changed,live).staleState,true);
    for(const delta of [{contract:'different'},{resourceContract:null},{cardUpdate:undefined}]){
        assert.equal(state.apply(record(a),{...live,...delta}).staleState,true);
    }
});

test('saving a pure-input setting does not advance its minimum command set or relax the proof',()=>{
    const make=n=>({...release(n),permissions:[],configSchema:{}});
    const first=make(1),latest=make(3);
    const saved={name:first.name,enabled:true,contract:state.contract(first)};
    const updated=state.updateSettings(state.apply(row(latest),saved),{description:'changed'});
    assert.equal(updated.contract,saved.contract);
    assert.equal(state.apply(row(first),updated).enabled,true);
    for(const change of [{permissions:undefined},{permissions:['network']},{capabilities:{invocationCommands:[cards[1]]}}])
        assert.equal(state.apply(row({...latest,...change}),updated).staleState,true);
    assert.throws(()=>state.migrateCommandCards(first.name,first,latest,saved));
    const old={...saved,contract:state.contract({...first,permissions:undefined})};
    const unproven=state.updateSettings(state.apply(row(first),old),{description:'changed'});
    assert.equal(unproven.inputContract,undefined);
    assert.equal(state.apply(row(latest),unproven).staleState,true);
});

test('the actual admin route preserves one active manifest setting across three releases',async t=>{
    const env=process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'admin-lifecycle-'));
    t.after(()=>{
        if(env===undefined)delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        else process.env.VCP_NATIVE_PLUGIN_STATE_DIR=env;
        fs.rmSync(root,{recursive:true,force:true});
    });
    const db=process.env.VCP_NATIVE_PLUGIN_STATE_DIR=root+'/state';
    fs.mkdirSync(db,{mode:0o700});
    const dir=root+'/Plugin/Fixture';
    fs.mkdirSync(dir,{recursive:true});
    fs.mkdirSync(root+'/routes/admin',{recursive:true});
    for(const where of ['modules','node_modules','routes/admin/lib'])
        fs.symlinkSync(path.join(BOX,where),path.join(root,where),'junction');
    fs.copyFileSync(BOX+'/routes/admin/plugins.js',root+'/routes/admin/plugins.js');
    const express=require(BOX+'/node_modules/express'),app=express();
    app.use(express.json(),require(root+'/routes/admin/plugins')({pluginManager:{
        async loadPlugins(){return {ok:true};}
    }}));
    const listener=app.listen(0,'127.0.0.1');
    t.after(()=>{listener.closeAllConnections();listener.close();});
    await require('node:events').once(listener,'listening');
    let first;
    for(const n of [1,2,3,2,1]){
        const manifest=release(n);
        fs.writeFileSync(dir+'/plugin-manifest.json',JSON.stringify(manifest));
        const response=await fetch('http://127.0.0.1:'+listener.address().port+'/plugins/Fixture/config',{
            method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({content:'Setting='+n})});
        assert.equal(response.status,200);
        const saved=await state.read('Fixture');
        first??=saved;
        assert.equal(saved.contract,first.contract);
        assert.equal(saved.resourceContract,first.resourceContract);
        assert.equal(saved.configText,'Setting='+n);
    }
});

test('input-only release provenance follows unchanged entry and assets across unspecialized command cards', t=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'input-release-')));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const priorManifest={...release(1),permissions:[],configSchema:{}};
    const install=(v,manifest)=>{
        const dir=path.join(root,v,manifest.name);
        fs.mkdirSync(dir+'/assets',{recursive:true});
        fs.writeFileSync(dir+'/example.js','// fixture');
        fs.writeFileSync(dir+'/assets/lookup.json','{"a":1}');
        fs.writeFileSync(dir+'/plugin-manifest.json'+(v==='first'?'.block':''),JSON.stringify(manifest));
        return dir;
    };
    const priorDir=install('first',priorManifest);
    const releases=[1,2,3].map(n=>{
        const manifest={...release(n),configSchema:{}};
        return {...row(manifest),pluginPath:install(String(n),manifest),enabled:true};
    });
    const [first,second,last]=releases;
    const {manifest:nextManifest,pluginPath:nextDir}=first;
    const old={name:first.name,contract:state.contract(priorManifest),enabled:true,configText:'DebugMode=false'};
    const params={priorDir,nextDir,priorManifest,nextManifest,saved:old};
    const deny={code:'NATIVE_PLUGIN_MIGRATION_MISMATCH'};
    assert.equal(state.inputOnly(nextManifest),false);
    assert.equal(state.verifyInputRelease(nextDir,nextManifest,old),false);
    assert.throws(()=>state.attestInputRelease({...params,saved:{...old,contract:state.contract(nextManifest)}}),deny);
    let saved=state.attestInputRelease(params);
    const legacy=structuredClone(saved);
    delete legacy.inputRelease.tree;
    assert.deepEqual(state.attestInputRelease({...params,saved:legacy}),saved);
    const upgrade={priorDir:nextDir,priorManifest:nextManifest,nextDir:second.pluginPath,nextManifest:second.manifest,saved};
    assert.equal(state.attestInputRelease(upgrade),saved);
    assert.deepEqual(state.attestInputRelease({...upgrade,saved:legacy}),saved);
    for(const r of [first,second,last,second,first]){
        const read=state.apply(r,saved);
        assert.ok(!read.staleState && read.enabled);
        assert.equal(state.verifyInputRelease(r.pluginPath,read.manifest,saved),true);
        saved=state.updateSettings(read,{description:'operator help',commands:{One:{description:'mine'}}});
        assert.equal(saved.contract,old.contract);
    }
    assert.equal(state.apply({...row(priorManifest),pluginPath:priorDir},saved).enabled,true);
    const blocked=(r,s=saved)=>{
        const applied=state.apply(r,s);
        assert.ok(applied.staleState && !applied.enabled);
    };
    blocked({...first,source:'external'});
    blocked({...first,folderName:'other'});
    blocked(first,{...saved,contract:'changed'});
    blocked(first,{...saved,inputRelease:{...saved.inputRelease,required:[]}});
    blocked(first,legacy);
    blocked(first,{...saved,inputRelease:{...saved.inputRelease,tree:'0'.repeat(64)}});
    const file=nextDir+'/plugin-manifest.json';
    for(const patch of [{requiresAdmin:true},{permissions:['network']},{entryPoint:{command:'node other.js'}},
        {configSchema:{upload:{type:'boolean'}}},{nativeConversation:{}},{agentCallable:false},
        {capabilities:{invocationCommands:[{command:'One',permissions:['network']}]}},
        {capabilities:{invocationCommands:[{command:'Other'}]}}]){
        const manifest={...nextManifest,...patch};
        fs.writeFileSync(file,JSON.stringify(manifest));
        blocked({...first,manifest});
        assert.throws(()=>state.attestInputRelease({...params,nextManifest:manifest}),deny);
    }
    fs.writeFileSync(file,JSON.stringify(nextManifest));
    for(const rel of ['example.js','assets/lookup.json']){
        const target=path.join(nextDir,rel);
        const base=path.join(priorDir,rel);
        fs.writeFileSync(target,'changed');
        assert.throws(()=>state.attestInputRelease(upgrade),deny);
        assert.throws(()=>state.attestInputRelease(params),deny);
        for(const link of [fs.linkSync,fs.symlinkSync]){
            fs.unlinkSync(target);
            link(base,target);
            assert.throws(()=>state.attestInputRelease(upgrade),deny);
            assert.throws(()=>state.attestInputRelease(params),deny);
        }
        fs.unlinkSync(target);
        fs.copyFileSync(base,target);
    }
    fs.writeFileSync(nextDir+'/unexpected.py','added');
    // A load checks state and manifest only, even when the tree is inaccessible.
    const scan=t.mock.method(fs,'readdirSync',()=>{throw Error('unexpected runtime scan')});
    assert.equal(state.apply(first,saved).enabled,true);
    assert.equal(scan.mock.callCount(),0);
    scan.mock.restore();
    assert.throws(()=>state.attestInputRelease(upgrade),deny);
    assert.throws(()=>state.attestInputRelease(params),deny);
});
