'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const box = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const { compileInfPlugin } = require(box + '/modules/manifestContractCompiler');
const query = require(box + '/Plugin/ToolQuery');
const manifest = folder => JSON.parse(fs.readFileSync(path.join(box, 'Plugin', folder, 'plugin-manifest.json.block')));
const compile = folder => compileInfPlugin(manifest(folder)).commands;
const routes = folder => compile(folder).map(({route}) => [route.routeKey, route.routeValue]);

test('a scheduled query does not inherit cancellation from an example', t => {
    const m = manifest('TimedTaskQuery');
    const plugins = new Map([[m.name,m]]);
    query.initialize({}, {pluginManager:{plugins, requestToolScope:()=>({plugins})}});
    const help = args => query.processToolCall({targetTool:m.name, ...args});
    const [read,cancel] = compileInfPlugin(m).commands;
    assert.equal(read.route.injectCommand,false);
    assert.deepEqual(read.parameters.map(p=>p.name),['task_id']);
    assert.doesNotMatch(read.signatureLine,/cancel/i);
    assert.doesNotMatch(help({targetCommand:'QueryTimedTaskResult'}),/action|cancel/i);
    assert.match(help({mode:'inf'}),/action='cancel'\] CancelTimedTask/);
    assert.match(help({detail:'full'}),/action=cancel/);
    assert.doesNotMatch(help({detail:'full'}),/command=cancel/);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'card-query-'));
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    const pending = path.join(tmp,'VCPTimedContacts','sample.json');
    fs.mkdirSync(path.dirname(pending));
    fs.writeFileSync(pending,'{}');
    function invoke(card, args = {task_id:'sample'}) {
        const route = card?.route;
        if (route?.injectCommand) args[route.routeKey] = route.routeValue;
        const r = spawnSync(process.execPath,[box+'/Plugin/TimedTaskQuery/TimedTaskQuery.js'],{
            cwd:tmp,encoding:'utf8',input:JSON.stringify(args),env:{HOME:tmp,PROJECT_BASE_PATH:tmp}
        });
        const body = JSON.parse(r.stdout);
        if (body.status === 'error') {
            assert.equal(r.status,1);
            return 'rejected';
        }
        assert.equal(r.status,0,r.stderr);
        return body.result.queryStatus;
    }
    assert.equal(invoke(read),'pending');
    assert.equal(invoke(null,{taskId:'sample',command:'QueryTimedTaskResult',action:'query'}),'pending');
    for (const fields of [{id:'other',action:'cancel'},{command:'cancel',action:'query'},
        {command:'CancelTimedTask',action:'query'},{action:'query',cancel:true},
        {action:'cancel',cancel:false},{action:['cancel']},{operation:'remove',command:'query'}]) {
        assert.equal(invoke(null,{task_id:'sample',...fields}),'rejected');
        assert.equal(fs.readFileSync(pending,'utf8'),'{}');
    }
    assert.equal(invoke(cancel),'cancelled');
    assert.equal(fs.existsSync(pending),false);
    for (const fields of [{taskId:'sample',operation:'remove'},{id:'sample',cancel:true},
        {task_id:'sample',command:'QueryTimedTaskResult',action:'cancel'}]) {
        fs.writeFileSync(pending,'{}',{flag:'wx'});
        assert.equal(invoke(null,fields),'cancelled');
        assert.equal(fs.existsSync(pending),false);
    }
    // A result supersedes a stale pending record. Cancellation may not delete either.
    const completed = path.join(tmp,'VCPTimedResults','sample.json');
    fs.mkdirSync(path.dirname(completed));
    fs.writeFileSync(completed,'{}');
    fs.writeFileSync(pending,'{}',{flag:'wx'});
    assert.equal(invoke(cancel),'completed');
    assert.equal(fs.readFileSync(completed,'utf8'),'{}');
    assert.equal(fs.readFileSync(pending,'utf8'),'{}');
});

test('deployed plugin dialects retain actual routes, parameters and desktop consent',()=>{
    assert.deepEqual(routes('BilibiliFetch'),['fetch_video','search','get_up_videos'].map(v=>['action',v]));
    assert(!compile('BilibiliFetch')[0].parameters.some(p=>p.name==='sub_range'));
    const [viewer] = compile('PluginSourceViewer');
    assert.equal(viewer.route.injectCommand,false);
    assert.deepEqual(viewer.parameters.map(p=>p.name),['targettool']);
    assert.equal(manifest('PluginSourceViewer').communication.protocol,'direct');
    const [search] = compile('VSearch');
    assert(search.parameters.some(p=>p.name==='SearchTopic' && p.required));
    assert(!search.parameters.some(p=>p.name==='query'));
    assert.match(manifest('ChromeBridge').capabilities.invocationCommands.find(c=>c.command==='get_page_info').description,/browserTarget=desktop/);
});

test('online forum cards and JEV restrict claims to local dispatch cases',()=>{
    const forum = manifest('VCPForumOnline');
    const script = fs.readFileSync(box+'/Plugin/VCPForumOnline/VCPForumOnline.js','utf8');
    const actions = [...script.slice(script.indexOf('async function processRequest(')).matchAll(/case ['"]([A-Za-z]+)['"]:/g)].map(m=>m[1]);
    assert.deepEqual(routes('VCPForumOnline').map(([,value])=>value).sort(),actions.sort());
    assert(forum.jev.commands.every(c=>actions.includes(c.commandIdentifier)));
    assert(!compile('VCPForum').find(c=>c.route.routeValue==='ReadPost').parameters.some(p=>p.name==='floors'));
});

test('managed action upgrades preserve old settings and do not migrate a different resource',()=>{
    const state=require(box+'/modules/nativePluginState');
    const next=manifest('DigitalOracle'),before=structuredClone(next);
    before.capabilities.invocationCommands=[{command:'ListProviders'}];
    const saved={name:before.name,contract:state.contract(before),enabled:false,description:'custom',configText:'DebugMode=false'};
    const record={source:'core',folderName:before.name,name:before.name,enabled:true};
    const upgraded=state.migrateCommandCards(before.name,before,next,saved);
    assert.equal(state.migrateCommandCards(before.name,before,next,upgraded),upgraded);
    for(const manifest of [before,next]){
        const s=state.apply({...record,manifest},upgraded);
        assert.ok(!s.staleState && !s.enabled);
        assert.equal(s.manifest.description,saved.description);
        assert.equal(s.managedState.configText,saved.configText);
    }
    for(const delta of [{requiresAdmin:true},{permissions:['network']},{entryPoint:{command:'node other.js'}}]){
        assert.throws(()=>state.migrateCommandCards(before.name,before,{...next,...delta},saved));
    }
    assert.equal(state.apply({...record,source:'external',manifest:next},upgraded).staleState,true);
});

test('managed YouSearch loads and bridge status never returns private configuration',async()=>{
    assert.equal(typeof require(box+'/Plugin/YouSearch/YouSearch.js').main,'function');
    for(const name of ['SnowBridge','VCPToolBridge']){
        const bridge=require(box+'/Plugin/'+name+'/index.js');
        const fixture=Object.create(bridge);
        fixture.config={Bridge_Enabled:true,Bridge_Access_Token:'SYNTHETIC_PRIVATE'};
        const output=await fixture.processToolCall({command:'GetStatus'});
        assert.equal(output.bridgeEnabled,true);
        assert.doesNotMatch(JSON.stringify(output),/SYNTHETIC_PRIVATE/);
    }
});
