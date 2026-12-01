'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const test = require('node:test');
const { CHAT, BOX, coreFixture, localProvider, host, wait } = require('./fixtures/coreSingleHarness.cjs');

const config = { name:'Rule fixture', model:'synthetic', systemPrompt:'Isolated rule test' };
const rule = (id, enabled = true) => ({ id, source:'official', name:id, type:'system_suffix',
    scope:'global', enabled, content:'SYNTHETIC_'+id });
const body = (topic, version, rules) => ({key:topic.key,version,tavernRules:rules});
const headers = grant => ({Authorization:'Bearer '+grant.token});
const facts = (f, key) => {
    const row=f.core.store.db.prepare('SELECT * FROM core_topics WHERE id=?').get(key);
    const definition=JSON.parse(row.configuration);
    return { row: {...row}, definition };
};
const projectionRoute='/core/api/personal/execution-rules';

test('explicit configuration-granted rule projection is atomic, versioned and survives normal owner writes and restart',async t=>{
    const f=await coreFixture(t,{config:{},executeTurn(){throw Error('Unexpected model call');}},{jevService:null});
    const a=await f.define({ownerId:'RuleOwner',topicId:'alpha',config});
    const b=await f.define({ownerId:'RuleOwner',topicId:'beta',config});
    const writerGrant=await f.pair('desktop',['read','execute','config']);
    const readerGrant=await f.pair('desktop',['read','execute']);
    const writer=await f.desktop('rule-author',writerGrant);
    const reader=await f.desktop('rule-reader',readerGrant);
    const beforeA=facts(f,a.key),beforeB=facts(f,b.key);
    const updates=[body(a,beforeA.row.version,[rule('alpha')]),body(b,beforeB.row.version,[rule('beta',false)])];
    let response=await f.request(projectionRoute,{headers:headers(readerGrant),body:{updates}});
    assert.equal(response.status,403);
    await assert.rejects(reader.runtime.publishEffectiveRules([{descriptor:a.descriptor,tavernRules:[rule('deny')]}]),{code:'CORE_WORKSPACE_FORBIDDEN'});
    response=await f.request(projectionRoute,{headers:headers(writerGrant),body:{updates:[updates[0],{...updates[1],version:99}]}});
    assert.equal(response.status,409);
    assert.deepEqual(facts(f,a.key),beforeA);
    assert.deepEqual(facts(f,b.key),beforeB);
    response=await f.request(projectionRoute,{headers:headers(writerGrant),body:{updates:[{...updates[0],tavernRules:[rule('duplicate'),rule('duplicate')]}]}});
    assert.equal(response.status,400);
    assert.deepEqual(facts(f,a.key),beforeA);
    const receipt=await writer.runtime.publishEffectiveRules([{descriptor:a.descriptor,tavernRules:[rule('alpha')]},{descriptor:b.descriptor,tavernRules:[rule('beta',false)]}]);
    assert.deepEqual(receipt.topics,[{key:a.key,version:beforeA.row.version+1},{key:b.key,version:beforeB.row.version+1}]);
    const afterA=facts(f,a.key),afterB=facts(f,b.key);
    for (const [before,after,expected] of [[beforeA,afterA,[rule('alpha')]],[beforeB,afterB,[rule('beta',false)]]]) {
        assert.deepEqual(after.definition,{...before.definition,config:{...before.definition.config,tavernRules:expected}});
        for (const k of Object.keys(before.row).filter(k=>!['configuration','hash','version'].includes(k))) assert.deepEqual(after.row[k],before.row[k],k);
    }
    // The ordinary local rule store is empty in this fixture. A title change
    // must not overwrite the server's accepted rules with those local defaults.
    const filename=path.join(writer.data,'Agents','RuleOwner','config.json');
    const owner=JSON.parse(await fs.readFile(filename,'utf8'));
    owner.topics.find(topic=>topic.id==='alpha').name='Renamed alpha';
    await fs.writeFile(filename,JSON.stringify(owner));
    await writer.runtime.coreSingle.defineTopic(a.descriptor);
    assert.deepEqual(facts(f,a.key).definition.config.tavernRules,[rule('alpha')]);
    const stable=facts(f,a.key);
    await reader.runtime.coreSingle.history(a.descriptor);
    assert.deepEqual(facts(f,a.key),stable);
    const readDirectory=await f.request('/core/api/personal/desktop-directory',{headers:headers(readerGrant)});
    assert.equal(readDirectory.status,200);
    assert((await readDirectory.json()).topics.every(topic=>!Object.hasOwn(topic.config,'tavernRules')));
    await writer.close();
    await f.restart();
    const reopened=await f.desktop('rule-author',writerGrant);
    assert.deepEqual(facts(f,a.key),stable);
    const noop=await reopened.runtime.publishEffectiveRules([{descriptor:a.descriptor,tavernRules:[rule('alpha')]}]);
    assert.equal(noop.topics[0].version,stable.row.version);
    assert.deepEqual(facts(f,a.key),stable);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM messages').get().n,0);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM works').get().n,0);
});

test('published rule reaches real Core request for mobile and remains frozen in accepted Work',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    const a=await f.define({ownerId:'RequestRuleOwner',topicId:'request',config});
    const writer=await f.desktop('request-author');
    await writer.runtime.publishEffectiveRules([{descriptor:a.descriptor,tavernRules:[rule('active'),rule('disabled',false)]}]);
    const phone=await f.mobile();
    const result=await phone.call(a.route+'/send',{requestId:'ncc-rule-work-001',text:'A synthetic request'},202);
    await wait(()=>f.core.store.work(result.id)?.status==='completed','rule fixture completion');
    assert.equal(provider.calls.length,1);
    const request=JSON.stringify(provider.calls[0].messages);
    assert.match(request,/SYNTHETIC_active/);
    assert.doesNotMatch(request,/SYNTHETIC_disabled/);
    const frozen=f.core.store.db.prepare('SELECT frozen_config_json FROM works WHERE id=?').get(result.id).frozen_config_json;
    await writer.runtime.publishEffectiveRules([{descriptor:a.descriptor,tavernRules:[rule('later')]}]);
    assert.equal(f.core.store.db.prepare('SELECT frozen_config_json FROM works WHERE id=?').get(result.id).frozen_config_json,frozen);
    assert.deepEqual(facts(f,a.key).definition.config.tavernRules,[rule('later')]);
});

test('the complete pinned official catalog can be restored as definitions without activating desktop resources',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    const topic=await f.define({ownerId:'PublicDefaultsOwner',topicId:'defaults',config});
    const writer=await f.desktop('official-defaults-author');
    const upstream=JSON.parse(await fs.readFile(path.join(CHAT,'modules/defaults/VCPChatTarven.official.json'),'utf8'));
    const engine=require(CHAT+'/modules/tavernRulesEngine');
    const {projectRules}=require(CHAT+'/modules/services/nativeSync/executionConfigs');
    const inactive={version:3,rules:upstream.rules.map(r=>({...r,enabled:false}))};
    const rules=projectRules(engine.combineRuleStores(inactive,{version:3,rules:[]}).rules);
    assert.equal(rules.length,14);
    assert(rules.every(r=>r.enabled===false && r.source==='official'));
    const initial=facts(f,topic.key);
    await writer.runtime.publishEffectiveRules([{descriptor:topic.descriptor,tavernRules:rules}]);
    assert.deepEqual(facts(f,topic.key).definition,{...initial.definition,config:{...initial.definition.config,tavernRules:rules}});
    const phone=await f.mobile();
    const result=await phone.call(topic.route+'/send',{requestId:'native-defaults-001',text:'A synthetic request'},202);
    await wait(()=>f.core.store.work(result.id)?.status==='completed','inactive official catalog does not require a desktop resource node');
    assert.equal(provider.calls.length,1);
    const content=JSON.stringify(provider.calls[0].messages.filter(m=>m.role==='system'));
    assert.doesNotMatch(content,/VCPChatWorkSpace|USER_AUTH_CODE|VCPProcessList/);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
});
