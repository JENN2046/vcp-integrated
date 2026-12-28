'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
const {BOX}=require('./fixtures/coreSingleHarness.cjs');
const native=require(BOX+'/modules/requestExecutionContext');
const {createWorkAuthority}=require(BOX+'/core/nativeCapabilityGrants');
const source=require(BOX+'/Plugin/R3Source/index.cjs');
const query=require(BOX+'/Plugin/ToolQuery');
const repo='example/public-project';
function turn(run, options={}, grants=()=>({publicRepositories:[repo]})){
    return native.runCoreTurn({privateOwnerTurn:true,clientKind:'desktop',readOnlyNow:true,
        coreNativeAuthority:createWorkAuthority(grants,'personal','owner',()=>{}),
        workId:'public-task',signal:new AbortController().signal,fence(){},...options},run);
}
const head='a'.repeat(40),tree='b'.repeat(40);
const text='const sample = 1;\nfunction pick() { return sample; }';
const oid=crypto.createHash('sha1').update('blob '+text.length+'\0'+text).digest('hex');
function api(t,overrides={}) {
    const requests=[];
    const responses={'commits?per_page=1':[{sha:head,commit:{tree:{sha:tree}}}],
        ['git/trees/'+tree+'?recursive=1']:{sha:tree,truncated:false,tree:[
            {path:'src/example.js',sha:oid,type:'blob',size:text.length,mode:'100644'},
            {path:'link.js',sha:oid,type:'blob',size:9,mode:'120000'},
            {path:'.env',sha:oid,type:'blob',size:22,mode:'100644'}]},
        ['git/blobs/'+oid]:{sha:oid,size:text.length,content:Buffer.from(text).toString('base64'),encoding:'base64'},...overrides};
    t.mock.method(globalThis,'fetch',async(url,opts)=>{
        assert.equal(opts.redirect,'error');
        assert(!opts.headers.Authorization);
        const key=url.slice(('https://api.github.com/repos/'+repo+'/').length);
        assert.equal(url,'https://api.github.com/repos/'+repo+'/'+key);
        requests.push(key);
        return Response.json(responses[key]);
    });
    return requests;
}
const invoke=async args=>JSON.parse((await source.processToolCall(args)).result);
test('owner chat pins one default branch tree, searches locally and fetches only the selected ordinary blob',async t=>{
    const requests=api(t);
    let active=true;
    await turn(async()=>{
        const [a,b]=await Promise.all([invoke({command:'Find',query:'example'}),invoke({command:'Find'})]);
        assert.deepEqual(a.paths,['src/example.js']);assert.deepEqual(b,a);
        for(const p of ['../etc','link.js','https://invalid.test','.env'])
            assert.ok((await invoke({command:'Read',path:p})).error);
        assert.deepEqual(requests,['commits?per_page=1','git/trees/'+tree+'?recursive=1']);
        const result=await invoke({command:'Read',path:a.paths[0],query:'pick'});
        assert.equal(result.head,head);assert.equal(result.blob,oid);
        assert.match(result.lines.at(-1)[1],/function pick/);
        assert.equal(requests.length,3);
        active=false;
        await assert.rejects(invoke({command:'Find'}),/REVOKED|DENIED/);
    },{},()=>active?{publicRepositories:[repo]}:{});
});
test('no inherited grant through group, AA, delegated or unsigned arbitrary URL',async t=>{
    const calls=api(t);
    for (const opts of [{inlineAssistant:true},{privateOwnerTurn:false},{delegation:{}},{clientKind:'dws'}])
        await turn(()=>assert.rejects(invoke({command:'Find'}),/DENIED/),opts);
    for (const grants of [{},{publicRepositories:['../oops']},{publicRepositories:['other/../../repo']}] )
        await turn(()=>assert.rejects(invoke({command:'Find'}),/DENIED/),{},()=>grants);
    for(const args of [{command:'Opportunity'},{command:'Read',url:'https://example.org'},{command:'Read',repository:'other/repo'}])
        await turn(()=>assert.rejects(invoke(args),/DENIED/));
    assert.equal(calls.length,0);
});
test('incomplete index and mismatched blobs never supply unverified content',async t=>{
    const calls=api(t,{['git/blobs/'+oid]:{sha:oid,size:2,content:'eHg=',encoding:'base64'}});
    await turn(async()=>{
        const r=await invoke({command:'Read',path:'src/example.js'});
        assert.ok(r.error);assert(!r.lines);assert.equal(calls.length,3);
    });
    t.mock.restoreAll();
    api(t,{['git/trees/'+tree+'?recursive=1']:{sha:tree,truncated:true,tree:[]}});
    await turn(async()=>assert.ok((await invoke({command:'Find'})).error));
});
test('read-only scoped catalog, batch and full help agree on the device and granted repository',async t=>{
    const pm=require(BOX+'/Plugin');
    t.after(()=>pm.toolApprovalManager.shutdown());
    for (const [name,module] of [['R3Source',source],['ToolQuery',query]]){
        const basePath=path.join(BOX,'Plugin',name);
        const manifest={...JSON.parse(fs.readFileSync(basePath+'/plugin-manifest.json.block')),basePath};
        pm.plugins.set(name,manifest);pm.serviceModules.set(name,{manifest,module});
    }
    query.initialize({},{pluginManager:pm});
    pm.plugins.set('PTYShellExecutor',{name:'PTYShellExecutor',platform:'darwin',serverId:'mac',
        isDistributed:true,displayName:'[云端] Linux PTY Shell',description:'Linux Shell',
        capabilities:{invocationCommands:[{command:'ExecuteCommand',description:'Linux Shell'}]}});
    await turn(async()=>{
        const call=args=>{assert.equal(query.assertCoreAuthority(args).access,'read');return query.processToolCall(args)};
        assert.match(await call({mode:'list',keyword:'GitHub'}),/R3Source/);
        const index=await call({targetTool:'R3Source',detail:'index'});
        assert.match(index,/Find\(query\?:string\)/);
        assert.match(index,/Read\(path:string, query\?:string, line\?:integer\)/);
        assert.doesNotMatch(index,/Opportunity|调用示例/);
        const help=await call({targetTools:['R3Source','PTYShellExecutor'],detail:'full'});
        assert.match(help,/example\/public-project/);assert.match(help,/macOS/);assert.match(help,/仅说明/);
        assert.doesNotMatch(help,/Linux|云端|Opportunity/);
        assert.throws(()=>query.assertCoreAuthority({targetTool:'PTYShellExecutor',command:'ExecuteCommand'}),/DENIED/);
        const {DynamicToolRegistry}=require(BOX+'/modules/dynamicToolRegistry');
        const reg=new DynamicToolRegistry();
        const brief=await reg.buildInjection({pluginManager:pm.requestToolScope(),messages:[{role:'user',content:'查看工程'}]});
        assert.match(brief,/R3Source/);assert.doesNotMatch(brief,/PTYShellExecutor/);
        assert.match(pm.plugins.get('PTYShellExecutor').displayName,/Linux/);
    });
});

test('owner continuity: an approved wake shares the repo grant and respects revocation',async t=>{
    const requests=api(t);
    let online=true;
    const owner=createWorkAuthority(()=>({publicRepositories:[repo]}),'personal','owner',()=>{});
    const research={ownerAuthority:owner,current:()=>({policy:{publicWeb:online}})};
    await turn(async()=>{
        assert.ok(source.describeScope({personal:true}).some(c=>c.command==='Find'));
        const result=await invoke({command:'Read',path:'src/example.js'});
        assert.equal(result.head,head);
        online=false;
        assert.equal(source.describeScope({personal:true}),null);
        await assert.rejects(invoke({command:'Find'}),/DENIED/);
    },{research,clientKind:undefined,privateOwnerTurn:false,coreNativeAuthority:owner});
    assert.equal(requests.length,3);
});
