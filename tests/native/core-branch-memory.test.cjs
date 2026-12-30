'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {BOX,coreFixture,localProvider,host,wait}=require('./fixtures/coreSingleHarness.cjs');
const native=require(BOX+'/modules/requestExecutionContext');
const {createWorkAuthority}=require(BOX+'/core/nativeCapabilityGrants');

async function fixture(t) {
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat,{jevService:null});
    const parent=await f.define({ownerId:'owner'});
    const phone=await f.mobile();
    const send=async(key,text)=>{
        const work=await phone.call('/core/personal/'+key+'/send',{requestId:randomUUID(),text},202);
        await wait(()=>f.core.store.work(work.id)?.status==='completed','fixture reply');
        return f.core.store.work(work.id);
    };
    const branch=(sourceKey,messageId)=>phone.call('/core/personal/topic-creation',{
        requestId:randomUUID(),name:'fork',sourceKey,branchFrom:{messageId,revision:1}
    });
    const topic=(key,actor=f.core.local.actor)=>({...f.core.topic(actor,f.workspace,key,'read'),actor});
    return {f,parent,phone,send,branch,topic,provider};
}

test('formal child: CDS indexes direct messages once and DeepMemo sources round-trip through TopicMemo on both devices',async t=>{
    const {f,parent,send,branch,topic}=await fixture(t);
    const source=await send(parent.key,'星港原始日志');
    const child=await branch(parent.key,source.reply_message_id);
    const next=await send(child.key,'北斗航标数据');
    const foreign=await f.define({ownerId:'foreign'});
    await send(foreign.key,'北斗航标数据另一个主体');
    const store=f.core.store;
    const memory=(key,actor,name,args)=>native.runCoreTurn({
        workId:'query',signal:AbortSignal.timeout(8000),fence(){},
        coreNativeAuthority:createWorkAuthority(f.core.readNativeGrants,f.workspace,'owner',()=>{},{kind:'owner'})
    },()=>f.core.memoryTool(topic(key,actor),name,args,{RerankSearch:false,DeepMemoExcludeCurrentTopic:true}));
    const before=store.db.prepare('SELECT count(*) AS n FROM core_topics').get().n;
    assert.equal(store.cdsHistory(child.key).length,2);
    const peer=await f.pair('desktop',['read','execute']);
    for(const principal of ['desktop:'+peer.deviceId,next.principal]){
        const actor=f.core.liveActor(principal,'read');
        const recall=await memory(parent.key,actor,'DeepMemo',{keyword:'北斗航标数据'});
        assert.match(recall,/北斗航标数据/);
        assert.doesNotMatch(recall,/另一个主体/);
        const address=/来源: topic_id="([^"]+)"/.exec(recall)?.[1];
        assert.equal(address,child.topicId);
        assert.ok(recall.includes(next.user_message_id));
        const read=await memory(parent.key,actor,'TopicMemo',{topic_id:address,messageId:next.user_message_id});
        assert.match(read,/北斗航标数据/);
        assert.doesNotMatch(read,/星港原始日志/);
        const back=await memory(child.key,actor,'DeepMemo',{keyword:'星港原始日志'});
        assert.equal((back.match(/星港原始日志/g)||[]).length,1);
        assert.match(back,/来源: topic_id="default"/);
        assert.doesNotMatch(await memory(parent.key,actor,'TopicMemo',{topic_id:'default'}),/北斗航标数据/);
        for(const name of ['DeepMemo','TopicMemo'])
            await assert.rejects(memory(child.key,actor,name,{maid:'foreign',keyword:'北斗',topic_id:'default'}),
                {code:'CORE_NATIVE_CAPABILITY_DENIED'});
    }
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM core_topics').get().n,before);
});

function ringFixture(t){
    const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'s4-ring-'));
    const previous=process.env.ONERING_NATIVE_STATE_DIR;
    process.env.ONERING_NATIVE_STATE_DIR=dir;
    const db=require(BOX+'/Plugin/OneRing/OneRingDB');
    const ring=require(BOX+'/Plugin/OneRing/OneRing');
    t.after(()=>{
        ring.shutdown();
        if(previous===undefined)delete process.env.ONERING_NATIVE_STATE_DIR;
        else process.env.ONERING_NATIVE_STATE_DIR=previous;
        fs.rmSync(dir,{recursive:true,force:true});
    });
    return {ring,db};
}
const hash=(topic,role,id)=>'core:'+createHash('sha256').update(JSON.stringify([topic,role,id])).digest('hex');

test('OneRing same-second identical text in two Core topics remains two events; retry keeps original identity',async t=>{
    const {ring,db}=ringFixture(t);
    const post=(topic,id)=>native.runCoreTurn({privateOwnerTurn:true,agentAlias:'S4',agentPrompt:'test',workId:id},async()=>{
        native.bindCurrentOwnerInput(id,'same text',{topic,user:id});
        await ring._recordUserMessage('S4','VCPChat','tester','same text','2026-12-30 09:00:00.100');
    });
    await post('A','m1');await post('B','m2');await post('A','m1');
    assert.deepEqual(db.getRecentMessages('S4',10).map(m=>m.postContextHash),
        [hash('A','user','m1'),hash('B','user','m2')]);
    const reply=(topic,id)=>native.runCoreTurn({privateOwnerTurn:true,agentAlias:'S4',agentPrompt:'test',workId:id},async()=>{
        native.bindCurrentOwnerInput(id,'same text',{topic,assistant:id});
        await ring.recordAIResponseWithMeta({agentName:'S4',frontendSource:'VCPChat'},'same reply',{completed:true});
    });
    await reply('A','w1');await reply('B','w2');await reply('A','w1');
    assert.deepEqual(db.getRecentMessages('S4',10).filter(m=>m.role==='assistant').map(m=>m.postContextHash),
        [hash('A','assistant','w1'),hash('B','assistant','w2')]);
});

for(const before of [false,true])test('nested checkpoint '+(before?'before':'after')+' fork excludes covered OneRing events after parent deletion',async t=>{
    const {f,parent,send,branch,topic}=await fixture(t);
    const {ring,db}=ringFixture(t);
    const source=await send(parent.key,'fork-original-question');
    const child=await branch(parent.key,source.reply_message_id);
    const tail=await send(child.key,'fork-own-material');
    const checkpoint=key=>f.core.store.insertMessage({key,id:'cp',role:'user',content:'CHILD_SUMMARY',
        checkpoint:{kind:'vchat-context-checkpoint',version:1,checkpoint:'CHILD_SUMMARY',diaries:[]}});
    if(before)checkpoint(child.key);
    const nested=await branch(child.key,before?'cp':tail.reply_message_id);
    const history=f.core.store.compactionHistory(nested.key);
    const rows=f.core.store.compactionHistory(parent.key);
    assert.ok(history.every(m=>m.isInherited&&!m.sourceWorkId));
    assert.ok(f.core.store.snapshot(nested.key,Number.MAX_SAFE_INTEGER,20).every(m=>!m.inheritedOrigins));
    for(const [i,row] of rows.entries())db.insertMessage('Branch',{
        role:row.role,content:row.content,senderName:'sample',frontendSource:'VCPChat',
        timestamp:'2026-12-30 09:00:0'+i,postContextHash:hash(parent.key,row.role,row.sourceWorkId||row.id)
    });
    db.insertMessage('Branch',{role:'user',content:rows[0].content,senderName:'sample',frontendSource:'VCPChat',
        timestamp:'2026-12-30 09:00:00',postContextHash:hash('unrelated','user','other')});
    if(!before)checkpoint(nested.key);
    for(const key of [parent.key,child.key])f.core.local.remove('agent','owner',key,f.core.local.actor,randomUUID(),()=>{});
    await f.restart();
    const work=await send(nested.key,'after summary');
    await native.runCoreTurn({privateOwnerTurn:true,agentAlias:'Branch',agentPrompt:'test',workId:work.id},async()=>{
        const packet=await f.core.buildPacket(topic(nested.key),work,JSON.parse(work.frozen_config_json));
        assert.match(JSON.stringify(packet.messages),/CHILD_SUMMARY/);
        assert.doesNotMatch(JSON.stringify(packet),/inheritedOrigins|core:[a-f0-9]{64}/);
        assert.doesNotMatch(JSON.stringify(packet.messages),/fork-original-question|fork-own-material/);
        const origin=native.currentOwnerOrigin('Branch');
        if(!before)assert.equal(origin.covered.length,4);
        const current=[{role:'user',content:'after summary'}];
        const anchor=ring._markTimelineBindings(current,current,
            {0:{timestamp:'2099-01-01 00:00:00.000',frontendSource:'VCPChat'}},'tester','Branch','VCPChat');
        const result=ring._doHashOnlyTimestampPatch(anchor,'Branch','VCPChat',12,'',origin);
        assert.deepEqual(result.filter(m=>m.content!=='after summary').map(m=>m.content),[rows[0].content]);
    });
});

test('directory cost: 1000 formal topics and one branch, no historical bodies in the desktop directory',async t=>{
    const {f,parent,branch}=await fixture(t);
    const {store,local,historyDeleted}=f.core;
    const config=local.definition(local.row(f.workspace,parent.key)).config;
    store.transaction(()=>{
        for(let i=1;i<1000;i++){
            const key=local.insertTopic(local.actor,'agent','owner','topic_'+i,'sample '+i,config,Date.now()+i);
            store.insertMessage({key,id:'synthetic_'+i,role:'user',content:'DIRECTORY_BODY_'+i});
        }
    });
    const child=await branch(require(BOX+'/core/localWorkspace').localTopicKey('agent','owner','topic_1'),'synthetic_1');
    const measure=async fn=>{
        const start=performance.now(),value=await fn();
        return {value,ms:Math.round((performance.now()-start)*10)/10};
    };
    const list=await measure(()=>local.desktopDirectory(historyDeleted,true));
    const rev=await measure(()=>local.desktopTopicRevision(historyDeleted));
    const active=await measure(()=>local.desktopActivity(historyDeleted));
    const cache=await measure(()=>local.desktopActivity(historyDeleted,active.value.revision));
    assert.equal(rev.value,list.value.topicRevision);
    assert.equal(cache.value.unchanged,true);
    assert.equal(list.value.topics.length,1001);
    assert.equal(active.value.times.length,1001);
    assert.doesNotMatch(JSON.stringify(list.value),/DIRECTORY_BODY_/);
    const cold=await measure(()=>f.desktop('large-directory'));
    const repeat=await measure(()=>cold.value.runtime.onTopicRevision(rev.value));
    const data=JSON.parse(fs.readFileSync(path.join(cold.value.data,'Agents','owner','config.json'),'utf8'));
    assert.equal(data.topics.length,1001);
    assert.deepEqual(data.topics.find(x=>x.id===child.topicId).branch,child.branch);
    t.diagnostic('directory_ms '+JSON.stringify({directory:list.ms,revision:rev.ms,activity:active.ms,
        unchanged:cache.ms,desktopCold:cold.ms,desktopUnchanged:repeat.ms,bytes:Buffer.byteLength(JSON.stringify(list.value))}));
});

for(const sparse of [true,false])test('long selected checkpoint survives fork and parent deletion / '+(sparse?'sparse ring':'wide ring'),async t=>{
    const {f,parent,phone,send,branch,topic,provider}=await fixture(t);
    const {ring,db}=ringFixture(t);
    const first=await send(parent.key,'early-shared-text');
    const {store}=f.core;
    const sibling=await f.define({ownerId:'owner',topicId:'other-same-agent'});
    const other=await send(sibling.key,'early-shared-text');
    for(let i=0;i<22;i++)store.insertMessage({key:parent.key,id:'covered-'+i,
        role:'user',content:'body-'+i+' '+String(i%10).repeat(2300)});
    const rows=store.compactionHistory(parent.key);
    assert.equal(rows.length,24);
    assert.ok(Buffer.byteLength(JSON.stringify(rows))>48*1024);
    store.insertMessage({key:parent.key,id:'later-parent-only',role:'user',content:'after-floor'});
    const add=(topic,role,id,content,sec)=>db.insertMessage('LongBranch',{
        role,content,senderName:'synthetic',frontendSource:'VCPChat',
        timestamp:'2026-12-30 09:00:'+String(sec).padStart(2,'0'),postContextHash:hash(topic,role,id)
    });
    rows.forEach((m,i)=>{
        if(!sparse||i<2||i===rows.length-1)add(parent.key,m.role,m.sourceWorkId||m.id,m.content,i);
    });
    add(sibling.key,'user',other.user_message_id,'early-shared-text',30);
    add(parent.key,'user','later-parent-only','after-floor',31);
    const desktop=await f.desktop('LongCheckpoint');
    provider.setReply((body,res)=>{
        if(body.model==='synthetic-summary'){
            res.setHeader('Content-Type','text/event-stream');
            res.end('data: '+JSON.stringify({choices:[{delta:{content:'LONG_CHECKPOINT'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
        }else res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'done'},finish_reason:'stop'}]}));
    });
    const compact=await desktop.runtime.coreSingle.compact(parent.descriptor,
        {enableContextCompaction:true,contextCompactionModel:'synthetic-summary'},randomUUID(),rows.at(-1).id);
    const input=JSON.stringify(provider.calls.at(-1).messages);
    assert.match(input,/early-shared-text/);
    assert.match(input,/body-21/);
    assert.doesNotMatch(input,/after-floor/);
    await desktop.close();
    const child=await branch(parent.key,compact.message.id);
    const inherited=store.compactionHistory(child.key);
    assert.equal(inherited.length,1);
    assert.ok(Buffer.byteLength(JSON.stringify(inherited))<=48*1024);
    assert.match(inherited[0].content,/LONG_CHECKPOINT/);
    assert.doesNotMatch(JSON.stringify(inherited),/early-shared-text|core reply|body-\d+|after-floor/);
    const projected=(await phone.call('/core/personal/'+child.key+'/messages')).messages;
    assert.doesNotMatch(JSON.stringify(projected),/inheritedOrigins|core:[a-f0-9]{64}/);
    f.core.local.remove('agent','owner',parent.key,f.core.local.actor,randomUUID(),()=>{});
    await f.restart();
    const work=await send(child.key,'after reopen');
    await native.runCoreTurn({privateOwnerTurn:true,agentAlias:'LongBranch',agentPrompt:'test',workId:work.id},async()=>{
        const packet=await f.core.buildPacket(topic(child.key),work,JSON.parse(work.frozen_config_json));
        assert.match(JSON.stringify(packet.messages),/LONG_CHECKPOINT/);
        assert.doesNotMatch(JSON.stringify(packet),/inheritedOrigins|core:[a-f0-9]{64}|early-shared-text|after-floor|body-\d+/);
        const origin=native.currentOwnerOrigin('LongBranch');
        const current=[{role:'user',content:'after reopen'}];
        const bound=ring._markTimelineBindings(current,current,
            {0:{timestamp:'2099-01-01 00:00:00.000',frontendSource:'VCPChat'}},'tester','LongBranch','VCPChat');
        const patched=ring._doHashOnlyTimestampPatch(bound,'LongBranch','VCPChat',sparse?10:40,'',origin);
        const texts=patched.filter(m=>m.content!=='after reopen').map(m=>m.content);
        t.diagnostic(JSON.stringify({source:rows.length,coverage:origin.inheritedCoverage.size,
            inherited:inherited.length,bytes:Buffer.byteLength(JSON.stringify(inherited)),
            sharedText:texts.filter(x=>x==='early-shared-text').length,returned:texts.length}));
        assert.deepEqual(texts.map(x=>x.slice(0,32)),['early-shared-text','after-floor']);
        assert.ok(origin.inheritedCoverage.has(hash(parent.key,'user',first.user_message_id)));
        assert.ok(origin.inheritedCoverage.has(hash(parent.key,'assistant',first.id)));
        assert.ok(!origin.inheritedCoverage.has(hash(sibling.key,'user',other.user_message_id)));
        assert.ok(!origin.inheritedCoverage.has(hash(parent.key,'user','later-parent-only')));
    });
});

test('checkpoint proof has a byte ceiling and cannot displace a portable tail or leak to the provider',async t=>{
    const {f,parent,branch,provider}=await fixture(t);
    const {store}=f.core;
    store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,parent.key,'execute'));
    store.transaction(()=>{
        for(let i=0;i<800;i++)store.insertMessage({key:parent.key,id:'mark-'+i,role:'user',content:'value-'+i});
    });
    const desktop=await f.desktop('ByteCeiling');
    provider.setReply((body,res)=>{
        res.setHeader('Content-Type','text/event-stream');
        res.end('data: '+JSON.stringify({choices:[{delta:{content:'FROZEN_REPORT'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
    });
    const compact=()=>desktop.runtime.coreSingle.compact(parent.descriptor,
        {enableContextCompaction:true,contextCompactionModel:'synthetic-summary'},randomUUID());
    await compact();
    store.insertMessage({key:parent.key,id:'new-turn',role:'user',content:'fresh material'});
    const again=await compact();
    const wire=JSON.stringify(provider.calls.at(-1).messages);
    assert.match(wire,/FROZEN_REPORT/);
    assert.match(wire,/fresh material/);
    assert.doesNotMatch(wire,/value-0|inheritedOrigins|core:[a-f0-9]{64}/);
    await desktop.close();
    store.insertMessage({key:parent.key,id:'tail',role:'user',content:'kept tail'});
    const child=await branch(parent.key,'tail');
    assert.equal(child.branch.checkpointId,again.message.id);
    const inherited=store.compactionHistory(child.key);
    assert.equal(inherited.length,2);
    assert.equal(inherited[1].content,'kept tail');
    const refs=inherited[0].inheritedOrigins;
    assert.ok(refs.includes(hash(parent.key,'user','new-turn')));
    assert.ok(refs.includes(hash(parent.key,'user','mark-799')));
    assert.ok(!refs.includes(hash(parent.key,'user','tail')));
    assert.equal(new Set(refs).size,refs.length);
    const bytes=Buffer.byteLength(JSON.stringify(inherited));
    t.diagnostic(JSON.stringify({covered:801,retained:refs.length,bytes}));
    assert.ok(bytes<=48*1024);
});

test('automatic checkpoint carries only the previous admitted input, never the pending Work',async t=>{
    const {f,parent,send,branch,provider}=await fixture(t);
    const first=await send(parent.key,'first original');
    for(let i=0;i<22;i++)f.core.store.insertMessage({key:parent.key,id:'auto-'+i,role:'user',content:('auto-'+i+' ').repeat(80)});
    await f.define({ownerId:'owner',config:{name:'Fixture',model:'synthetic',systemPrompt:'Isolated fixture.',
        contextTokenLimit:800,executionPolicy:{enableContextCompaction:true,contextCompactionModel:'auto-summary'}}});
    provider.setReply((body,res)=>{
        if(body.model==='auto-summary'){
            res.setHeader('Content-Type','text/event-stream');
            res.end('data: '+JSON.stringify({choices:[{delta:{content:'AUTO_REPORT'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
        }else res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'done'},finish_reason:'stop'}]}));
    });
    const pending=await send(parent.key,'pending new question');
    const cp=f.core.store.compactionHistory(parent.key).find(m=>m.contextCompaction);
    assert.equal(cp.contextCompaction.checkpoint,'AUTO_REPORT');
    const fork=await branch(parent.key,cp.id);
    const [report]=f.core.store.compactionHistory(fork.key);
    assert.equal(fork.copiedMessages,1);
    assert.equal(report.inheritedOrigins.length,24);
    assert.ok(report.inheritedOrigins.includes(hash(parent.key,'user',first.user_message_id)));
    assert.ok(!report.inheritedOrigins.includes(hash(parent.key,'user',pending.user_message_id)));
    assert.ok(!report.inheritedOrigins.includes(hash(parent.key,'assistant',pending.id)));
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages),/inheritedOrigins|core:[a-f0-9]{64}|first original/);
});
