'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {BOX}=require('./fixtures/coreSingleHarness.cjs');
const bridge=require(BOX+'/Plugin/CodeSearcher/CodeSearcher.js');

test('owner search always resolves relative to the authorized project',()=>{
    const root=path.resolve(os.tmpdir(),'owner');
    for(const value of ['','.',null,undefined,'./'])assert.equal(bridge.ownerPath(root,value),'');
    for(const value of ['src/demo.js','./src/demo.js',path.join(root,'src','demo.js')])
        assert.equal(bridge.ownerPath(root,value),'src/demo.js');
    for(const value of ['../other','src/../../other','src/.hidden','src\\..\\other','.git/config',
        'file:///tmp','C:\\files',path.resolve(root,'../owner-copy'),'/','\0',{},['/']])
        assert.throws(()=>bridge.ownerPath(root,value));
});

function binary(){
    if(process.env.VCP_TEST_CODE_SEARCHER)return process.env.VCP_TEST_CODE_SEARCHER;
    try{return bridge.findExecutable();}catch{}
    try{return require('../../apps/server/Plugin/CodeSearcher/CodeSearcher.js').findExecutable();}catch{}
}
const rust=binary();
test('real Rust search in owner snapshot excludes cwd, parent, aliases, hidden entries and changed input',
    {skip:!rust && 'requires a packaged or locally built CodeSearcher'},t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'search-owner-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const plugin=dir+'/Plugin/CodeSearcher',root=dir+'/project';
    fs.mkdirSync(plugin,{recursive:true});
    fs.mkdirSync(root+'/src',{recursive:true,mode:0o700});
    for(const file of ['CodeSearcher.js','personalScope.cjs'])
        fs.copyFileSync(BOX+'/Plugin/CodeSearcher/'+file,plugin+'/'+file);
    for(const folder of ['modules','core','Plugin/ProjectForge'])
        fs.symlinkSync(BOX+'/'+folder,dir+'/'+folder,'junction');
    const target=plugin+'/src/target/release';
    fs.mkdirSync(target,{recursive:true});
    fs.copyFileSync(rust,target+'/CodeSearcher'+(process.platform==='win32'?'.exe':''));
    const outside=dir+'/other.js';
    fs.writeFileSync(outside,'MARK_OUTSIDE');
    fs.writeFileSync(dir+'/package.json','{}');
    fs.writeFileSync(root+'/src/demo.js','const value="MARK_INSIDE";');
    fs.writeFileSync(root+'/config.env','MARK_CONFIG');
    const runtime=require(BOX+'/modules/requestExecutionContext');
    const manifest=JSON.parse(fs.readFileSync(BOX+'/Plugin/CodeSearcher/plugin-manifest.json.block'));
    const service=require(plugin+'/personalScope.cjs');
    const work={workId:'test',ownerProject:()=>root,privateOwnerTurn:true};
    function run(env,search_path){
        const result=spawnSync(process.execPath,[plugin+'/CodeSearcher.js'],{
            input:JSON.stringify({query:'MARK_',search_path,include:'*'}),env,cwd:dir,encoding:'utf8',timeout:10000});
        assert.equal(result.status,0,result.stderr);
        assert.doesNotMatch(result.stdout,/MARK_OUTSIDE|MARK_CONFIG|vcp-project-test-/);
        assert.ok(result.stdout,result.stderr);
        return JSON.parse(result.stdout);
    }
    assert.equal(service.matches({...manifest,basePath:plugin,pluginSource:'core'}),true);
    assert.equal(service.matches({...manifest,basePath:plugin,pluginSource:'external'}),false);
    assert.throws(()=>service.environment(),/DENIED/);
    const declared=manifest.capabilities.invocationCommands;
    assert.equal(service.describeScope({project:root},declared),null);
    const ownerAuthority={agentId:'owner'};
    const research={ownerAuthority,projectSpace:()=>root};
    runtime.runCoreTurn({workId:'wake',research,coreNativeAuthority:ownerAuthority},()=>{
        assert.equal(service.assertCoreAuthority({query:'MARK_'}).space,root);
        assert.match(run(service.environment(),'.').result.content[0].text,/MARK_INSIDE/);
    });
    runtime.runCoreTurn({workId:'wake',research,coreNativeAuthority:{agentId:'peer'}},()=>{
        assert.throws(()=>service.assertCoreAuthority({query:'MARK_'}),/DENIED/);
    });
    runtime.runCoreTurn(work,()=>{
        runtime.bindCurrentOwnerInput('test','search my project');
        const help=service.describeScope({project:root},declared);
        assert.match(help[0].description,/本人独立工程/);
        assert.doesNotMatch(JSON.stringify(help),/外部目录|整个VCP项目/);
        assert.equal(service.assertCoreAuthority({query:'MARK_'}).space,root);
        for(const search_path of [outside,'../other.js','.hidden','src/../other.js'])
            assert.throws(()=>service.assertCoreAuthority({search_path}),/DENIED/);
        const env=service.environment();
        for(const input of [undefined,'.','src','./src/demo.js',root+'/src/demo.js'])
            assert.match(run(env,input).result.content[0].text,/MARK_INSIDE/);
        assert.equal(run(env,outside).status,'error');
        for(const link of ['sym','hard','hidden']){
            const file=root+'/'+(link==='hidden'?'.hidden':'alias.js');
            if(link==='sym')fs.symlinkSync(outside,file);
            if(link==='hard')fs.linkSync(outside,file);
            if(link==='hidden')fs.writeFileSync(file,'MARK_OUTSIDE');
            assert.equal(run(env,'.').status,'error');
            assert.throws(()=>service.environment());
            fs.unlinkSync(file);
        }
        fs.writeFileSync(root+'/src/demo.js','MARK_CHANGED');
        assert.equal(run(env,'.').status,'error');
        assert.match(run(service.environment(),'.').result.content[0].text,/MARK_CHANGED/);
    });
});
