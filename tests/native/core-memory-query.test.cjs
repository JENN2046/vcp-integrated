'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {BOX,coreFixture,host,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');
const native=require(BOX+'/modules/requestExecutionContext');
const {forOwner}=require(BOX+'/core/clientEnvironment');
const query=require(BOX+'/core/memoryQuery');

function block(tool,args){
    return ['<<<[TOOL_REQUEST]>>>',...Object.entries({tool_name:tool,...args}).map(([k,v])=>k+':「始」'+v+'「末」,'),'<<<[END_TOOL_REQUEST]>>>'].join('\n');
}

test('a desktop turn corrects a read argument and consumes the native history result without review',async t=>{
    const provider=await localProvider(t);
    const {chat,pluginManager:pm}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    // No on-disk trajectory is needed for the synthetic provider.
    f.core.runner.trajectory=undefined;
    pm.plugins.set('FixtureRead',{name:'FixtureRead',displayName:'FixtureRead',capabilities:{invocationCommands:[
        {command:'Peek',description:'Read a sample.',parameters:[{name:'path',type:'string',description:'sample',required:true}]}
    ]}});
    pm.buildVCPDescription();
    t.after(()=>{pm.plugins.delete('FixtureRead');pm.buildVCPDescription();});
    f.core.clientEnvironment=forOwner(f.core,'nobao');
    const {key}=await f.define({ownerId:'nobao',config:{name:'Nobao',systemPrompt:'Test',model:'synthetic',streamOutput:false}});
    await f.define({ownerId:'other',name:'PRIVATE_FIXTURE'});
    const pair=await f.pair('desktop',['read','execute','config']);
    const headers={authorization:'Bearer '+pair.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const answers=[
        block('TopicMemo',{command:'SearchTopic',query:'sample'}),
        block('TopicMemo',{command:'ListTopics'}),
        block('TopicMemo',{command:'SearchTopic',topic_id:key,query:'sample'}),
        'done'
    ];
    provider.setReply((body,res)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:answers.shift()||'end'},finish_reason:'stop'}]})));
    async function run(){
        const res=await f.request('/core/api/personal/'+key+'/send',{headers,body:{text:'sample',requestId:randomUUID()}});
        assert.ok(res.ok);
        const work=await res.json();
        await wait(()=>['completed','failed','review_required'].includes(f.core.store.work(work.id)?.status),'settlement');
        const rows=f.core.store.db.prepare('SELECT status,error_code,effect_evidence FROM work_invocations WHERE work_id=? ORDER BY rowid').all(work.id);
        assert.equal(f.core.store.work(work.id).status,'completed',JSON.stringify(rows));
        return rows;
    }
    const rows=await run();
    assert.deepEqual(rows.map(r=>r.status),['error','returned','returned']);
    assert.equal(rows[0].error_code,'INVALID_MEMORY_QUERY');
    assert.equal(rows[0].effect_evidence,1);
    const calls=provider.calls;
    assert.match(JSON.stringify(calls[0].messages),/ListTopics/);
    assert.match(JSON.stringify(calls[0].messages),/Peek Read a sample.*path\*/);
    assert.match(JSON.stringify(calls[1].messages.at(-1)),/topic_id/);
    const listed=JSON.stringify(calls[2].messages.at(-1));
    assert.match(listed,/default/);
    assert.ok(!listed.includes(key));
    assert.doesNotMatch(JSON.stringify(calls),/PRIVATE_FIXTURE/);
    answers.push(block('TopicMemo',{command:'ListTopics',maid:'not-granted'}),'denied');
    const refused=await run();
    assert.equal(refused[0].error_code,'CORE_NATIVE_CAPABILITY_DENIED');
    assert.equal(refused[0].effect_evidence,1);
    assert.match(JSON.stringify(calls.at(-1).messages.at(-1)),/CORE_NATIVE_CAPABILITY_DENIED/);
    answers.push(block('TopicMemo',{command:'GetTopicContent',topic_id:'not-in-this-owner'}),'no topic');
    const unavailable=await run();
    assert.equal(unavailable[0].error_code,'CORE_MEMORY_TOPIC_UNAVAILABLE');
    assert.equal(unavailable[0].effect_evidence,1);
    assert.match(JSON.stringify(calls.at(-1).messages.at(-1)),/ListTopics/);
    answers.push(block('DeepMemo',{windowSize:'3'}),'missing');
    assert.equal((await run())[0].error_code,'INVALID_MEMORY_QUERY');
    assert.match(JSON.stringify(calls.at(-1).messages.at(-1)),/keyword/);
});

test('only confirmed personal topics inherit the owner, and explicit selectors stay explicit',()=>{
    assert.equal(query.deepRequest({key_word:'sample'},{}),undefined);
    assert.equal(query.deepRequest({KeyWord:'sample',agentId:'other'},{}),'other');
    assert.throws(()=>query.deepRequest({keyword:'sample',maid:''},{}),query.isInvalid);
    const topic={ownerType:'agent',ownerId:'a'},auth={agentId:'a'};
    for(const command of ['ListTopics','OutlineTopic','SearchTopic','GetTopicContent']){
        const args={command,topicId:'topic',query:'filter'};
        assert.equal(query.topicRequest(args,topic,auth).maid,'a');
        assert.equal(query.topicRequest({...args,maid:'b'},topic,auth).maid,'b');
        for(const invalid of [{...args,maid:''},{...args,group:null},{...args,command:'unknown'}])
            assert.throws(()=>query.topicRequest(invalid,topic,auth),query.isInvalid);
        assert.throws(()=>query.topicRequest(args,topic,{agentId:'b'}),query.isInvalid);
        assert.throws(()=>query.topicRequest(args,{ownerType:'group',ownerId:'a'},auth),query.isInvalid);
    }
});

test('a plugin error imitating parameter rejection still fences the next dispatch',async()=>{
    let count=0;
    await native.runCoreTurn({workId:'fixture',signal:new AbortController().signal,fence(){},
        bridge:{onToolDispatch(){count++;},onToolSettled(){assert.fail('no receipt')}}},async()=>{
        await assert.rejects(native.trackToolInvocation({pluginName:'TopicMemo'},send=>send(()=>{
            throw Object.assign(Error('INVALID_MEMORY_QUERY'),{code:'INVALID_MEMORY_QUERY',status:400});
        })));
        assert.throws(native.assertDispatch,{code:'NATIVE_TOOL_RESULT_UNCONFIRMED'});
        assert.equal(count,1);
    });
});

test('TopicMemo carries Core creation and message times through list, outline, search and full reads',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const {core,workspace,define}=await coreFixture(t,chat);
    const old=process.env.REPORT_TIMEZONE;
    process.env.REPORT_TIMEZONE='Asia/Shanghai';
    t.after(()=>{if(old===undefined)delete process.env.REPORT_TIMEZONE;else process.env.REPORT_TIMEZONE=old;});
    const createdAt=Date.parse('2026-01-02T07:04:05Z');
    const topicId='topic_'+createdAt+'_'+randomUUID();
    const {key}=await define({ownerId:'nobao',topicId});
    const actor=core.local.actor;
    const topic={...core.topic(actor,workspace,key,'execute'),actor};
    core.store.ensureConversation(topic);
    core.store.insertMessage({id:'sample',key,role:'user',content:'test marker'});
    core.store.insertMessage({id:'notice',key,role:'assistant',content:'status',historyMetadata:{missingReplyNotice:true}});
    const when=core.store.compactionHistory(key)[0].timestamp;
    const authority=require(BOX+'/core/nativeCapabilityGrants').createWorkAuthority(core.readNativeGrants,workspace,'nobao',()=>{},{kind:'owner'});
    const read=(command,id=key)=>native.runCoreTurn({workId:'time-test',coreNativeAuthority:authority,
        signal:new AbortController().signal,fence(){}},()=>core.memoryTool(topic,'TopicMemo',
        command==='ListTopics'?{command}:{command,topic_id:id,query:'marker'}));
    for (const cmd of ['ListTopics','GetTopicContent','OutlineTopic','SearchTopic']){
        const result=await read(cmd);
        assert.equal(await read(cmd,topicId), result);
        assert.ok(!result.includes(key));
        if(cmd==='ListTopics') assert.ok(result.includes(topicId) && result.includes('当前话题'));
        if(cmd!=='SearchTopic')assert.match(result,/2026年01月02日星期五.*GMT\+08:00.*下午0?3:04:05\.000/,cmd);
        if(cmd!=='ListTopics')assert.ok(result.includes(new Date(when).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',
            year:'numeric',month:'2-digit',day:'2-digit',weekday:'long',hour:'numeric',minute:'2-digit',
            second:'2-digit',fractionalSecondDigits:3,hour12:true,dayPeriod:'long',timeZoneName:'longOffset'})),cmd);
        if(cmd==='GetTopicContent')assert.match(result,/系统任务提醒/);
    }
});

test('a native ID cannot select another owner, a deleted topic, or an ambiguous legacy key',async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const {core,workspace,define}=await coreFixture(t,chat,{jevService:null});
    const actor=core.local.actor;
    const {key}=await define({ownerId:'nobao',topicId:'default'});
    const foreign=await define({ownerId:'foreign',topicId:'default'});
    const topic={...core.topic(actor,workspace,key,'execute'),actor};
    core.store.ensureConversation(topic);
    core.store.insertMessage({id:'local-marker',key,role:'user',content:'OWN_MARKER'});
    const authority=require(BOX+'/core/nativeCapabilityGrants').createWorkAuthority(core.readNativeGrants,workspace,'nobao',()=>{},{kind:'owner'});
    const read=id=>native.runCoreTurn({workId:'aliases',coreNativeAuthority:authority,
        signal:new AbortController().signal,fence(){}},()=>core.memoryTool(topic,'TopicMemo',{command:'GetTopicContent',topic_id:id}));
    assert.match(await read('default'),/OWN_MARKER/);
    await assert.rejects(read(foreign.key),{code:'CORE_MEMORY_TOPIC_UNAVAILABLE'});
    const collision=await define({ownerId:'nobao',topicId:key});
    await assert.rejects(read(key),{code:'CORE_MEMORY_TOPIC_UNAVAILABLE'});
    core.store.db.prepare('UPDATE core_topics SET deleted=1 WHERE id=?').run(collision.key);
    await assert.rejects(read(collision.key),{code:'CORE_MEMORY_TOPIC_UNAVAILABLE'});
    assert.match(await read(key),/OWN_MARKER/);
});
