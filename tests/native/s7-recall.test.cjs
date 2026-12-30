'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {BOX,coreFixture,host,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');
const {forOwner}=require(BOX+'/core/clientEnvironment');

test('S7 parent and fork expose the same TopicMemo scope, actual provider sees only selected authorized material',async t=>{
 const p=await localProvider(t);
 const f=await coreFixture(t,host(p).chat,{jevService:null});
 f.core.clientEnvironment=forOwner(f.core,'nobao');
 const config={name:'Nobao',systemPrompt:'Test',model:'synthetic',streamOutput:false};
 const parent=await f.define({ownerId:'nobao',config});
 const other=await f.define({ownerId:'another'});
 const privateTopic=await f.define({ownerId:'nobao',topicId:'notes',config});
 for(const [topic,value] of [[parent,'FORKONLY'],[other,'UNAUTHORIZED77'],[privateTopic,'AUTHORIZED77']]){
   const store=f.core.store;
   store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,topic.key,'execute'));
   store.insertMessage({key:topic.key,id:randomUUID(),role:'user',content:value});
 }
 const phone=await f.mobile();
 const branch=await phone.call('/core/personal/topic-creation',{sourceKey:parent.key,name:'branch',requestId:randomUUID(),branchFrom:{messageId:f.core.store.compactionHistory(parent.key)[0].id,revision:1}});
 const pair=await f.pair('desktop',['read','execute','config']);
 const headers={authorization:'Bearer '+pair.token,'x-vcp-core-storage-id':f.core.store.storageId};
 const request=target=>['<<<[TOOL_REQUEST]>>>','tool_name:「始」TopicMemo「末」,','command:「始」GetTopicContent「末」,',...target,'<<<[END_TOOL_REQUEST]>>>'].join('\n');
 for(const topic of [parent,branch]){
   const script=[request(['topic_id:「始」notes「末」,']),request(['maid:「始」another「末」,','topic_id:「始」default「末」,']),'done'];
   p.setReply((_,res)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:script.shift()||'stop'},finish_reason:'stop'}]})));
   const off=p.calls.length;
   const response=await f.request('/core/api/personal/'+topic.key+'/send',{headers,body:{text:'fetch synthetic note',requestId:randomUUID()}});
   assert.equal(response.status,202);
   const job=await response.json();
   await wait(()=>f.core.store.work(job.id)?.status==='completed','completed');
   const statuses=f.core.store.db.prepare('select status,error_code from work_invocations where work_id=? order by rowid').all(job.id);
   const calls=p.calls.slice(off).map(c=>JSON.stringify(c.messages));
   t.diagnostic(JSON.stringify({fork:topic===branch,statuses,requestMarkers:calls.map(s=>['AUTHORIZED77','UNAUTHORIZED77','CORE_NATIVE_CAPABILITY_DENIED','GetTopicContent'].filter(m=>s.includes(m)))}));
   assert.equal(calls.length,3);
   assert.match(calls[0],/GetTopicContent/);
   assert.doesNotMatch(calls[0],/AUTHORIZED77/);
   assert.match(calls[1],/AUTHORIZED77/);
   assert.match(calls[2],/CORE_NATIVE_CAPABILITY_DENIED/);
   assert.doesNotMatch(JSON.stringify(calls),/UNAUTHORIZED77/);
   assert.deepEqual(statuses.map(s=>s.status),['returned','error']);
 }
 if(process.env.VCP_TEST_MV3==='1'){
   const {page}=await require('./fixtures/continuityClient.cjs').openObserver(t,f,branch);
   await page.click('#open-settings');
   await page.waitForFunction(()=>document.querySelector('main.settings')?.innerText.includes('云端模型'));
   const card=await page.$eval('main.settings p.pair-help',el=>({copy:el.innerText,overflow:el.scrollWidth>el.clientWidth+1}));
   t.diagnostic(JSON.stringify(card));
   for(const word of ['主聊','正式分叉','保存','授权','同步','远程 Core','本机 Core','云端模型','设备外'])
       assert.ok(card.copy.includes(word),word);
   assert.equal(card.overflow,false);
 }
});
