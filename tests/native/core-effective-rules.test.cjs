'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { CHAT, coreFixture, localProvider, host, wait } = require('./fixtures/coreSingleHarness.cjs');

const config = { name:'Rule fixture', model:'synthetic', systemPrompt:'Isolated rule test' };
const rule = (id, enabled = false) => ({ id, source:'official', name:id, type:'system_suffix',
    scope:'global', enabled, content:'SYNTHETIC_'+id });
const headers = grant => ({Authorization:'Bearer '+grant.token});
const facts = f => f.core.store.db.prepare('SELECT * FROM core_topics ORDER BY id').all();
const oldRoute='/core/api/personal/execution-rules';

test('the global workspace rule allows an unavailable active workspace without suppressing explicit resource failures', async () => {
    const { DesktopContext } = require('../../apps/server/core/desktopContext');
    const { failure } = require('../../apps/server/core/store');
    const context = new DesktopContext({ resourceBinding: () => [{ itemId: 'agent', topicId: 'topic' }] });
    const topic = { originSource: 'desktop:fixture' };
    const prompt = content => [{ role: 'system', content }];
    const active = '{{VCPChatWorkSpace}}';
    const named = '{{VCPChatWorkSpace:fixture}}';
    context.read = async (_source, request) => {
        if (request.workspaces.includes(named)) return { workspaces: ['[VCPChat 工作区: fixture]'] };
        throw failure('CORE_RESOURCE_NODE_OFFLINE', 503);
    };
    const messages = prompt(active + '\n' + named);
    await context.prompt(topic, messages);
    assert.match(messages[0].content, /当前没有可用的桌面工作区目录/);
    assert.match(messages[0].content, /VCPChat 工作区: fixture/);
    context.read = async () => { throw failure('CORE_RESOURCE_UNAVAILABLE', 409); };
    await assert.rejects(context.prompt(topic, prompt(named)), { code: 'CORE_RESOURCE_UNAVAILABLE' });
    await assert.rejects(context.prompt(topic, prompt('{{VCPChatCanvas}}')), { code: 'CORE_RESOURCE_UNAVAILABLE' });
    await context.prompt(topic, prompt(active));
    context.read = async () => { throw failure('CORE_WORKSPACE_FORBIDDEN', 403); };
    await assert.rejects(context.prompt(topic, prompt(active)), { code: 'CORE_WORKSPACE_FORBIDDEN' });
});

test('retired per-topic rule writer rejects before and after initialization; legacy snapshots are not editable',async t=>{
    const f=await coreFixture(t,{config:{},executeTurn(){throw Error('Unexpected model call');}},{jevService:null});
    const a=await f.define({ownerId:'RuleOwner',topicId:'alpha',config});
    const writerGrant=await f.pair('desktop',['read','execute','config']);
    const readerGrant=await f.pair('desktop',['read','execute']);
    const writer=await f.desktop('rule-author',writerGrant);
    const before=facts(f);
    const updates=[{key:a.key,version:before[0].version,tavernRules:[rule('rogue',true)]}];
    for(const phase of ['uninitialized','initialized']){
        const denied=await f.request(oldRoute,{headers:headers(readerGrant),body:{updates}});
        assert.equal(denied.status,403);
        const obsolete=await f.request(oldRoute,{headers:headers(writerGrant),body:{updates}});
        assert.equal(obsolete.status,409);
        assert.equal((await obsolete.json()).error.code,'CORE_RULE_AUTHORING_REQUIRED');
        assert.deepEqual(facts(f),before);
        if(phase==='uninitialized'){
            const init=await writer.runtime.editRuleAuthoring({action:'initialize',base:{revision:0},store:{version:3,rules:[rule('safe')]}});
            assert.deepEqual(init.base,{revision:1});
        }
    }
    assert.equal(writer.runtime.publishEffectiveRules,undefined);
    for (const grant of [readerGrant, writerGrant]) {
        const directory=await f.request('/core/api/personal/desktop-directory',{headers:headers(grant)});
        assert.equal(directory.status,200);
        assert((await directory.json()).topics.every(topic=>!Object.hasOwn(topic.config,'tavernRules')));
    }
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM works').get().n,0);
});

test('rule edit during asynchronous native admission invalidates only the unfrozen Work; next request uses new rules',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    const a=await f.define({ownerId:'RaceOwner',topicId:'request',config});
    const writer=await f.desktop('race-author');
    const init=await writer.runtime.editRuleAuthoring({action:'initialize',base:{revision:0},store:{version:3,rules:[rule('new')]}});
    const phone=await f.mobile(), validator=f.core.local.configValidator;
    const original=validator.refreshNativePersonas.bind(validator);
    const entered=Promise.withResolvers(),resume=Promise.withResolvers();
    validator.refreshNativePersonas=async source=>{
        entered.resolve();
        await resume.promise;
        return original(source);
    };
    const pending=phone.call(a.route+'/send',{requestId:'lazy-rule-race-001',text:'Synthetic race'},409);
    try{
        await entered.promise;
        await writer.runtime.editRuleAuthoring({action:'set',base:init.base,ruleId:'new',enabled:true});
    }finally{
        validator.refreshNativePersonas=original;
        resume.resolve();
    }
    const result=await pending;
    assert.equal(result.error.code,'CORE_DEFINITION_CHANGED');
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM works').get().n,0);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM messages').get().n,0);
    assert.equal(provider.calls.length,0);
    const accepted=await phone.call(a.route+'/send',{requestId:'lazy-rule-race-001',text:'Synthetic race'},202);
    await wait(()=>f.core.store.work(accepted.id)?.status==='completed','new admission with current rules');
    assert.equal(provider.calls.length,1);
    assert.match(JSON.stringify(provider.calls[0].messages),/SYNTHETIC_new/);
});

test('the complete pinned official catalog initializes once without activating desktop resources',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    const topic=await f.define({ownerId:'PublicDefaultsOwner',topicId:'defaults',config});
    const writer=await f.desktop('official-defaults-author');
    const upstream=JSON.parse(await fs.readFile(path.join(CHAT,'modules/defaults/VCPChatTarven.official.json'),'utf8'));
    const engine=require(CHAT+'/modules/tavernRulesEngine');
    const inactive={version:3,rules:upstream.rules.map(r=>({...r,enabled:false}))};
    const store=engine.combineRuleStores(inactive,{version:3,rules:[]});
    assert.equal(store.rules.length,14);
    assert(store.rules.every(r=>r.enabled===false && r.source==='official'));
    const initial=facts(f);
    const accepted=await writer.runtime.editRuleAuthoring({action:'initialize',base:{revision:0},store});
    assert.equal(accepted.store.rules.length,14);
    assert.deepEqual(facts(f),initial);
    const phone=await f.mobile();
    const result=await phone.call(topic.route+'/send',{requestId:'native-defaults-001',text:'A synthetic request'},202);
    await wait(()=>f.core.store.work(result.id)?.status==='completed','inactive official catalog does not require a desktop resource node');
    assert.equal(provider.calls.length,1);
    const content=JSON.stringify(provider.calls[0].messages.filter(m=>m.role==='system'));
    assert.doesNotMatch(content,/VCPChatWorkSpace|USER_AUTH_CODE|VCPProcessList/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
});

test('official server auth follows the admitted single-chat switch across on and off', async t => {
    const {BOX}=require('./fixtures/coreSingleHarness.cjs');
    assert.ok(process.env.VCP_TEST_SERVER && path.dirname(BOX) === process.env.FIX03_FIXTURE_ROOT);
    const root=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'rule-auth-'));
    const previous=[process.env.VCP_NATIVE_PLUGIN_STATE_DIR,process.env.VCP_PLUGIN_DATA_DIR];
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=root;
    process.env.VCP_PLUGIN_DATA_DIR=root;
    const provider=await localProvider(t);
    const {chat,pluginManager:pm}=host(provider);
    pm.preprocessorOrder.push("$StaticPlaceholderInjection");
    const snapshots=require(BOX+'/modules/finalContextStore');
    let debugExposed=false, chatExposed=false;
    const leaked=data=>JSON.stringify(data).includes('FIXTURE_AUTH_VISIBLE');
    chat.config.writeDebugLog=async (...args)=>{debugExposed ||= leaked(args);};
    chat.config.writeChatLog=(...args)=>{chatExposed ||= leaked(args);};
    const marker='{{USER_AUTH_CODE}}';
    t.after(async()=>{
        pm.plugins.delete('UserAuth'); pm.staticPlaceholderValues.delete(marker);
        ['VCP_NATIVE_PLUGIN_STATE_DIR','VCP_PLUGIN_DATA_DIR'].forEach((key,i)=>{
            if(previous[i]===undefined) delete process.env[key]; else process.env[key]=previous[i];
        });
        await fs.rm(root,{recursive:true,force:true});
    });
    pm.plugins.set('UserAuth',{name:'UserAuth',basePath:path.join(BOX,'Plugin/UserAuth')});
    await require(BOX+'/modules/captchaDecoder').getAuthCode();
    pm.staticPlaceholderValues.set(marker,{serverId:'local',value:'FIXTURE_AUTH_VISIBLE'});
    const f=await coreFixture(t,chat,{jevService:null});
    const topic=await f.define({ownerId:'SwitchOwner',topicId:'authcase',config});
    const writer=await f.desktop('auth-author');
    const engine=require(CHAT+'/modules/tavernRulesEngine');
    const catalog=require(CHAT+'/modules/defaults/VCPChatTarven.official.json');
    const store=engine.combineRuleStores({version:3,rules:catalog.rules.map(r=>({...r,enabled:false}))},{version:3,rules:[]});
    let state=await writer.runtime.editRuleAuthoring({action:'initialize',base:{revision:0},store});
    const phone=await f.mobile();
    for(const [i,enabled] of [false,true,false].entries()) {
        if(i)state=await writer.runtime.editRuleAuthoring({action:'set',base:state.base,ruleId:'builtin_server_auth_code',enabled});
        const work=await phone.call(topic.route+'/send',{requestId:'auth-switch-case-00'+i,text:'Synthetic switch check'},202);
        await wait(()=>f.core.store.work(work.id)?.status==='completed','synthetic auth turn');
        assert.equal(JSON.stringify(provider.calls[i].messages).includes('FIXTURE_AUTH_VISIBLE'),enabled);
        const snapshot=snapshots.getLastFinalContext();
        assert.equal(snapshot.metadata.capturedStage==='auth_content_omitted',enabled);
        assert.equal(leaked(snapshot),false);
        assert.equal(debugExposed || chatExposed,false);
        if(!enabled) assert.ok(snapshot.body.messages.length>0);
    }
});
