'use strict';
const fs=require('node:fs'),p=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const b=process.argv[2],s=p.join(b,'core-probe-v2/apps/server'),aaDir=p.join(s,'Plugin/AgentAssistant');
const txt=JSON.stringify,wait=ms=>new Promise(a=>setTimeout(a,ms));
const prompt='KERR_SHARED_PERSONA_FIXTURE. Work on the isolated engineering test.';
const editedPrompt='KERR_EDITED_NATIVE_PERSONA_FIXTURE. Use the newer isolated instruction.';
const parentModel='parent-kerr-fixture',childModel='child-kerr-fixture',scope='Kerr fixture diary';
let pm,core,provider,api,closed=false,peak=0,parentCalls=0,active=0,callbackCalls=0,errors=[];
let rejectedChildFc = false;
const seen=[],auths=[],holds=new Map(),steps={};
function put(f,v){fs.mkdirSync(p.dirname(f),{recursive:true,mode:0o700});fs.writeFileSync(f,v,{mode:0o600,flag:'wx'})}
function hold(l){let release;const promise=new Promise(a=>release=a);holds.set(l,{release,promise});return release}
function marker(l){return 'SELF_DELEGATE_'+l+'_END'}
function command(l){return ['<<<[TOOL_REQUEST]>>>','tool_name:「始」AgentAssistant「末」,','agent_name:「始」Kerr「末」,','task_delegation:「始」true「末」,','prompt:「始」'+marker(l)+'「末」,','<<<[END_TOOL_REQUEST]>>>'].join('\n')}
function sys(body){return (body.messages||[]).filter(m=>m.role==='system').map(m=>typeof m.content==='string'?m.content:txt(m.content)).join('\n')}
function assertPersona(body,expected){const text=sys(body);assert(text.includes(expected));assert(!text.includes(expected===prompt?editedPrompt:prompt))}
function answer(res,model,content){res.writeHead(200,{'content-type':'application/json'});res.end(txt({model,choices:[{message:{role:'assistant',content},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}))}
async function until(fn,ms=15000){const end=Date.now()+ms;while(Date.now()<end){const x=await fn();if(x)return x;await wait(35)}throw Error('WAIT_TIMEOUT')}
async function check(name,fn){const x=await fn();steps[name]={status:'PASS',...x};console.log('CORE_SHADOW_CHECK '+txt({step:name,...steps[name]}))}
(async()=>{
 const A=hold('A'),B=hold('B');
 provider=http.createServer(async(req,res)=>{try{
  let chunks=[];for await(const c of req)chunks.push(c);const x=JSON.parse(Buffer.concat(chunks).toString()||'{}');
  if(req.url.startsWith('/plugin-callback/')){callbackCalls++;return res.end('{}')}
  assert.equal(req.url,'/v1/chat/completions');
  if(x.model===parentModel){
   parentCalls++;
   assert.equal(x.tools, undefined);
   assertPersona(x,parentCalls<=2?prompt:editedPrompt);
   return answer(res,x.model,parentCalls===1?['A','B','C'].map(command).join('\n'):parentCalls===3?['D','E'].map(command).join('\n'):'CORE_PARENT_COMPLETE');
  }
  assert.equal(x.model,childModel);
  assert.equal(x.tools[0].function.name,'vcptools');
  assert.equal(x.tools[0].function.description,'Fixture native AA tools');
  const first=(x.messages||[]).find(m=>m.role==='user');const firstText=typeof first.content==='string'?first.content:txt(first.content);
  const label=['A','B','C','D','E'].find(l=>firstText.includes(marker(l)));assert(label);
  const expected=['A','B','C'].includes(label)?prompt:editedPrompt;
  assertPersona(x,expected);assert(['A','B','C','D','E'].every(l=>l===label||!txt(x.messages).includes(marker(l))));
  if(label==='A' && !rejectedChildFc) {
   rejectedChildFc=true;
   res.writeHead(200,{'content-type':'application/json'});
   return res.end(txt({ model:x.model,choices:[{ finish_reason:'tool_calls',message:{role:'assistant',
    tool_calls:[{id:'bad-fc',type:'function',function:{name:'vcptools',arguments:'{}'}}]}}]}));
  }
  if(label==='A' && !seen.some(row=>row.label==='A')) assert.match(txt(x.messages), /本批未执行/);
  const n=seen.filter(y=>y.label===label).length+1;seen.push({label,n,persona:expected===prompt?'original':'edited'});
  active++;peak=Math.max(peak,active);
  try{if(n===1&&holds.has(label))await holds.get(label).promise}finally{active--}
  return answer(res,x.model,n===1?'[[Flowlock::Start]]\n[[Flowlock::NextHeartbeat::1]]\nHISTORY_'+label:'[[Flowlock::Complete]]\nCORE_RESULT_'+label);
 }catch(e){errors.push(e.message);res.statusCode=500;res.end('{}')}});
 await new Promise(a=>provider.listen(0,'127.0.0.1',a));const url='http://127.0.0.1:'+provider.address().port;
 Object.assign(process.env,{PROJECT_BASE_PATH:s,API_URL:url,API_Key:'fixture-only',Key:'fixture-only',PORT:String(provider.address().port),VCP_CORE_DELEGATION_AGENTS:'["Kerr"]',VCP_AA_DELEGATION_CONCURRENCY:'2'});
 put(p.join(s,'Agent/Kerr.txt'),prompt);
 fs.writeFileSync(p.join(s,'agent_map.json'),txt({Kerr:'Kerr.txt'}));
 put(p.join(aaDir,'config.json'),txt({delegationMaxRounds:2,delegationTimeout:45000,nativeFcEnabled:true,nativeFcDescription:'Fixture native AA tools',agents:[{baseName:'Kerr',chineseName:'Kerr',modelId:childModel,systemPrompt:'{{Kerr}}',temperature:.4}]}));
 fs.renameSync(p.join(aaDir,'plugin-manifest.json.block'),p.join(aaDir,'plugin-manifest.json'));
 const mgr=require(p.join(s,'modules/agentManager'));mgr.setAgentDir(p.join(s,'Agent'));await mgr.initialize(false);
 pm=require(p.join(s,'Plugin'));pm.setProjectBasePath(s);await pm.loadPlugins();assert.equal(pm.plugins.size,1);
 const Chat=require(p.join(s,'modules/chatCompletionHandler')),express=require(p.join(s,'node_modules/express')),native=require(p.join(s,'modules/requestExecutionContext')),{startCoreHost}=require(p.join(s,'core/host')),{localTopicKey}=require(p.join(s,'core/localWorkspace'));
 const chat=new Chat({apiUrl:url,apiKey:'fixture-only',pluginManager:pm,webSocketServer:{broadcast(){},cancelVcpLogApprovalCache(){},formatDistributedServerListForPrompt(){return ''}},activeRequests:new Map(),writeDebugLog:async()=>{},apiRetries:1,apiRetryDelay:1,maxVCPLoopStream:5,maxVCPLoopNonStream:5,modelRedirectHandler:{redirectModelForBackend:m=>m},detectors:[],superDetectors:[],cachedEmojiLists:new Map(),enableRoleDivider:false,VCPToolCode:false});
 const execute=chat.executeTurn.bind(chat);chat.executeTurn=(packet,sink)=>{
  const a=native.currentCoreNativeAuthority();
  assert(a&&['Kerr','aa:Kerr'].includes(a.agentId));
  const newer=a.agentId==='Kerr'?parentCalls>=2:['D','E'].some(label=>txt(packet.body.messages).includes(marker(label)));
  assert.equal(native.agentPrompt('Kerr'),newer?editedPrompt:prompt);
  auths.push({id:a.agentId,allowed:a.allows('diaries',scope),other:a.allows('diaries','outside',{track:false}),history:a.allows('TopicMemo','Kerr',{track:false})});
  return execute(packet,sink);
 };
 const app=express();app.use(express.json());const dir=p.join(b,'core-probe-v2/core'),key='fixture-core-key';
 core=startCoreHost({app,chat,listenHost:'127.0.0.1',serverKey:key,env:{VCP_CORE_DATA_DIR:dir}});core.local.delegationAgents.add('Kerr');
 put(p.join(dir,'native-capability-grants.json'),txt({version:2,workspace:'personal',agents:{Kerr:{diaries:[scope]}},diaryBindings:[{ownerId:'Kerr',aaBaseName:'Kerr',aaName:'Kerr',agentAlias:'Kerr'}]}));
 const config={name:'Kerr',model:parentModel,systemPrompt:'{{Kerr}}',streamOutput:false};
 await core.local.defineAgent('Kerr',{config},()=>{});
 const topic=localTopicKey('agent','Kerr','default');await core.local.define(topic,{ownerType:'agent',ownerId:'Kerr',topicId:'default',name:'Self delegate fixture',config},v=>core.supportsGroup(v));
 api=app.listen(0,'127.0.0.1');await new Promise(a=>api.once('listening',a));
 const endpoint='http://127.0.0.1:'+api.address().port+'/api/core/personal/'+topic;
 async function req(route,body,code=200){const r=await fetch(endpoint+route,{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json'},...(body===undefined?{}:{body:txt(body)})});const data=await r.json();assert.equal(r.status,code,txt(data).slice(0,280));return data}
 const work=await req('/send',{requestId:'self-clone-parent',text:'Delegate isolated task A, B and C.'},202);
 const workId=work.workId,route='/works/'+workId;
 const assistant=pm.serviceModules.get('AgentAssistant').module;
 let tasks,ids;
 await check('actual_core_self_delegate_two_concurrent_tasks',async()=>{
  await until(()=>seen.some(x=>x.label==='A')&&seen.some(x=>x.label==='B'));
  await until(async()=>{tasks=(await req(route+'/tasks')).tasks;return tasks.length===3&&tasks.some(x=>x.state==='waiting')});
  const nativeTasks=assistant.listDelegations().active;
  ids=Object.fromEntries(['A','B','C'].map(l=>[l,nativeTasks.find(x=>x.taskPromptPreview.includes(marker(l)))?.id]));
  assert(Object.values(ids).every(Boolean));assert.equal(new Set(Object.values(ids)).size,3);
  assert.equal(seen.filter(x=>x.label==='C').length,0);assert.equal(peak,2);
  await until(()=>core.store.work(workId).status==='completed');
  return {parentWork:'completed',nativeTasks:3,peakSameKerrRequests:peak,thirdQueued:true,oneLogicalIdentity:true};
 });
 await check('core_task_scoped_stop_and_ledger_isolation',async()=>{
  const stop=await req(route+'/tasks/'+ids.C+'/stop',{});assert(['cancelling','cancelled'].includes(stop.state));
  await until(async()=>{const t=(await req(route+'/tasks')).tasks.find(x=>x.id===ids.C);return t?.state==='cancelled'});
  assert.equal(seen.filter(x=>x.label==='C').length,0);
  assert.equal(assistant.getDelegationDetail(ids.A).status,'running');assert.equal(assistant.getDelegationDetail(ids.B).status,'running');
  // Edit only the synthetic persona while both accepted tasks are held.
  fs.writeFileSync(p.join(s,'Agent/Kerr.txt'),editedPrompt);
  await until(async()=>await mgr.getAgentPrompt('Kerr')===editedPrompt);
  A();B();
  const final=await until(async()=>{const t=(await req(route+'/tasks')).tasks;return t.filter(x=>x.state==='completed').length===2&&t});
  for(const l of ['A','B']){
   const t=final.find(x=>x.id===ids[l]);assert.equal(t.state,'completed');
   const proof=await req(route+'/tasks/'+ids[l]);assert(proof.content.includes('CORE_RESULT_'+l));assert(!proof.content.includes('CORE_RESULT_'+(l==='A'?'B':'A')));
   assert.equal(core.store.db.prepare("select count(*) n from core_aa_attempts where task_id=? and state='settled'").get(ids[l]).n,2);
  }
  const c=await req(route+'/tasks/'+ids.C);assert.equal(c.state,'cancelled');
  assert.equal(core.store.db.prepare('select count(*) n from core_aa_attempts where task_id=?').get(ids.C).n,0);
  assert.equal(core.store.db.prepare('select count(*) n from core_aa_tasks where work_id=?').get(workId).n,3);
  assert.equal(core.store.db.prepare("select count(*) n from work_invocations where work_id=? and plugin_name='AgentAssistant' and status='returned'").get(workId).n,3);
  assert.equal(callbackCalls,0);
  assert(auths.every(a=>a.allowed&&!a.other&&a.history===(a.id==='Kerr')));
  assert(seen.filter(x=>['A','B'].includes(x.label)).every(x=>x.persona==='original'));
  assert.equal(errors.length,0);
  return {cancelledQueuedNoChildAttempt:true,twoCompletedTwoRoundLedgers:true,oneCancelledVerifiedArchive:true,parentToolReceipts:3,coreUsesNativeArchiveNotCallbacks:true,sharedDiaryScopeRetained:true,implicitHistoryIsolationRetained:true,nativePersonaHotEditObserved:true,acceptedTasksRetainedOriginalPersona:true};
 });
 await check('inflight_stop_preserves_unknown_outcome_and_sibling',async()=>{
  const d=hold('D'),e=hold('E');
  const next=await req('/send',{requestId:'self-clone-inflight',text:'Delegate isolated task D and E.'},202);
  const nextRoute='/works/'+next.workId;
  await until(()=>seen.some(x=>x.label==='D')&&seen.some(x=>x.label==='E'));
  await until(()=>core.store.work(next.workId).status==='completed');
  const running=assistant.listDelegations().active;
  const did=running.find(x=>x.taskPromptPreview.includes(marker('D')))?.id,eid=running.find(x=>x.taskPromptPreview.includes(marker('E')))?.id;
  assert(did&&eid&&did!==eid);
  await req(nextRoute+'/tasks/'+did+'/stop',{});
  await until(async()=>{const row=(await req(nextRoute+'/tasks')).tasks.find(x=>x.id===did);return row?.state==='unknown'});
  assert.equal(core.store.db.prepare("select count(*) n from core_aa_attempts where task_id=? and state='dispatched'").get(did).n,1);
  assert.equal(assistant.getDelegationDetail(eid).status,'running');
  const archive=p.join(s,'file/document/AgentTask');
  assert(!fs.existsSync(p.join(archive,'Kerr_'+did+'.md'))&&!fs.existsSync(p.join(archive,did+'.native.json')));
  d();e();
  await until(async()=>{const rows=(await req(nextRoute+'/tasks')).tasks;return rows.find(x=>x.id===eid)?.state==='completed'&&rows.find(x=>x.id===did)?.state==='unknown'});
  assert.equal(seen.filter(x=>x.label==='D').length,1);
  assert.equal(seen.filter(x=>x.label==='E').length,2);
  assert(seen.filter(x=>['D','E'].includes(x.label)).every(x=>x.persona==='edited'));
  assert(auths.every(a=>a.allowed&&!a.other&&a.history===(a.id==='Kerr')));
  assert.equal(core.store.db.prepare("select count(*) n from core_aa_attempts where task_id=? and state='settled'").get(eid).n,2);
  assert.equal(callbackCalls,0);assert.equal(errors.length,0);
  return {inflightUnknownRetained:true,noFalseTerminalArchive:true,noReplay:true,siblingCompleted:true,newWorkAndTasksUseEditedPersona:true,stableDiaryScopeRetained:true};
 });
 const out={status:'PASS',steps,peakSameKerrRequests:peak,childModelRounds:seen.length,parentModelCalls:parentCalls,privateDataUsed:false,externalRequests:0,callbackCalls};
 put(p.join(b,'receipts/core-self-delegation-v2.json'),txt(out)+'\n');console.log('CORE_SHADOW_RECEIPT '+txt(out));
})().catch(e=>{console.error('CORE_SHADOW_FAILURE',e.stack);process.exitCode=1}).finally(async()=>{
 for(const h of holds.values())h.release();
 try{if(core)await core.close();if(api){api.closeAllConnections();await new Promise(a=>api.close(a))}if(pm)await pm.shutdownAllPlugins();if(provider){provider.closeAllConnections();await new Promise(a=>provider.close(a))}closed=true}catch(e){console.error('CORE_SHADOW_SHUTDOWN_FAILURE',e.name)}
 console.log('CORE_SHADOW_SHUTDOWN '+txt({closed,remainingHandles:process._getActiveHandles().map(x=>x.constructor?.name)}));
 process.exit(closed&&Object.keys(steps).length===3&&!process.exitCode?0:1);
});
