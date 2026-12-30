'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {coreFixture, localProvider, host, wait, BOX, CHAT} = require('./fixtures/coreSingleHarness.cjs');
const native = require(BOX + '/modules/requestExecutionContext');
const {createWorkAuthority} = require(BOX + '/core/nativeCapabilityGrants');

async function fixture(t) {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat, {jevService:null});
    const parent = await f.define({ownerId:'origin'});
    f.core.store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,parent.key,'execute'));
    const phone = await f.mobile();
    const write = (id,content,extra={}) => f.core.store.insertMessage({key:parent.key,id,content,role:'user',...extra});
    const create = (id, args={}, code=200) => phone.call('/core/'+f.workspace+'/topic-creation',
        {name:'Child',sourceKey:parent.key,requestId:randomUUID(),branchFrom:{messageId:id,revision:1},...args},code);
    return {provider,f,parent,phone,write,create};
}

test('desktop branch uses stable checkpoint tail, authorized handoff and independent child Work after restart', async t=>{
    const {provider,f,parent,phone,write,create}=await fixture(t);
    const grant=await f.pair('desktop',['read','execute','config']);
    const a=await f.desktop('A',grant);
    const b=await f.desktop('B');
    write('early','BEFORE_CHECKPOINT');
    write('cp','FIXED_SUMMARY',{checkpoint:{kind:'vchat-context-checkpoint',version:1,checkpoint:'FIXED_SUMMARY',diaries:[]}});
    write('after','STABLE_TAIL',{role:'assistant'});
    write('anchor','FORK_POINT');
    write('later','NEVER_AFTER');
    const requestId=randomUUID();
    const input={descriptor:parent.descriptor,kind:'branch',name:'Child',
        targetMessage:{id:'anchor',revision:1},message:{id:requestId}};
    const first=await a.runtime.prepareSharedSend(input);
    assert.equal(first.handled,true);
    assert.equal(first.branch.count,3);
    assert.equal(first.branch.startMessageId,'cp');
    assert.equal(first.branch.sourceKey,parent.key);
    assert.equal(first.branch.checkpointId,'cp');
    assert.equal(first.branch.messageId,'anchor');
    assert.equal(first.branch.revision,1);
    assert.deepEqual(await a.runtime.prepareSharedSend(input),first);
    await assert.rejects(a.runtime.prepareSharedSend({...input,name:'Changed'}),/REQUEST_ID_REUSED/);
    assert.equal(first.resumeFrom,'desktop:'+grant.deviceId);
    const resume={requestId,resumeFrom:first.resumeFrom};
    const c=await f.mobile(['read']);
    await c.call('/core/'+f.workspace+'/topic-creation',{...resume,name:'Child',sourceKey:parent.key,
        branchFrom:{messageId:'anchor',revision:1}},403);
    const original=await create('anchor',resume);
    assert.equal((await create('anchor',{...resume,name:'Conflicting request'},409)).error.code,'REQUEST_ID_REUSED');
    assert.equal((await b.runtime.prepareSharedSend({...input,...resume})).key,first.key);
    assert.equal(original.key,first.key);
    assert.equal((await create('anchor',{...resume,requestId:randomUUID()},404)).error.code,'CORE_BRANCH_RECEIPT_UNAVAILABLE');
    const other=await create('anchor');
    assert.notEqual(first.key,other.key);
    const route='/core/'+f.workspace+'/'+first.key;
    const source=async c=>JSON.parse(await fs.readFile(path.join(c.data,'Agents','origin','config.json'),'utf8'));
    const sync=c=>c.runtime.onTopicRevision(f.core.local.desktopTopicRevision(f.core.historyDeleted));
    await sync(b);
    const locate=async c=>(await source(c)).topics.find(row=>row.id===first.topicId);
    assert.deepEqual((await locate(b)).branch,first.branch);
    const descriptor={...parent.descriptor,topicId:first.topicId};
    assert.deepEqual((await b.runtime.coreSingle.history(descriptor)).history.map(m=>m.content),
        ['FIXED_SUMMARY','STABLE_TAIL','FORK_POINT']);
    assert.equal(f.core.store.cdsHistory(first.key).length,0);
    const projected=await source(b);
    Object.assign(projected.topics.find(r=>r.id===first.topicId),{categoryId:'category',categoryRevision:'rev',marker:{deleteProtected:true}});
    await fs.writeFile(path.join(b.data,'Agents','origin','config.json'),JSON.stringify(projected));
    const row=f.core.local.row(f.workspace,first.key);
    const routeB=b.runtime.coreSingle.route(b.runtime.coreSingle.mapping(descriptor),'definition');
    await a.runtime.coreSingle.renameTopic(descriptor,'Renamed');
    await assert.rejects(b.runtime.send(routeB,{method:'PUT',body:{name:'Outdated',version:row.version}}),
        {code:'CORE_DEFINITION_CHANGED'});
    assert.throws(()=>f.core.local.rename(first.key,'Stale',row.version),{code:'CORE_DEFINITION_CHANGED'});
    await sync(b);
    assert.equal((await locate(b)).name,'Renamed');
    await b.runtime.coreSingle.renameTopic(descriptor,'Second name');
    await sync(a);
    assert.equal((await locate(a)).name,'Second name');
    assert.deepEqual((await locate(b)).branch,first.branch);
    assert.equal(f.core.local.row(f.workspace,first.key).native_topic,first.topicId);
    assert.deepEqual(f.core.local.definition(f.core.local.row(f.workspace,first.key)).config,f.core.local.definition(row).config);
    await a.close();
    await b.close();
    await phone.call(parent.route+'/messages/anchor',{requestId:randomUUID(),revision:1,text:'PARENT_EDIT'});
    write('cp-after','AFTER_COMPACT',{checkpoint:{kind:'vchat-context-checkpoint',version:1,checkpoint:'AFTER_COMPACT',diaries:[]}});
    f.core.local.remove('agent','origin',parent.key,f.core.local.actor,randomUUID(),()=>{});
    await f.restart();
    const resumed=await f.desktop('B');
    assert.equal((await locate(resumed)).categoryId,'category');
    assert.equal((await locate(resumed)).marker.deleteProtected,true);
    assert.deepEqual((await locate(resumed)).branch,first.branch);
    assert.equal((await create('anchor',resume)).key,first.key);
    const answer=await phone.call(route+'/send',{requestId:randomUUID(),text:'NEW_CHILD_TURN'},202);
    await wait(()=>f.core.store.work(answer.id)?.status==='completed','child work completed');
    const wire=JSON.stringify(provider.calls.at(-1).messages);
    assert.match(wire,/FIXED_SUMMARY.*STABLE_TAIL.*FORK_POINT.*NEW_CHILD_TURN/);
    assert.doesNotMatch(wire,/BEFORE_CHECKPOINT|NEVER_AFTER|PARENT_EDIT|AFTER_COMPACT/);
    assert.equal(provider.calls.length,1);
    assert.equal(f.core.store.cdsHistory(first.key).length,2);
    const actor=f.core.local.actor;
    const topic={...f.core.topic(actor,f.workspace,first.key,'read'),actor};
    const recalled=await native.runCoreTurn({workId:'memory',signal:new AbortController().signal,fence(){},
        coreNativeAuthority:createWorkAuthority(()=>({}),f.workspace,'origin',()=>{},{kind:'owner'})},
        ()=>f.core.memoryTool(topic,'TopicMemo',{topic_id:first.topicId}));
    assert.match(recalled,/NEW_CHILD_TURN/);
    assert.doesNotMatch(recalled,/NEVER_AFTER|PARENT_EDIT/);
    assert.equal((await phone.call(route+'/messages')).messages.length,5);
    assert.equal(f.core.store.compactionHistory(parent.key).some(m=>m.content==='NEW_CHILD_TURN'),false);
    f.core.store.db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(grant.deviceId);
    await create('anchor',resume,401);
});

test('finite selection never imports a desktop reference, user after the anchor, or an oversized anchor',async t=>{
    const {f,write,create,parent,phone}=await fixture(t);
    for(let i=0;i<20;i++)write('floor'+i,'line'+i);
    const before=f.core.store.head(parent.key);
    const fork=await create('floor17');
    assert.equal(fork.copiedMessages,12);
    assert.equal(fork.branch.startMessageId,'floor6');
    assert.equal(fork.branch.bounded,true);
    assert.equal(f.core.store.head(parent.key),before);
    const messages=(await phone.call('/core/'+f.workspace+'/'+fork.key+'/messages')).messages;
    assert.deepEqual(messages.map(m=>m.content),Array.from({length:12},(_,i)=>'line'+(i+6)));
    assert.deepEqual(messages[0].inheritedFrom,{key:parent.key,messageId:'floor6',revision:1});
    f.core.local.remove('agent','origin',fork.key,f.core.local.actor,randomUUID(),()=>{});
    assert.equal(f.core.store.compactionHistory(parent.key).length,20);
    const count=()=>f.core.store.db.prepare('SELECT count(*) n FROM core_topics').get().n;
    const n=count();
    write('large','x'.repeat(50000));
    assert.equal((await create('large',{},409)).error.code,'CORE_BRANCH_SOURCE_TOO_LARGE');
    write('bound','LIVE',{desktopReferences:[{sourceId:'test'}]});
    assert.equal((await create('bound',{},409)).error.code,'CORE_BRANCH_SOURCE_NOT_PORTABLE');
    write('placeholder','{{VCPChatWorkSpace}}');
    assert.equal((await create('placeholder',{},409)).error.code,'CORE_BRANCH_SOURCE_NOT_PORTABLE');
    assert.equal(count(),n);
});

async function sponsorFixture(t){
    const {f,parent}=await fixture(t);
    const {core,workspace}=f,{store,local}=core;
    const actor=local.actor;
    // A submitted tool, with the scheduler held so only admission is exercised.
    t.mock.method(core.runner,'wake',()=>{});
    const source=core.topic(actor,workspace,parent.key,'execute');
    store.admit(source,actor.principal,randomUUID(),{text:'start'},()=>({attachments:[],config:{name:'Fixture',model:'test'}}));
    const work=store.db.prepare('SELECT * FROM works WHERE conversation_id=?').get(parent.key);
    store.db.prepare("UPDATE works SET status='running' WHERE id=?").run(work.id);
    const call=async args=>{
        const invocationId=randomUUID();
        store.db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES(?,?,'TopicSponsor','dispatched')").run(invocationId,work.id);
        return (await core.deliverSponsoredMessage(work,{invocationId},args)).result;
    };
    const list=query=>call({command:'ListRecentTopics',query});
    const send=(topic_id,extra={})=>call({command:'ReplyToTopic',message:'for Beta',topic_id,...extra});
    return {f,parent,call,list,send};
}

for(const command of ['ListRecentTopics','CheckNewTopics','CheckUnreadMessages'])
test(command+' pins known IDs before visibility and type filtering through actual admission',async t=>{
    const {f,call,list,send}=await sponsorFixture(t);
    const {core}=f;
    const agent=(ownerId,name)=>f.define({ownerId,name:'base',config:{name,model:'test',systemPrompt:'test'}});
    const removed=await agent('retired','Private retired');
    const blocked=await agent('blocked','Private blocked');
    const gone=await agent('gone','Private gone');
    const b=await agent('recipient','retired');
    const peer=await agent('peer','North-blocked-gone-groupKey');
    await agent('twin','North-other');
    await f.define({ownerType:'group',ownerId:'groupKey',config:{
        group:{mode:'sequential',name:'Team',members:['recipient']},
        agents:[{id:'recipient',name:'retired',model:'test',systemPrompt:'test'}]}});
    core.local.remove('agent','retired',null,core.local.actor,randomUUID(),()=>{});
    assert.equal(core.local.ownerRecord('agent','retired').deleted,1);
    assert.throws(()=>core.local.row(f.workspace,removed.key),{code:'CORE_TOPIC_NOT_FOUND'});
    const topic=core.topic.bind(core);
    t.mock.method(core,'topic',(actor,workspace,key,permission)=>{
        if (key===blocked.key || key===gone.key) throw Object.assign(Error('not visible'),{status:key===blocked.key?403:404});
        return topic(actor,workspace,key,permission);
    });

    // Seed new, unread rows using the production sponsor transaction.
    const seed=id=>call({command:'CreateTopic',maid:id,topic_name:'Recent',initial_message:'seed'});
    const rb=await seed('recipient'), rp=await seed('peer');
    const count=()=>core.store.db.prepare("SELECT count(*) n FROM messages WHERE content LIKE '%for Beta%'").get().n;
    const attempts=[];
    const lookup=query=>call({command,target_type:'agent',...(command==='ListRecentTopics'?{query}:{maid:query})});
    const deliver=async query=>{
        const result=await lookup(query);
        const address=(result.unread_topics || result.topics || [])[0]?.topic_id;
        const delivered=address && await send(address);
        return {result, target:delivered?.targetSharedId};
    };
    for(const id of ['retired','blocked','gone','groupKey']){
        const {result,target}=await deliver(id);
        attempts.push({command,id,result,target});
    }
    assert.equal((await deliver('recipient')).target,rb.key);
    assert.equal((await deliver('North-blo')).target,rp.key);
    assert.equal((await lookup('North')).candidates.length,2);
    assert.deepEqual(await lookup('noSuchOwner'),{candidates:[],total:0});
    assert.equal(count(),2, 'only the two intended replies may be admitted');
    for (const attempt of attempts) {
        assert.deepEqual(attempt.result,{candidates:[],total:0});
        assert.equal(attempt.target,undefined);
    }
    for(const target of [rb,rp]) assert.equal(core.store.compactionHistory(target.key).length,2);
    assert.equal((await list('groupKey')).owner.type,'group');
    assert.equal((await list('Team')).owner.id,'groupKey');
    assert.equal((await list('North-other')).owner.id,'twin');
    assert.equal(core.store.compactionHistory(b.key).length+core.store.compactionHistory(peer.key).length,0);
});

test('Sponsor rejects conflicting create and new_topic destinations without treating a signature as the recipient',async t=>{
    const {f,call,parent}=await sponsorFixture(t);
    const {core}=f;
    const agent=(ownerId,name)=>f.define({ownerId,config:{name,model:'test',systemPrompt:'test'}});
    const b=await agent('b','Beta-TeamKey');
    await agent('a','Alpha');
    await f.define({ownerType:'group',ownerId:'TeamKey',config:{
        group:{mode:'sequential',name:'Team',members:['a']},
        agents:[{id:'a',name:'Alpha',model:'test',systemPrompt:'test'}]}});
    const create={command:'CreateTopic',maid:'b',topic_name:'new',initial_message:'create'};
    const dispatch={command:'ReplyToTopic',mode:'new_topic',source_topic_id:parent.key,
        sender_id:'origin',maid:'origin',valet:'Fixture',target_agent:'b',message:'dispatch'};
    const count=()=>core.store.db.prepare('SELECT (SELECT count(*) FROM core_topics) topics, (SELECT count(*) FROM works) works, (SELECT count(*) FROM messages) messages').get();
    const before=count();
    for(const args of [
        {...create,target_agent:'a'}, {...create,command:'CreateFlowlockTopic',target_agent:'a'},
        {...create,target_maid:'a'}, {...create,target_id:'a'}, {...create,maid:'TeamKey'},
        {...dispatch,target_agent:'TeamKey'}, {...dispatch,target_maid:'a'}, {...dispatch,target_id:'a'},
        {...dispatch,target_agent:undefined}, {...dispatch,topic_id:b.key},
        {...dispatch,source_topic_id:b.key}, {...dispatch,sender_id:'a'},
        ...[create,dispatch].flatMap(args=>[{...args,target_type:'group'},{...args,group:'TeamKey'},{...args,target_group:'TeamKey'}])
    ]) await assert.rejects(call(args),error=>['INVALID_TOPIC_SPONSOR_OPERATION','TOPIC_SPONSOR_TARGET_NOT_BOUND',
        'TOPIC_SPONSOR_SOURCE_CHANGED'].includes(error.code));
    assert.deepEqual(count(),before);
    for(const args of [{...create,maid:'Beta-TeamKey',target_agent:'b'}, {...dispatch,target_agent:'Beta',target_type:'agent'}]){
        const result=await call(args);
        assert.equal(result.ownerId,'b');
        const row=core.store.compactionHistory(result.key)[0];
        assert.equal(row.name,'Fixture');
        assert.ok(row.content.includes(args.initial_message || args.message));
    }
    assert.equal(count().topics,before.topics+2);
});

test('Sponsor list to admission pins owner, never falls through a group, a deleted ID or a renamed target',async t=>{
    const {f,call,list,send,parent}=await sponsorFixture(t);
    const {core,workspace}=f,{store,local}=core;
    const actor=local.actor;
    const source=core.topic(actor,workspace,parent.key,'execute');
    const a=await f.define({ownerId:'a',name:'Same',config:{name:'Alpha',model:'test',systemPrompt:'test'}});
    const b=await f.define({ownerId:'b',name:'Same',config:{name:'Beta',model:'test',systemPrompt:'test'}});
    const group=await f.define({ownerType:'group',ownerId:'g',topicId:'default',config:{
        group:{mode:'sequential',members:['a'],name:'Group'},agents:[{id:'a',name:'Alpha',model:'test',systemPrompt:'test'}]}});
    const address=(await list('b')).topics[0].topic_id;
    assert.equal(address,b.key);
    assert.equal((await list('g')).topics[0].topic_id,group.key);
    await assert.rejects(send(group.key),{code:'TOPIC_SPONSOR_TARGET_NOT_BOUND'});
    await assert.rejects(send('default'),{code:'TOPIC_SPONSOR_TARGET_AMBIGUOUS'});
    await assert.rejects(send(address,{target_agent:'a'}),{code:'TOPIC_SPONSOR_TARGET_NOT_BOUND'});
    local.rename(b.key,'Renamed after listing',local.row(workspace,b.key).version);
    const delivered=await send(address);
    assert.equal(delivered.targetSharedId,b.key);
    assert.equal(store.compactionHistory(b.key).length,1);
    assert.equal(local.resolveSponsor(source,'Fixture',{topic_id:'default',target_agent:'b',message:'check'}).target.id,b.key);
    const doomed=await f.define({ownerId:'doomed',topicId:'retired'});
    const stale=(await list('doomed')).topics[0].topic_id;
    await f.define({ownerId:'a',topicId:stale});
    await assert.rejects(send(stale),{code:'TOPIC_SPONSOR_TARGET_AMBIGUOUS'});
    local.remove('agent','doomed',doomed.key,actor,randomUUID(),()=>{});
    await assert.rejects(send(stale),{code:'TOPIC_SPONSOR_TARGET_NOT_BOUND'});
    await f.define({ownerId:'a',topicId:'retired'});
    await assert.rejects(send('retired'),{code:'TOPIC_SPONSOR_TARGET_AMBIGUOUS'});
    const racing=await f.define({ownerId:'racing',topicId:'race'});
    const prepare=core.prepareAdmissionConfiguration.bind(core);
    t.mock.method(core,'prepareAdmissionConfiguration',async target=>{
        const config=await prepare(target);
        if (target.key===racing.key) {
            local.remove('agent','racing',racing.key,actor,randomUUID(),()=>{});
            await f.define({ownerId:'a',topicId:'race'});
        }
        return config;
    });
    await assert.rejects(send(racing.key),{code:'TOPIC_SPONSOR_TARGET_NOT_BOUND'});
    assert.equal(store.compactionHistory(a.key).length,0);
    assert.equal(store.db.prepare("SELECT count(*) n FROM messages WHERE content LIKE '%for Beta%'").get().n,1);
});

test('memory selectors pin identity before filtering and never resolve a retired formal key as a native alias', async t=>{
    const {f,parent,write}=await fixture(t);
    const {core,workspace}=f;
    write('origin-msg','OWN');
    await f.define({ownerId:'a',config:{name:'Fixture Extra',model:'test',systemPrompt:'test'}});
    const actor=core.local.actor;
    const topic={...core.topic(actor,workspace,parent.key,'read'),actor};
    const read=(args,ids=[])=>native.runCoreTurn({workId:'probe',signal:new AbortController().signal,fence(){},
        coreNativeAuthority:createWorkAuthority(()=>({TopicMemo:ids}),workspace,'origin',()=>{},{kind:'owner'})},
        ()=>core.memoryTool(topic,'TopicMemo',args));
    assert.match(await read({maid:'Fixture',topic_id:'default'},['a']),/OWN/);
    assert.equal(core.local.findAgent('Fixture').uuid,'origin');
    assert.equal(core.local.findAgent('Fixt'),null);
    await assert.rejects(read({target_maid:'a',topic_id:'default'}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    await assert.rejects(read({group:'origin',topic_id:'default'}),{code:'INVALID_MEMORY_QUERY'});
    await f.define({ownerId:'twin',config:{name:'Fixture',model:'test',systemPrompt:'test'}});
    await assert.rejects(read({maid:'Fixture',topic_id:'default'},['twin']),{code:'CORE_MEMORY_TARGET_AMBIGUOUS'});
    const old=await f.define({ownerId:'origin',topicId:'old'});
    await f.define({ownerId:'origin',topicId:old.key});
    core.local.remove('agent','origin',old.key,actor,randomUUID(),()=>{});
    await assert.rejects(read({topic_id:old.key}),{code:'CORE_MEMORY_TOPIC_UNAVAILABLE'});
});

test('unbound desktop never substitutes a different directory for an explicit owner',async t=>{
    const {executeTopicMemo}=require(CHAT+'/VCPDistributedServer/Plugin/TopicMemo/TopicMemo');
    const root=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'branch-local-'));
    t.after(()=>fs.rm(root,{force:true,recursive:true}));
    for (const [id,topics] of [['a',['default']],['b',['default','onlyB']]]) {
        const dir=path.join(root,'Agents',id);
        await fs.mkdir(dir,{recursive:true});
        await fs.writeFile(path.join(dir,'config.json'),JSON.stringify({name:'Same',topics:topics.map(id=>({id}))}));
    }
    const read=args=>executeTopicMemo(args,{vchatDataDir:root});
    await assert.rejects(read({maid:'Same',topic_id:'default'}),/多个主体/);
    await assert.rejects(read({topic_id:'default'}),/归属不唯一/);
    await assert.rejects(read({maid:'a',topic_id:'onlyB'}),/不属于指定归属/);
    await assert.rejects(read({target_maid:'missing',topic_id:'onlyB'}),/未找到/);
    await assert.rejects(read({group:'b',topic_id:'onlyB'}),/未找到/);
});
