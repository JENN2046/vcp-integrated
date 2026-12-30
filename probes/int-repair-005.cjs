'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const S = path.resolve(__dirname,'../apps/server');
const D = path.resolve(__dirname,'../apps/desktop/VCPDistributedServer');
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(),'scope005-'));
    const a = root+'/a', b = root+'/b';
    for (const dir of [a,b]) { fs.mkdirSync(dir); fs.writeFileSync(dir+'/note','fixture'); }
    const old = process.env.ALLOWED_DIRECTORIES;
    process.env.ALLOWED_DIRECTORIES = a+','+b;
    t.after(()=>{
        if (old===undefined) delete process.env.ALLOWED_DIRECTORIES;
        else process.env.ALLOWED_DIRECTORIES=old;
        fs.rmSync(root,{recursive:true,force:true});
    });
    return {root,a,b,steps:[[a],[a,b],[b],[]]};
}
test('005 desktop profile reload, old instance and clear with inherited defaults',async t=>{
    const {root,a,b,steps}=fixture(t);
    const state=require(D+'/pluginState.cjs');
    state.bindPackagedProfile(root);
    const store=state.createPluginState({profileRoot:root});
    const file=require.resolve(D+'/Plugin/FileOperator/FileOperator');
    t.after(()=>{state.bindPackagedProfile(undefined);delete require.cache[file];});
    let live;
    const canRead=async (plugin,dir)=>plugin.processToolCall({command:'FileInfo',path:dir+'/note'}).then(()=>true,()=>false);
    for(const dirs of steps) {
        await store.update('FileOperator',{configText:'ALLOWED_DIRECTORIES='+dirs.join(',')});
        const saved=await store.read('FileOperator');
        if(live) {
            assert.equal(state.fileScopeStatus(saved,live.fileScope).matches,false);
            if(dirs.length===0) assert.equal(await canRead(live,b),true);
        }
        delete require.cache[file];
        live=require(file);
        const observation=await Promise.all([canRead(live,a),canRead(live,b)]);
        console.log('desktop',dirs.length,observation);
        assert.deepEqual(observation,[dirs.includes(a),dirs.includes(b)]);
        assert.equal(state.fileScopeStatus(saved,live.fileScope).matches,true);
    }
});
test('005 managed route, actual manifest loader and server stdio read after each reload',async t=>{
    const {root,a,b,steps}=fixture(t);
    const manager=require(S+'/Plugin');
    const old=process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=root+'/managed';
    fs.mkdirSync(process.env.VCP_NATIVE_PLUGIN_STATE_DIR,{mode:0o700});
    const state=require(S+'/modules/nativePluginState');
    const manifest=JSON.parse(fs.readFileSync(S+'/Plugin/FileOperator/plugin-manifest.json.block'));
    const name=manifest.name;
    t.after(()=>{
        manager.plugins.delete(name);
        manager.toolApprovalManager.shutdown();
        if(old===undefined) delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        else process.env.VCP_NATIVE_PLUGIN_STATE_DIR=old;
    });
    await state.write('FileOperator',{name,enabled:true,contract:state.contract(manifest),configText:'ALLOWED_DIRECTORIES='});
    const express=require('express'),app=express();
    // Avoid starting unrelated plugins. Only install the fixture's refreshed manifest.
    const loader=Object.create(manager);
    loader.loadPlugins=async()=>{
        const list=await manager._discoverLegacyPluginManifestsFromDir(S+'/Plugin');
        manager.plugins.set(name,list.find(m=>m.name===name));
        return {ok:true};
    };
    app.use(express.json(),require(S+'/routes/admin/plugins')({pluginManager:loader}));
    const server=app.listen(0,'127.0.0.1');
    await require('node:events').once(server,'listening');
    t.after(()=>{server.closeAllConnections();server.close();});
    const url='http://127.0.0.1:'+server.address().port+'/plugins/'+name+'/config';
    for(const dirs of steps){
        const configRevision=require('node:crypto').randomUUID();
        const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
            body:JSON.stringify({content:'ALLOWED_DIRECTORIES='+dirs.join(','),configRevision})});
        assert.equal(response.status,200);
        const status=await (await fetch(url+'-status')).json();
        assert.equal(status.loadedRevision,configRevision);
        const observation=[];
        for(const dir of [a,b]) {
            const res=await manager.executePlugin(name,JSON.stringify({command:'FileInfo',path:dir+'/note'}));
            observation.push(res.status==='success');
        }
        console.log('server',dirs.length,observation,status.scope);
        assert.deepEqual(observation,[dirs.includes(a),dirs.includes(b)]);
        assert.equal(status.scope.matches,true);
        assert.equal(status.scope.savedCount,dirs.length);
        assert.equal(status.scope.activeCount,dirs.length);
        assert.ok(!JSON.stringify(status).includes(root));
    }
    // Deleting the entire setting must not resurrect the process-wide defaults.
    const cleared=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({content:''})});
    assert.equal(cleared.status,200);
    const final=await (await fetch(url+'-status')).json();
    assert.equal(final.scope.activeState,'empty');
    assert.equal(final.scope.matches,true);
});

test('005 fresh desktop processes enforce both configured scopes on synthetic directories',async t=>{
    const {root,a,b}=fixture(t);
    const state=require(D+'/pluginState.cjs').createPluginState({profileRoot:root});
    const ab=a+','+b;
    const child=`
      const [base,root,a,b]=process.argv.slice(1);
      require(base+'/pluginState.cjs').bindPackagedProfile(root);
      const plugin=require(base+'/Plugin/FileOperator/FileOperator');
      const probe=async dir=>plugin.processToolCall({command:'FileInfo',path:dir+'/note'}).then(()=>true,()=>false);
      Promise.all([probe(a),probe(b)]).then(result=>console.log(JSON.stringify(result)));
    `;
    for(const [label,host,config,want] of [
        ['unconfigured',a,undefined,[true,false]],
        ['host wider',ab,a,[true,false]],['host narrower',a,ab,[true,false]],
        ['disjoint',a,b,[false,false]],['empty host','',a,[false,false]],
        ['invalid host','relative',a,[false,false]],['no host',undefined,b,[false,true]],
        ['nested host',a,root,[true,false]],['nested profile',root,b,[false,true]],
        ['explicit empty',ab,'',[false,false]],['deleted key',ab,null,[false,false]],
        ['restart after revocation',ab,null,[false,false]]
    ]) {
        if(config!==undefined) await state.update('FileOperator',{configText:config===null?'':'ALLOWED_DIRECTORIES='+config});
        const env={...process.env};
        if(host===undefined) delete env.ALLOWED_DIRECTORIES; else env.ALLOWED_DIRECTORIES=host;
        const out=require('node:child_process').execFileSync(process.execPath,['-e',child,D,root,a,b],{env,encoding:'utf8'});
        const got=JSON.parse(out.trim().split('\n').at(-1));
        console.log('005 fresh',label,got);
        assert.deepEqual(got,want,label);
    }
});
