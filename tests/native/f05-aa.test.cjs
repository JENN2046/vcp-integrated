'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs/promises'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {BOX,host,coreFixture,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');
const markers=['DELEGATE_ONLY_503','FINAL_PUBLIC_504','ASSIGNMENT_505','PARENT_ANCHOR_506','DELEGATE_PERSONA_507','SOURCE_PRIVATE_508','AA_DIARY_ONLY_509'];
const hits=obj=>markers.filter(m=>JSON.stringify(obj??'').includes(m));
const tool=(name,args)=>['<<<[TOOL_REQUEST]>>>',...Object.entries({tool_name:name,...args}).map(([k,v])=>k+':「始」'+v+'「末」,'),'<<<[END_TOOL_REQUEST]>>>'].join('\n');
test('F05 native delegated TopicMemo, signed-in trajectory readers, revocation, original result after restart',async t=>{
 assert.ok(process.env.VCP_TEST_SERVER);
 const dir=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'aa-synthetic-'));
 process.env.AA_NATIVE_STATE_DIR=dir;
 const p=await localProvider(t),{chat,pluginManager:pm}=host(p);
 const basePath=BOX+'/Plugin/ToolCallRecordQuery';
 pm.plugins.set('ToolCallRecordQuery',{...JSON.parse(await fs.readFile(basePath+'/plugin-manifest.json.block')),basePath});
 const diaryDir=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'f05-diary-'));
 await fs.mkdir(path.join(diaryDir,'Harbor'));
 await fs.writeFile(path.join(diaryDir,'Harbor','entry.txt'),markers[6]);
 const processor=new (require(BOX+'/Plugin/RAGDiaryPlugin/DirectDiaryTextProcessor'))();
 processor.setDailyNoteRootPath(diaryDir);
 const note=()=>processor.processContent('{{Harbor日记本}}');
 const native=require(BOX+'/modules/requestExecutionContext');
 const readers=[];
 pm.plugins.set('F05Read',{name:'F05Read',pluginType:'hybridservice',communication:{protocol:'direct'}});
 pm.serviceModules.set('F05Read',{module:{async processToolCall(){
  readers.push(native.currentCoreNativeAuthority().agentId);
  return await note();
 }}});
 const child='child-test', name='Delegate';
 await fs.writeFile(path.join(dir,'config.json'),JSON.stringify({delegationMaxRounds:2,delegationTimeout:60000,
 agents:[{baseName:'FIVE',chineseName:name,modelId:child,systemPrompt:'DELEGATE_PERSONA_507'}]}));
 const assistant=require(BOX+'/Plugin/AgentAssistant/AgentAssistant');
 pm.plugins.set('AgentAssistant',{name:'AgentAssistant',pluginType:'hybridservice',communication:{protocol:'direct'}});
 pm.serviceModules.set('AgentAssistant',{module:assistant});
 const f=await coreFixture(t,chat,{continuity:true});
 assistant.initialize({PORT:new URL(f.endpoint).port,Key:'fixture-only'},{});
 t.after(()=>assistant.shutdown());
 const permit=async on=>fs.writeFile(path.join(f.directory,'native-capability-grants.json'),JSON.stringify({
  version:2,workspace:f.workspace,agents:{fixture:{TopicMemo:['fixture']},'aa:FIVE':{TopicMemo:on?['separate']:[],diaries:on?['Harbor']:[]}}
 }),{mode:0o600});
 await permit(true);
 const parent=await f.define({config:{name:'Caller',model:'test',systemPrompt:'synthetic',streamOutput:false}}),other=await f.define({ownerId:'separate'});
 for(const [topic,txt] of [[parent,markers[3]],[other,markers[0]]]){
  f.core.store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,topic.key,'execute'));
  f.core.store.insertMessage({key:topic.key,id:randomUUID(),role:'user',content:txt});
 }
 const phone=await f.mobile(['read','execute']);
 const fork=await phone.call('/core/personal/topic-creation',{name:'fork',requestId:randomUUID(),sourceKey:parent.key,branchFrom:{messageId:f.core.store.compactionHistory(parent.key)[0].id,revision:1}});
 const route='/core/personal/'+fork.key;
 const grant=()=>f.pair('desktop',['read','execute','config']);
 const A=await grant(),B=await grant(),C=await grant();
 const owner=(g,on)=>{
  const db=f.core.store.db, row=f.core.remote.sessions.sessionForToken(g.token);
  const scopes=JSON.parse(db.prepare('select scopes from mobile_sessions where id=?').get(row.id).scopes).filter(s=>!s.startsWith('core-owner:'));
  if(on)scopes.push('core-owner:personal:42');
  db.prepare('update mobile_sessions set scopes=? where id=?').run(JSON.stringify(scopes),row.id);
 };
 const req=async(g,url,body,expected=200)=>{
   const res=await f.request(url.replace('/core/','/core/api/'),{headers:{authorization:'Bearer '+g.token,'x-vcp-core-storage-id':f.core.store.storageId},body});
   assert.equal(res.status,expected,url+' actual '+res.status);
   return res.json();
 };
 const trace=async(g,url=route)=> (await req(g,url+'/model-trajectory')).records;
 const answer=(res,content)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
 let childCalls=0,caller=0;
 const read=tool('TopicMemo',{command:'GetTopicContent',maid:'separate',topic_id:'default'});
 p.setReply((body,res)=>{
  if(body.model===child)return answer(res,++childCalls===1?read:childCalls===2?tool('F05Read',{command:'read'}):'[[Flowlock::Complete]]\n'+markers[1]);
  if(++caller===1)return answer(res,tool('AgentAssistant',{agent_name:name,task_delegation:'true',prompt:markers[2]}));
  return answer(res,'parent acknowledged');
 });
 const send=async text=>{const w=await req(A,route+'/send',{text,requestId:randomUUID()},202);
  await wait(()=>['completed','review_required','failed'].includes(f.core.store.work(w.id)?.status),'owner Work');return w.id;};
 const id=await send(markers[5]);
 const work=async g=>(await req(g,route+'/works')).works.find(w=>w.id===id);
 await wait(async()=>['completed','failed','unknown'].includes((await work(C))?.tasks[0]?.state),'child archive');
 const task=(await work(C)).tasks[0], base=route+'/works/'+id+'/tasks/'+task.id;
 t.diagnostic(JSON.stringify({task:task.state,parent:f.core.store.work(id).status,provider:p.calls.map(x=>[x.model,hits(x)])}));
 assert.equal(task.state,'completed');
 const seen=async(label,g)=>{
   const records=await trace(g), delegated=records.filter(x=>x.source?.kind==='agentAssistant');
   const facts={label,all:records.length,child:delegated.length,marks:hits(delegated),nonAA:hits(records.filter(x=>!delegated.includes(x)))};
   t.diagnostic(JSON.stringify(facts));return facts;
 };
 const inspect=async stage=>{
   const facts={stage};
   const db=f.core.store.db;
   for(const {name} of db.prepare("select name from sqlite_master where type='table'").all()){
     if(!/^[a-zA-Z0-9_]+$/.test(name))continue;
     const matched=db.prepare('select * from "'+name+'"').all().filter(r=>Object.values(r).some(v=>typeof v==='string'&&v.includes(markers[6])));
     if(matched.length)t.diagnostic('diary present in Core '+name+' rows '+matched.length);
   }
   for(const [label,obj] of Object.entries({history:await req(C,route+'/messages'),source:await req(C,parent.route+'/messages'),work:await work(C),report:await req(C,base),phoneReport:await phone.call(base),direct:f.core.store.cdsHistory(fork.key),attempts:f.core.store.db.prepare('select * from core_aa_attempts where task_id=?').all(task.id),incoming:f.core.store.db.prepare('select * from work_invocations where work_id=?').all(id)})){
    facts[label]=hits(obj);
   }
   t.diagnostic(JSON.stringify(facts));
   assert.ok(Object.values(facts).every(r=>!r.includes(markers[6])));
   assert.ok(facts.report.includes(markers[1]));
   for(const k of ['history','source','work','report','phoneReport','direct','incoming','attempts'])assert.ok(!facts[k].includes(markers[0]),k);
   await req(C,parent.route+'/works/'+id+'/tasks/'+task.id,undefined,404);
   await phone.call(route+'/model-trajectory',undefined,403);
   assert.deepEqual(await trace(A,parent.route),[]);
   assert.deepEqual(await trace(A,other.route),[]);
   assert.deepEqual(await trace(C),[]);
 };
 await inspect('initial');
 const context=require(BOX+'/modules/finalContextStore');
 t.diagnostic(JSON.stringify({snapshots:context.listFinalContexts().map(r=>hits(context.getFinalContextById(r.id)))}));
 const own=await seen('sender',A);
 assert.deepEqual(readers,['aa:FIVE']);
 assert.ok(own.marks.includes(markers[0]));
 assert.ok(own.marks.includes(markers[6]));
 assert.ok(!own.nonAA.includes(markers[6]));
 assert.ok(!hits(p.calls.filter(c=>c.model!==child)).includes(markers[6]));
 assert.ok(!own.nonAA.includes(markers[0]));
 const observerHistory=await req(C,other.route+'/messages');
 t.diagnostic(JSON.stringify({sameWorkspaceReaderOtherFormalTopic:hits(observerHistory)}));
 const sibling=await f.mobile(['read']);
 await sibling.call(route+'/model-trajectory',undefined,403);
 const siblingReceipt=await sibling.call(base);
 assert.deepEqual(hits(siblingReceipt),[markers[1]]);
 await sibling.call(base+'/stop',{},403);

 owner(B,true); const before=await seen('peer-only-owner',B);
 owner(A,true); const shared=await seen('two-owners',B);
 owner(B,false);assert.deepEqual(await trace(B),[]);
 owner(B,true);owner(A,false);assert.deepEqual(await trace(B),[]);
 owner(A,true);
 const records=new (require(BOX+'/node_modules/better-sqlite3'))(BOX+'/config/tool-call-records.sqlite3',{readonly:true});
 const secret=records.prepare("select * from tool_call_records where tool_name='F05Read'").all();
 t.diagnostic(JSON.stringify({diaryLog:secret.map(hits)}));
 const log=records.prepare("select * from tool_call_records where tool_name='TopicMemo'").all();
 records.close();
 t.diagnostic(JSON.stringify({childRecord:log.map(hits),childRecordLinked:log.map(row=>!!f.core.store.db.prepare('select 1 from work_invocations where record_id=?').get(row.id))}));
 const files=await fs.readdir(dir,{recursive:true,withFileTypes:true});
 for(const file of files.filter(f=>f.isFile()&&/\.(md|json|jsonl)$/.test(f.name))){
   const flags=hits(await fs.readFile(path.join(file.parentPath,file.name),'utf8'));
   if(flags.length)t.diagnostic(JSON.stringify({AAfile:file.name.endsWith('.md')?'archive':file.name.split('.').pop(),marks:flags}));
 }
 const {createWorkAuthority}=require(BOX+'/core/nativeCapabilityGrants');
 const checkScope=async(agent,allowed)=>{
   const role=agent==='fixture'?{kind:'owner'}:{kind:'aa',name};
   const grant=createWorkAuthority(f.core.readNativeGrants,'personal',agent,()=>{},role);
   const canRead=grant.allows('TopicMemo','separate');
   const actualNote=await native.runCoreTurn({workId:'f05-note',signal:AbortSignal.timeout(5000),fence(){},coreNativeAuthority:grant},note);
   t.diagnostic(JSON.stringify({agent,allowed,diary:hits(actualNote)}));
   assert.equal(hits(actualNote).includes(markers[6]),allowed);
   const actor=f.core.liveActor('desktop:'+A.deviceId,'read');
   const lookup=()=>native.runCoreTurn({workId:'probe',coreNativeAuthority:grant,signal:AbortSignal.timeout(5000),fence(){}},
      ()=>f.core.memoryTool({...f.core.topic(actor,'personal',fork.key,'read'),actor},'TopicMemo',
        {command:'GetTopicContent',maid:'separate',topic_id:'default'},{}));
   if(allowed)assert.ok(hits(await lookup()).includes(markers[0]));
   else await assert.rejects(lookup(),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
   t.diagnostic(JSON.stringify({agent,canRead,via:'Core.memoryTool'}));assert.equal(canRead,allowed);
 };
 await checkScope('fixture',false);await checkScope('aa:FIVE',true);
 const oldCount=p.calls.length;
 await permit(false);await f.restart();
 await checkScope('aa:FIVE',false);await inspect('restart-child-grant-revoked');
 const re=await seen('restart-peer',B);
 assert.equal(p.calls.length,oldCount);
 owner(B,false);assert.deepEqual(await trace(B),[]);
 await f.restart();
 assert.deepEqual(await trace(B),[]);
 const historical=await seen('restart-sender',A);
 assert.deepEqual(historical.marks,own.marks);
 owner(A,false);assert.deepEqual((await seen('sender-no-owner',A)).marks,own.marks);
 f.core.store.db.prepare('update mobile_sessions set expires=0 where id=?').run(C.deviceId);
 await req(C,route+'/model-trajectory',undefined,401);
 await req(C,base,undefined,401);
 assert.ok(!hits(await req(B,base)).includes(markers[0]));

 const gates=[];
 const original=native.authorizeToolRecords;
 t.mock.method(native,'authorizeToolRecords',function(ids){
   try{return original.call(this,ids)}
   catch(e){gates.push({child:ids.includes(log[0].id)||ids.includes(secret[0].id),code:e.code});throw e}
 });
 const probe=async (payload,label)=>{
   const off=p.calls.length;
   p.setReply((body,res)=>answer(res,p.calls.length===off+1?payload:'complete'));
   const wid=await send('scope probe');
   const rows=f.core.store.db.prepare('select plugin_name,status,error_code from work_invocations where work_id=?').all(wid);
   t.diagnostic(JSON.stringify({label,rows,gates,repliedDenied:JSON.stringify(p.calls.slice(off)).includes('CORE_NATIVE_CAPABILITY_DENIED'),marks:hits(p.calls.slice(off))}));
   assert.ok(!hits(p.calls.slice(off)).includes(markers[0]));
   assert.ok(!hits(p.calls.slice(off)).includes(markers[6]));
   if(label.includes('Query')){
      assert.equal(rows.length,0);
      assert.ok(gates.at(-1)?.child&&gates.at(-1).code==='CORE_NATIVE_CAPABILITY_DENIED');
   }else assert.equal(rows[0]?.error_code,'CORE_NATIVE_CAPABILITY_DENIED');
 };
 await probe(read,'caller TopicMemo');
 assert.equal(log.length,1);await probe(tool('ToolCallRecordQuery',{mode:'detail',id:log[0].id}),'caller ToolCallRecordQuery');
 assert.ok(hits(p.calls.filter(c=>c.model===child)).includes(markers[0]));
 assert.ok(!hits(p.calls.filter(c=>c.model!==child)).includes(markers[0]));
 assert.equal(before.all,0);assert.ok(own.child>=2);assert.deepEqual(shared.marks,own.marks);assert.deepEqual(re.marks,own.marks);
 assert.equal(secret.length,1);
 await probe(tool('ToolCallRecordQuery',{mode:'detail',id:secret[0].id}),'caller diary Query');
 assert.equal(childCalls,3);
 // Explicit new delegation, same target and same prompt, after removal of its reads.
 const off=p.calls.length;
 let secondSteps=0,parentSteps=0;
 p.setReply((body,res)=>{
    if(body.model===child)return answer(res,++secondSteps===1?read:secondSteps===2?tool('F05Read',{command:'read'}):'[[Flowlock::Complete]]\nSECOND_PUBLIC_510');
    return answer(res,++parentSteps===1?tool('AgentAssistant',{agent_name:name,task_delegation:'true',prompt:markers[2]}):'acknowledged');
 });
 const secondId=await send(markers[5]);
 assert.notEqual(secondId,id);
 const newWork=async()=> (await req(B,route+'/works')).works.find(w=>w.id===secondId);
 await wait(async()=>['completed','unknown','failed'].includes((await newWork())?.tasks[0]?.state),'new child');
 const secondTask=(await newWork()).tasks[0];
 const childPackets=p.calls.slice(off).filter(c=>c.model===child);
 const trajectory=await trace(A);
 const group=wid=>trajectory.filter(x=>x.source?.workId===wid&&x.source?.kind==='agentAssistant');
 const currentReport=await req(B,route+'/works/'+secondId+'/tasks/'+secondTask.id);
 t.diagnostic(JSON.stringify({phase:'new delegated request after revocation',newTask:task.id!==secondTask.id,status:secondTask.state,realReaders:readers,
   resultPackets:childPackets.map(x=>hits(x)),denied:JSON.stringify(childPackets).includes('CORE_NATIVE_CAPABILITY_DENIED'),
   oldTrace:hits(group(id)),newTrace:hits(group(secondId)),report:currentReport.content}));
 assert.notEqual(task.id,secondTask.id);
 assert.equal(secondSteps,3);
 assert.deepEqual(readers,['aa:FIVE','aa:FIVE']);
 assert.equal(secondTask.state,'completed');
 assert.match(JSON.stringify(childPackets),/CORE_NATIVE_CAPABILITY_DENIED/);
 assert.match(currentReport.content,/SECOND_PUBLIC_510/);
 assert.equal(group(secondId).length,3);
 for(const k of [markers[0],markers[6]]){
   assert.ok(!hits(childPackets).includes(k));assert.ok(!hits(group(secondId)).includes(k));assert.ok(hits(group(id)).includes(k));
 }
 assert.deepEqual(hits(await req(B,base)),[markers[1]]);
 f.core.store.db.prepare('update mobile_sessions set expires=0 where id=?').run(A.deviceId);
 await req(A,route+'/model-trajectory',undefined,401);
 owner(B,true);assert.deepEqual(await trace(B),[]);
});
