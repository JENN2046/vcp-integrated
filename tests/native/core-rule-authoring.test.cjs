'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const syncFs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const test = require('node:test');
const { CHAT, BOX, coreFixture, localProvider, host, wait } = require('./fixtures/coreSingleHarness.cjs');

const config = { name:'Rule authoring fixture', model:'synthetic', systemPrompt:'SYNTHETIC_BASE' };
const rule = (id, enabled = false, source = 'user') => ({
    id, source, name:id, type:'system_suffix', scope:'global', enabled, content:'SYNTHETIC_'+id
});
const seed = (...rules) => ({version:3,rules});
const owner = {type:'agent',id:'RuleOwnerA'};
const route = '/core/api/personal/rule-authoring';
const auth = grant => ({Authorization:'Bearer '+grant.token});
const facts = f => f.core.store.db.prepare('SELECT * FROM core_topics ORDER BY id').all();
const topicRules = (f, topic) => f.core.local.configuration({workspace:'personal',key:topic.key}).tavernRules;
const rawRules = (f, topic) => JSON.parse(f.core.store.db.prepare('SELECT configuration FROM core_topics WHERE id=?').get(topic.key).configuration).config.tavernRules;
const enabled = (f,topic,id) => topicRules(f,topic).find(r=>r.id===id)?.enabled;
const clean = value => JSON.parse(JSON.stringify(value));
const empty = () => { throw Error('This fixture must not run a model'); };

function nativeModule(filename, overrides = {}) {
    const real = createRequire(filename);
    const context = {
        module:{exports:{}}, structuredClone, console:{log(){},error(){}},
        require(id) { return Object.hasOwn(overrides,id) ? overrides[id] : real(id); }
    };
    vm.runInNewContext(syncFs.readFileSync(filename,'utf8'),context,{filename});
    return context.module.exports;
}

// Exercise the real native IPC handlers and native context resolver against
// the actual HTTPS Core client. Only Electron IPC registration is a fixture.
function editor(desktop) {
    const ctx = nativeModule(path.join(CHAT,'modules/services/conversationContext.js'));
    const handlers = new Map();
    const native = nativeModule(path.join(CHAT,'modules/ipc/tavernHandlers.js'),{
        electron:{ipcMain:{handle:(name,cb)=>handlers.set(name,cb)}},
        '../services/conversationContext':ctx
    });
    native.initialize({APP_DATA_ROOT_IN_PROJECT:desktop.data,coreManaged:true});
    const ownerFile = value => path.join(desktop.data,value.type==='agent'?'Agents':'AgentGroups',value.id,'config.json');
    ctx.initialize({
        load:async value=>JSON.parse(await fs.readFile(ownerFile(value),'utf8')),
        async update(value,mutate){await fs.writeFile(ownerFile(value),JSON.stringify(mutate(JSON.parse(await fs.readFile(ownerFile(value),'utf8')))));return {success:true};},
        workspace:()=>({workspaces:[],activeWorkspaceId:null,promptSettings:{}}),
        rules:()=>native.readStore()
    });
    const {createCoreRuleAuthoringProvider}=require(CHAT+'/modules/services/nativeSync/coreRuleAuthoringProvider');
    const provider=createCoreRuleAuthoringProvider(desktop.runtime,ctx);
    native.setRuleProvider(desktop.data,provider);
    return {
        native,provider,ctx,
        call:async (name,...args)=>clean(await handlers.get(name)(null,...args)),
        async store(){return (await this.call('tavern:get-rules')).store;},
        resolve(value=owner){return this.call('conversation:resolve-context',value);},
        async localBytes(){return Promise.all(['VCPChatTarven.json','VCPChatTarven.official.json'].map(name=>fs.readFile(path.join(desktop.data,name),'utf8')));}
    };
}
const baseOpts=(view,owner)=>({__coreRuleBase:view.__coreRuleBase,...(owner&&{owner})});
const patch=(view,key,value)=>({kind:'rule',key,value,__coreRuleBase:view.__coreRuleBase});

test('shared native rule document: edits leave topic bytes and versions unchanged; stale editors cannot overwrite',async t=>{
    const f=await coreFixture(t,{config:{},executeTurn:empty},{jevService:null});
    const a=await f.define({ownerId:owner.id,topicId:'alpha',config});
    const a2=await f.define({ownerId:owner.id,topicId:'beta',config});
    const b=await f.define({ownerId:'RuleOwnerB',topicId:'gamma',config});
    const group=await f.define({ownerType:'group',ownerId:'RuleGroup',topicId:'group',config:{
        group:{name:'Group',mode:'sequential',members:[owner.id,'RuleOwnerB']},
        agents:[owner.id,'RuleOwnerB'].map(id=>({id,...config}))
    }});
    const writerGrant=await f.pair('desktop',['read','execute','config']);
    const secondGrant=await f.pair('desktop',['read','execute','config']);
    const readerGrant=await f.pair('desktop',['read','execute']);
    const writer=await f.desktop('author-one',writerGrant);
    const second=await f.desktop('author-two',secondGrant);
    const reader=await f.desktop('reader',readerGrant);
    const x=editor(writer),y=editor(second),z=editor(reader);
    const original=await x.localBytes(),before=facts(f);
    assert.equal((await x.store()).__coreRuleState.reason,'CORE_RULE_AUTHORING_UNINITIALIZED');
    assert.deepEqual(facts(f),before,'opening the editor must not initialize or modify rules');
    const initial=await writer.runtime.readRuleAuthoring();
    assert.deepEqual(initial.base,{revision:0});
    const all=JSON.parse(await fs.readFile(path.join(CHAT,'modules/defaults/VCPChatTarven.official.json'),'utf8'));
    const engine=require(CHAT+'/modules/tavernRulesEngine');
    const disabled=engine.combineRuleStores({version:3,rules:all.rules.map(r=>({...r,enabled:false}))},seed(rule('safe')));
    assert.equal(disabled.rules.length,15);
    const rejected=await f.request(route,{headers:auth(readerGrant),body:{action:'initialize',base:initial.base,store:disabled}});
    assert.equal(rejected.status,403);
    assert.deepEqual(facts(f),before);
    const init=await writer.runtime.editRuleAuthoring({action:'initialize',base:initial.base,store:disabled});
    assert.equal(init.base.revision,1);
    assert.equal(init.store.rules.length,15);
    assert.deepEqual(init.base,{revision:1});
    assert.deepEqual(facts(f),before,'initialization must not project the catalog into topics');
    assert(init.store.rules.every(r=>r.enabled===false));
    assert.equal((await z.store()).__coreRuleState.editable,false);
    assert.equal((await z.store()).rules.length,0);
    assert.deepEqual(await reader.runtime.readRuleAuthoring(),{initialized:true,canConfigure:false});
    assert.equal((await z.call('tavern:save-rules',{version:3,rules:[],__coreRuleBase:init.base})).error,'CORE_WORKSPACE_FORBIDDEN');
    let global=await x.store(),stale=await y.store();
    const draft=clean(global);
    draft.rules.find(r=>r.id==='safe').enabled=true;
    draft.rules.push(rule('extra'));
    const enumerate=f.core.local.allTopicRows;
    f.core.local.allTopicRows=()=>{throw Error('rule editing must not enumerate all topics');};
    let ack;
    try { ack=await x.call('tavern:save-rules',draft); }
    finally { f.core.local.allTopicRows=enumerate; }
    assert.equal(ack.success,true);
    assert.deepEqual(facts(f),before,'global edits must not rewrite topics');
    assert.equal(ack.store.__coreRuleBase.revision,2);
    for(const topic of [a,a2,b,group])assert.equal(enabled(f,topic,'safe'),true);
    const afterGlobal=facts(f);
    const unchanged=await writer.runtime.editRuleAuthoring({action:'set',base:ack.store.__coreRuleBase,ruleId:'safe',enabled:true});
    assert.equal(unchanged.base.revision,ack.store.__coreRuleBase.revision);
    assert.deepEqual(facts(f),afterGlobal);
    stale.rules.find(r=>r.id==='safe').content='STALE_DRAFT';
    assert.equal((await y.call('tavern:save-rules',stale)).error,'CORE_RULE_AUTHORING_CONFLICT');
    assert.deepEqual(facts(f),afterGlobal);
    let view=await x.resolve();
    ack=await x.call('conversation:update-override',owner,patch(view,'user:safe',false));
    assert.equal(ack.success,true);
    assert.equal(ack.rules.find(r=>r.id==='safe').overrideEnabled,false);
    assert.equal(enabled(f,a,'safe'),false);assert.equal(enabled(f,a2,'safe'),false);
    assert.equal(enabled(f,b,'safe'),true);assert.equal(enabled(f,group,'safe'),true);
    assert.deepEqual(facts(f),before,'owner overrides must not rewrite topics');
    view=ack;
    ack=await x.call('tavern:toggle-rule-enabled','user:safe',baseOpts(view,owner));
    assert.equal(ack.success,true);
    assert.equal(ack.context.rules.find(r=>r.id==='safe').globalEnabled,false);
    assert.equal(ack.context.rules.find(r=>r.id==='safe').overrideEnabled,false);
    ack=await x.call('conversation:update-override',owner,patch(ack.context,'user:safe',null));
    assert.equal(ack.success,true);assert.equal(ack.rules.find(r=>r.id==='safe').overrideEnabled,null);
    global=await x.store();
    ack=await x.call('tavern:set-rule-enabled','safe',true,baseOpts(global));
    assert.equal(ack.success,true);
    assert([a,a2,b,group].every(topic=>enabled(f,topic,'safe')===true));
    view=await x.resolve({type:'group',id:'RuleGroup'});
    ack=await x.call('conversation:update-override',{type:'group',id:'RuleGroup'},patch(view,'user:safe',false));
    assert.equal(ack.success,true);assert.equal(enabled(f,group,'safe'),false);assert.equal(enabled(f,a,'safe'),true);
    const readBefore=await x.store();
    const newTopic=await f.define({ownerId:owner.id,topicId:'delta',config:{...config,tavernRules:[rule('rogue',true)]}});
    assert.equal(enabled(f,newTopic,'safe'),true);
    assert.equal(enabled(f,newTopic,'rogue'),undefined);
    assert.equal(rawRules(f,newTopic),undefined,'new managed definitions must not store derived rules');
    // The same desktop may save a topic while editing the rule document.
    // Delay the actual definition request, not the server's authorization.
    const authorFile=path.join(writer.data,'Agents',owner.id,'config.json');
    const authorOwner=JSON.parse(await fs.readFile(authorFile,'utf8'));
    authorOwner.topics.find(row=>row.id==='alpha').name='Concurrent title edit';
    await fs.writeFile(authorFile,JSON.stringify(authorOwner));
    const originalSend=writer.runtime.send;
    const entered=Promise.withResolvers(),resume=Promise.withResolvers();
    writer.runtime.send=async (route,options)=>{
        if(route.endsWith('/definition')){
            entered.resolve();
            await resume.promise;
        }
        return originalSend(route,options);
    };
    const topicEdit=writer.runtime.coreSingle.defineTopic(a.descriptor);
    const beforeConcurrent=facts(f);
    try {
        await entered.promise;
        assert.equal((await x.call('tavern:toggle-rule-enabled','user:safe',baseOpts(readBefore))).success,true);
        assert.deepEqual(facts(f),beforeConcurrent,'rule edit neither waits for nor rebases a pending topic edit');
    } finally {
        writer.runtime.send=originalSend;
        resume.resolve();
        await topicEdit;
    }
    const afterTitle=facts(f);
    assert.equal(afterTitle.find(row=>row.id===a.key).version,beforeConcurrent.find(row=>row.id===a.key).version+1);
    assert.deepEqual(afterTitle.filter(row=>row.id!==a.key),beforeConcurrent.filter(row=>row.id!==a.key));
    // An older per-topic writer cannot become a parallel authoring authority.
    const row=f.core.store.db.prepare('SELECT version FROM core_topics WHERE id=?').get(a.key);
    const legacy=await f.request('/core/api/personal/execution-rules',{headers:auth(writerGrant),body:{updates:[{key:a.key,version:row.version,tavernRules:[]}]}});
    assert.equal(legacy.status,409);assert.equal((await legacy.json()).error.code,'CORE_RULE_AUTHORING_REQUIRED');
    // A current rule edit cannot bless a stale local owner definition.
    global=await y.store();
    ack=await y.call('tavern:toggle-rule-enabled','user:extra',baseOpts(global));
    assert.equal(ack.success,true);
    const filename=path.join(second.data,'Agents',owner.id,'config.json');
    const native=JSON.parse(await fs.readFile(filename,'utf8'));
    native.topics.find(r=>r.id==='alpha').name='stale local title';
    await fs.writeFile(filename,JSON.stringify(native));
    await assert.rejects(second.runtime.coreSingle.defineTopic(a.descriptor),{code:'CORE_DEFINITION_CHANGED'});
    assert.deepEqual(await x.localBytes(),original,'managed editing must not write the native rule JSON files');
    const durable=await x.store(),rows=facts(f);
    await writer.close();await second.close();await reader.close();await f.restart();
    const reopened=await f.desktop('author-one',writerGrant);
    const after=editor(reopened);
    assert.deepEqual(await after.store(),durable);
    assert.deepEqual(facts(f),rows);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM works').get().n,0);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM messages').get().n,0);
    const beforeDelete=await after.store();
    const removeDraft=clean(beforeDelete);removeDraft.rules=removeDraft.rules.filter(r=>r.id!=='safe');
    ack=await after.call('tavern:save-rules',removeDraft);
    assert.equal(ack.success,true);
    assert.equal((await after.resolve({type:'group',id:'RuleGroup'})).overrides.rules['user:safe'],undefined);
});

test('NCC04: uninitialized nonempty historical rules require explicit migration, not guessed defaults',async t=>{
    const f=await coreFixture(t,{config:{},executeTurn:empty},{jevService:null});
    await assert.rejects(f.define({ownerId:'Historical',topicId:'rogue',config:{...config,tavernRules:[rule('rogue',true)]}}),
        {code:'CORE_RULE_AUTHORING_REQUIRED'});
    const historical=await f.define({ownerId:'Historical',topicId:'one',config});
    // Seed exact legacy storage in this temporary fixture, not via the retired API.
    const row=f.core.store.db.prepare('SELECT configuration FROM core_topics WHERE id=?').get(historical.key);
    const legacy=JSON.parse(row.configuration);
    legacy.config.tavernRules=[rule('historical',true)];
    const {stable}=require(BOX+'/Plugin/NativeSync/sync/protocol');
    const hash=require('node:crypto').createHash('sha256').update(stable(legacy)).digest('hex');
    f.core.store.db.prepare('UPDATE core_topics SET configuration=?,hash=? WHERE id=?').run(JSON.stringify(legacy),hash,historical.key);
    await f.define({ownerId:'Historical',topicId:'one',name:'Title edit',config});
    assert.equal(rawRules(f,historical)[0].id,'historical','pre-initialization owner writes preserve legacy rules');
    const writer=await f.desktop('migration-author');
    const initial=await writer.runtime.readRuleAuthoring();
    const before=facts(f);
    await assert.rejects(writer.runtime.editRuleAuthoring({action:'initialize',base:initial.base,store:seed(rule('replacement'))}),{code:'CORE_RULE_AUTHORING_MIGRATION_REQUIRED'});
    assert.deepEqual(facts(f),before);
    assert.equal((await writer.runtime.readRuleAuthoring()).initialized,false);
});

test('NCC04: unknown publication outcome requires readback; stale replay does not repeat the mutation',async t=>{
    const f=await coreFixture(t,{config:{},executeTurn:empty},{jevService:null});
    const a=await f.define({ownerId:owner.id,topicId:'alpha',config});
    const writer=await f.desktop('lost-ack');
    const initial=await writer.runtime.readRuleAuthoring();
    await writer.runtime.editRuleAuthoring({action:'initialize',base:initial.base,store:seed(rule('safe'))});
    const x=editor(writer),native=await x.localBytes(),base=await x.store();
    const originalSend=writer.runtime.send;
    let actualWrites=0;
    writer.runtime.send=async (route,options)=>{
        const result=await originalSend(route,options);
        if(route.endsWith('/rule-authoring')&&options?.body){
            actualWrites++;
            throw Object.assign(Error('fixture lost reply after commit'),{code:'NETWORK_UNAVAILABLE'});
        }
        return result;
    };
    const failed=await x.call('tavern:toggle-rule-enabled','user:safe',baseOpts(base));
    assert.equal(failed.error,'CORE_RULE_SAVE_UNCONFIRMED');
    assert.equal(actualWrites,1);
    assert.equal(enabled(f,a,'safe'),true);
    writer.runtime.send=originalSend;
    assert.equal((await x.call('tavern:toggle-rule-enabled','user:safe',baseOpts(base))).error,'CORE_RULE_AUTHORING_CONFLICT');
    const current=await x.store();
    assert.equal(current.__coreRuleBase.revision,base.__coreRuleBase.revision+1);
    assert.equal(current.rules[0].enabled,true);
    assert.deepEqual(await x.localBytes(),native);
});

test('NCC04: canonical rules reach the real native provider, mobile-created topics inherit, accepted Work stays frozen',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null,modelCatalog:async()=>({status:200,data:{purpose:'chat',data:[{id:'synthetic'}]}})});
    const a=await f.define({ownerId:owner.id,topicId:'alpha',config});
    const writer=await f.desktop('execution-author');
    await writer.runtime.editRuleAuthoring({action:'initialize',base:(await writer.runtime.readRuleAuthoring()).base,store:seed(rule('before'),rule('after'))});
    const x=editor(writer);
    let ack=await x.call('tavern:set-rule-enabled','before',true,baseOpts(await x.store()));
    assert.equal(ack.success,true);
    const phone=await f.mobile();
    // Accept a real Work while the queue is held, then edit the rule document
    // before its native model execution starts.
    const runner=f.core.runner, wake=runner.wake;
    let result,work;
    runner.wake=()=>{};
    try {
        result=await phone.call(a.route+'/send',{requestId:'ncc04-fixture-001',text:'Synthetic input'},202);
        assert.equal(f.core.store.work(result.id).status,'queued');
        assert.equal(provider.calls.length,0);
        work=f.core.store.work(result.id).frozen_config_json;
        const draft=ack.store;draft.rules.find(r=>r.id==='before').enabled=false;draft.rules.find(r=>r.id==='after').enabled=true;
        ack=await x.call('tavern:save-rules',draft);assert.equal(ack.success,true);
        assert.equal(f.core.store.work(result.id).frozen_config_json,work);
    } finally { runner.wake=wake; runner.wake(); }
    await wait(()=>f.core.store.work(result.id)?.status==='completed','canonical frozen rule provider packet');
    assert.match(JSON.stringify(provider.calls[0].messages),/SYNTHETIC_before/);
    assert.doesNotMatch(JSON.stringify(provider.calls[0].messages),/SYNTHETIC_after/);
    assert.equal(f.core.store.work(result.id).frozen_config_json,work);
    const mobile=await f.pair('mobile',['read','execute','create-agent']);
    const response=await f.request('/mobile/api/core/personal/agent-creation',{headers:{
        cookie:mobile.cookie,'x-nativesync-entry-id':mobile.identity.entryId,'x-nativesync-session-marker':mobile.identity.sessionMarker
    },body:{requestId:'ncc04-phone-create-001',name:'Synthetic phone',model:'synthetic'}});
    assert.equal(response.status,200);
    const created=await response.json();
    assert.equal(enabled(f,created,'after'),true);
    assert.equal(enabled(f,created,'before'),false);
    assert.equal(rawRules(f,created),undefined);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
    // A legacy eager projection may disagree with today's document. It is
    // preserved as historical storage, ignored by reads and ordinary Work.
    const row=f.core.store.db.prepare('SELECT * FROM core_topics WHERE id=?').get(a.key);
    const oldProjection=JSON.parse(row.configuration);
    oldProjection.config.tavernRules=[rule('retired-projection',true)];
    const {stable}=require(BOX+'/Plugin/NativeSync/sync/protocol');
    const hash=require('node:crypto').createHash('sha256').update(stable(oldProjection)).digest('hex');
    f.core.store.db.prepare('UPDATE core_topics SET configuration=?,hash=? WHERE id=?').run(JSON.stringify(oldProjection),hash,a.key);
    const historical=facts(f);
    assert.equal((await writer.runtime.readRuleAuthoring()).base.revision,ack.store.__coreRuleBase.revision);
    assert.equal(enabled(f,a,'retired-projection'),undefined);
    assert.equal(enabled(f,a,'after'),true);
    assert.deepEqual(facts(f),historical,'reading an older projection must not repair or rewrite history');
    const next=await phone.call(a.route+'/send',{requestId:'ncc04-fixture-002',text:'New synthetic input'},202);
    await wait(()=>f.core.store.work(next.id)?.status==='completed','new rule provider packet');
    assert.match(JSON.stringify(provider.calls[1].messages),/SYNTHETIC_after/);
    assert.doesNotMatch(JSON.stringify(provider.calls[1].messages),/SYNTHETIC_retired-projection/);
    assert.deepEqual(facts(f),historical);
    await f.define({ownerId:owner.id,topicId:'alpha',config});
    assert.deepEqual(facts(f),historical,'unchanged definition is a no-op even with an old projection');
    await f.define({ownerId:owner.id,topicId:'alpha',name:'New title',config});
    assert.equal(rawRules(f,a),undefined,'an actual new definition does not carry the obsolete projection');
    assert.equal(enabled(f,a,'after'),true);
});

test('native rule restoration atomically imports enabled rules and owner overrides', async t => {
    const f = await coreFixture(t, {config:{}, executeTurn:empty}, {jevService:null});
    const a = await f.define({ownerId:owner.id,topicId:'native-import',config});
    const b = await f.define({ownerId:'RuleOwnerB',topicId:'native-import',config});
    const group = await f.define({ownerType:'group',ownerId:'RuleGroup',topicId:'native-import',config:{
        group:{name:'Group',mode:'sequential',members:[owner.id,'RuleOwnerB']},
        agents:[owner.id,'RuleOwnerB'].map(id=>({id,...config}))
    }});
    const desktop = await f.pair('desktop', ['read','execute','config']);
    const base = {revision:0};
    const store = seed(rule('first', true, 'official'), rule('second', false));
    const overrides = [
        {...owner, rules:{'official:first':false,'user:second':true}},
        {type:'group',id:'RuleGroup',rules:{'user:second':true}}
    ];
    const read = async response => ({status:response.status,body:await response.json()});
    const send = body => f.request(route,{headers:auth(desktop),body}).then(read);
    const original = facts(f);
    const unknown = await send({action:'initialize',base,store,overrides:[{...owner,id:'missing',rules:{'user:second':true}}]});
    assert.equal(unknown.status,404);
    const bad = await send({action:'initialize',base,store,overrides:[{...owner,rules:{'user:absent':true}}]});
    assert.equal(bad.status,400);
    assert.equal(f.core.local.ruleAuthoring.state(),null);
    const writer = await f.desktop('native-import', desktop);
    const profile = path.join(f.root, 'native-rule-source');
    await fs.mkdir(profile, {recursive:true});
    await fs.writeFile(path.join(profile,'VCPChatTarven.official.json'),JSON.stringify(seed(store.rules[0])));
    await fs.writeFile(path.join(profile,'VCPChatTarven.json'),JSON.stringify(seed(store.rules[1])));
    for(const folder of ['Agents','AgentGroups']) await fs.mkdir(path.join(profile,folder));
    for(const row of overrides) {
        const dir=path.join(profile,row.type==='agent'?'Agents':'AgentGroups',row.id);
        await fs.mkdir(dir);
        await fs.writeFile(path.join(dir,'config.json'),JSON.stringify({conversationOverrides:{rules:row.rules,workspaceId:'kept-on-device'}}));
    }
    const result = await editor(writer).provider.initializeFromNativeProfile(profile);
    assert.equal(result.retainedLocally,0);
    const imported = {status:200,body:result.snapshot};
    assert.deepEqual(imported.body.base,{revision:1});
    assert.deepEqual(imported.body.store.rules.map(r=>[r.id,r.enabled]),[['first',true],['second',false]]);
    assert.deepEqual(imported.body.overrides,overrides);
    assert.deepEqual(facts(f),original);
    assert.equal(enabled(f,a,'first'),false);
    assert.equal(enabled(f,a,'second'),true);
    assert.equal(enabled(f,b,'first'),true);
    assert.equal(enabled(f,b,'second'),false);
    assert.equal(enabled(f,group,'first'),true);
    assert.equal(enabled(f,group,'second'),true);
    const repeat = await send({action:'initialize',base,store,overrides});
    assert.equal(repeat.status,409);
    await f.restart();
    const durable = await f.request(route,{headers:auth(desktop)}).then(read);
    assert.deepEqual(durable,imported);
    assert.deepEqual(facts(f),original);
});

test('deployed rules: fresh official seed, owner override, FC scope, frozen requests and independent text rules',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    const authority=f.core.local.ruleAuthoring;
    const a=await f.define({ownerId:owner.id,topicId:'fc',config});
    const before=facts(f);
    authority.ensureDeployed();
    const init=authority.state();
    assert.equal(init.store.rules.length,14);
    assert(init.store.rules.every(r=>r.source==='official'&&!r.enabled));
    assert.equal(init.hostedNativeFc.enabled,false);
    assert.deepEqual(facts(f),before);
    const writer=await f.desktop('fc-writer'),x=editor(writer);
    const ro=await f.desktop('fc-reader',await f.pair('desktop',['read','execute']));
    assert.equal((await ro.runtime.readRuleAuthoring()).hostedNativeFc,undefined);
    const key='official:builtin_hosted_native_fc';
    const view=await x.store();
    assert.equal(view.rules.length,15);
    assert.equal(view.rules[0].runtimeSwitch,true);
    const ctx=await x.call('conversation:update-override',owner,patch(view,key,true));
    assert.equal(ctx.rules[0].enabled,true);
    assert.equal(ctx.rules[0].overrideEnabled,true);
    assert.equal(authority.fcFor('agent','Other',authority.state()),false);
    const save=async (scope,description,enabled,base)=>x.call('tavern:save-rules',{
        __coreRuleBase:base || (await x.store()).__coreRuleBase,__hostedNativeFc:{scope,description,enabled}});
    assert.equal((await save('agent','bad',true,view.__coreRuleBase)).error,'CORE_RULE_AUTHORING_CONFLICT');
    assert.equal((await save('bad','no',true)).success,false);
    assert.equal((await save('global','a'.repeat(4001),true)).success,false);
    assert.equal((await save('agent','SYNTHETIC_FN_ONLY',false)).success,true);
    const phone=await f.mobile();
    const send=i=>phone.call(a.route+'/send',{requestId:'hosted-fc-fixture-00'+i,text:'hello'},202);
    const runner=f.core.runner,wake=runner.wake;
    let admitted;
    runner.wake=()=>{};
    try {
        admitted=await send(1);
        const frozen=f.core.store.work(admitted.id).frozen_config_json;
        assert.equal(JSON.parse(frozen).executionPolicy.hostedNativeFc,'SYNTHETIC_FN_ONLY');
        assert.equal((await save('group','',true)).success,true);
        assert.equal(f.core.store.work(admitted.id).frozen_config_json,frozen);
        assert.ok(!((await x.resolve()).rules.some(r=>r.runtimeSwitch)));
        assert.equal(typeof authority.fcFor('group','group',authority.state()),'string');
    } finally {runner.wake=wake;runner.wake();}
    await wait(()=>f.core.store.work(admitted.id).status==='completed','fc enabled');
    const first=provider.calls.at(-1);
    assert.equal(first.tools[0].function.description,'SYNTHETIC_FN_ONLY');
    assert.equal(first.tool_choice,'auto');
    assert.doesNotMatch(JSON.stringify(first.messages),/SYNTHETIC_FN_ONLY|builtin_hosted_native_fc/);
    const second=await send(2);
    await wait(()=>f.core.store.work(second.id).status==='completed','fc disabled');
    assert.equal(provider.calls.at(-1).tools,undefined);
    assert.equal((await save('global','',false)).success,true);
    assert.equal((await x.resolve()).rules[0].enabled,true);
    const off=await x.call('conversation:update-override',owner,patch(await x.resolve(),key,null));
    assert.equal(off.rules[0].enabled,false);
    const draft=await x.store();
    draft.rules.splice(-1);
    const saved=await x.call('tavern:save-rules',draft);
    assert.equal(saved.success,true);
    const changed=authority.state();
    authority.ensureDeployed();
    assert.deepEqual(authority.state(),changed);
    assert.equal(changed.store.rules.length,13);
    assert.equal(changed.hostedNativeFc.scope,'global');
});

test('deployment upgrades an existing catalog once and keeps legacy FC on for its owner only',async t=>{
    const f=await coreFixture(t,{config:{},executeTurn:empty},{jevService:null});
    const a=await f.define({ownerId:owner.id,topicId:'a',config:{...config,executionPolicy:{enableVcpToolInjection:true}}});
    const writer=await f.desktop('pre-fc');
    const doc=await writer.runtime.editRuleAuthoring({action:'initialize',base:{revision:0},store:seed(rule('custom'))});
    const authority=f.core.local.ruleAuthoring;
    const before=facts(f);
    authority.ensureDeployed();
    const next=authority.state();
    assert.equal(next.revision,2);
    assert.deepEqual(next.store,doc.store);
    assert.equal(typeof authority.fcFor('agent',owner.id,next),'string');
    assert.equal(authority.fcFor('agent','Other',next),false);
    authority.ensureDeployed();
    assert.deepEqual(authority.state(),next);
    assert.deepEqual(facts(f),before);
    assert.equal(topicRules(f,a).length,1);
});

test('mixed legacy FC stays on its original topic until an explicit owner choice',async t=>{
    const f=await coreFixture(t,{config:{},executeTurn:empty},{jevService:null});
    const define=(topicId,enableVcpToolInjection)=>f.define({ownerId:owner.id,topicId,
        config:{...config,executionPolicy:{enableVcpToolInjection}}});
    const enabled=await define('a',true),disabled=await define('b',false);
    const writer=await f.desktop('mixed-fc');
    await writer.runtime.editRuleAuthoring({action:'initialize',base:{revision:0},store:seed(rule('custom'))});
    const auth=f.core.local.ruleAuthoring;
    const before=facts(f);
    auth.ensureDeployed();
    auth.ensureDeployed();
    assert.deepEqual(facts(f),before);
    const policy=t=>f.core.local.configuration({workspace:'personal',key:t.key}).executionPolicy.hostedNativeFc;
    assert.equal(typeof policy(enabled),'string');
    assert.equal(policy(disabled),false);
    assert.equal(policy(await define('new',true)),false);
    const key=require(BOX+'/modules/hostedNativeFc').HOSTED_NATIVE_FC_KEY;
    for(const value of [true,false,null]){
        await writer.runtime.editRuleAuthoring({action:'override',owner,key,value,base:auth.snapshot(true).base});
        assert.equal(Boolean(policy(enabled)),!!value);
        assert.equal(Boolean(policy(disabled)),!!value);
    }
});
