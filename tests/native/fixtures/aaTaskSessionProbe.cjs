'use strict';
const fs=require('node:fs'),p=require('node:path'),http=require('node:http'),assert=require('node:assert/strict');
const b=process.argv[2],variant=process.argv[3],limit=Number(process.argv[4]),s=p.join(b,variant,'apps/server'),aaDir=p.join(s,'Plugin/AgentAssistant');
const sleep=ms=>new Promise(a=>setTimeout(a,ms)),txt=JSON.stringify,now=()=>Date.now();
const labels=['A','B','C','D','E','F','G','H','I','J','K','L','M','N'];
const calls=[],callbacks=[],checks={},holds=new Map(),active=new Map(),seen=new Map();
let peakKerr=0,peakTotal=0,aa,server,closed=false,unexpected=[];
function put(f,o){fs.writeFileSync(f,txt(o)+'\n',{flag:'wx',mode:0o600})}
function log(n,x){console.log('AA_RESEARCH '+txt({variant,limit,step:n,...x}))}
async function until(f,ms=9000){const end=now()+ms;while(now()<end){const x=await f();if(x)return x;await sleep(20)}throw Error('WAIT_TIMEOUT')}
async function check(n,f){const x=await f();checks[n]={status:'PASS',...x};log(n,checks[n])}
function marker(label){return 'FIXTURE_TASK_'+label+'_END'}
function historyMarker(label){return 'HISTORY_ONLY_'+label+'_END'}
function text(m){return typeof m?.content==='string'?m.content:Array.isArray(m?.content)?m.content.filter(x=>x.type==='text').map(x=>x.text).join('\n'):''}
function terminal(id){return ['completed','failed','cancelled','stopped'].includes(aa.getDelegationDetail(id)?.status)}
function state(id){return aa.getDelegationDetail(id)?.status}
async function start(label,agent='Kerr'){
 const r=await aa.processToolCall({agent_name:agent,prompt:marker(label),task_delegation:'true',maid:'Kerr'});
 const m=txt(r).match(/aa-delegation-\d+-[a-f0-9]{8}/);assert(m,'no accepted task ID');
 return m[0];
}
function hold(label){let release;const promise=new Promise(a=>release=a);holds.set(label,{promise,release});return release}
function count(label){return calls.filter(x=>x.label===label).length}
function ensureNotRun(label){assert.equal(count(label),0)}
function response(label,n){
 if(label==='A'||label==='B'||label==='H')return n===1?'[[Flowlock::Start]]\n'+historyMarker(label)+'\n[[Flowlock::NextHeartbeat::1]]\n[[Flowlock::NextPrompt]]NEXT_ONLY_'+label+'[[/Flowlock::NextPrompt]]':'[[Flowlock::Complete]]\nREPORT_'+label;
 if(label==='F')return '[[Flowlock::Fail]]\nREPORT_F';
 if(label==='G')return '[[Flowlock::Stop]]\nREPORT_G';
 if(label==='I')return '[[Flowlock::Start]]\n[[Flowlock::NextHeartbeat::1]]\nROUND_LIMIT_I';
 return '[[Flowlock::Complete]]\nREPORT_'+label;
}
(async()=>{
 const cfg={delegationMaxRounds:2,delegationTimeout:20000,agents:[{baseName:'Kerr',chineseName:'Kerr',modelId:'fixture-kerr',systemPrompt:'Synthetic engineering Kerr.',temperature:.4},{baseName:'Other',chineseName:'Other',modelId:'fixture-other',systemPrompt:'Synthetic Other.'}]};
 put(p.join(aaDir,'config.json'),cfg);
 server=http.createServer(async(req,res)=>{
  let chunks=[];for await(const c of req)chunks.push(c);
  try{
   const packet=JSON.parse(Buffer.concat(chunks).toString()||'{}');
   assert.equal(req.url,'/v1/chat/completions');
   const user=text(packet.messages.find(m=>m.role==='user')), label=labels.find(l=>user.includes(marker(l)));assert(label,'unknown request');
   const n=(seen.get(label)||0)+1;seen.set(label,n);
   const all=packet.messages.map(text).join('\n');
   assert(labels.every(l=>l===label||(!all.includes(marker(l))&&!all.includes(historyMarker(l))&&!all.includes('NEXT_ONLY_'+l))),'cross-task context');
   if(n>1&&(label==='A'||label==='B'||label==='H')){
    assert(all.includes(historyMarker(label)));assert(all.includes('NEXT_ONLY_'+label));
   }
   const model=packet.model;const call={label,n,model,started:now(),ended:null};calls.push(call);
   active.set(label,model);peakTotal=Math.max(peakTotal,active.size);peakKerr=Math.max(peakKerr,[...active.values()].filter(x=>x==='fixture-kerr').length);
   if(n===1&&holds.has(label))await holds.get(label).promise;
   call.ended=now();active.delete(label);
   res.writeHead(200,{'content-type':'application/json'});return res.end(txt({model,choices:[{message:{role:'assistant',content:response(label,n)},finish_reason:'stop'}]}));
  }catch(e){unexpected.push(e.message);res.writeHead(500);res.end('{}')}
 });
 await new Promise(a=>server.listen(0,'127.0.0.1',a));
 const { asyncResultsRoot, publishPluginResult } = require(p.join(s, 'modules/asyncResultStore'));
 aa=require(p.join(aaDir,'AgentAssistant.js'));
 aa.initialize({PORT:String(server.address().port),Key:'fixture-only'}, {
  vcpLogFunctions:{pushVcpInfo(){}},
  async publishResult(id, packet) {
   const result = await publishPluginResult(asyncResultsRoot(s), {}, 'AgentAssistant', id, packet);
   if (result === 'published') callbacks.push({id,status:packet.status,report:packet.message});
   return result;
  }
 });
 const ids={};
 await check('bounded_admission_and_cross_agent_independence',async()=>{
  const a=hold('A'),bb=hold('B'),c=hold('C'),e=hold('E');
  ids.A=await start('A');await until(()=>count('A')===1);
  ids.B=await start('B');await until(()=>limit===1?state(ids.B)==='waiting':count('B')===1);
  ids.C=await start('C');await until(()=>state(ids.C)==='waiting');
  ids.E=await start('E','Other');await until(()=>count('E')===1);
  assert.equal(count('B'),limit===1?0:1);ensureNotRun('C');assert.equal(peakKerr,limit);
  assert.equal(peakTotal,limit+1);
  // A waiting task can be stopped without acquiring/releasing another task's slot.
  assert(aa.cancelDelegation(ids.C,'cancel waiting fixture').success);
  await until(()=>terminal(ids.C));assert.equal(state(ids.C),'cancelled');ensureNotRun('C');
  // Completion of a different Agent cannot release Kerr's slots.
  e();await until(()=>terminal(ids.E));assert.equal(state(ids.E),'completed');
  assert(!terminal(ids.A));if(limit===2)assert(!terminal(ids.B));
  a();bb();c();
  await until(()=>terminal(ids.A)&&terminal(ids.B),16000);
  assert.equal(state(ids.A),'completed');assert.equal(state(ids.B),'completed');
  assert.equal(count('A'),2);assert.equal(count('B'),2);
  assert.equal(peakKerr,limit);
  return {peakSameAgentRequests:peakKerr,peakAllAgents:peakTotal,thirdQueued:true,queueCancelNoDispatch:true,otherAgentIndependent:true,independentTwoRoundHistories:true};
 });
 await check('cooperative_inflight_cancel_and_slot_release',async()=>{
  const d=hold('D');ids.D=await start('D');await until(()=>count('D')===1);
  const g=limit===2?hold('G'):()=>{};
  if(limit===2){ids.G=await start('G');await until(()=>count('G')===1)}
  assert(aa.cancelDelegation(ids.D,'cancel inflight fixture').success);
  assert.equal(state(ids.D),'cancelling');await sleep(100);assert.equal(state(ids.D),'cancelling');
  ids.J=await start('J');await until(()=>state(ids.J)==='waiting');ensureNotRun('J');
  // Do not release the slot until the original request actually returns.
  d();await until(()=>terminal(ids.D));assert.equal(state(ids.D),'cancelled');await until(()=>terminal(ids.J));assert.equal(state(ids.J),'completed');
  if(limit===2){assert(!terminal(ids.G));g();await until(()=>terminal(ids.G));assert.equal(state(ids.G),'stopped')}
  return {inflightCancellationCooperative:true,replacementWaitedForRelease:true,cancelledTaskNoExtraRound:count('D')===1,unrelatedTaskUnaffected:true};
 });
 await check('flowlock_heartbeat_cancel_and_terminal_semantics',async()=>{
  ids.H=await start('H');await until(()=>state(ids.H)==='waiting'&&count('H')===1);
  assert(aa.cancelDelegation(ids.H,'cancel heartbeat fixture').success);await until(()=>terminal(ids.H));assert.equal(state(ids.H),'cancelled');assert.equal(count('H'),1);
  ids.F=await start('F');await until(()=>terminal(ids.F));assert.equal(state(ids.F),'failed');
  if(!ids.G){ids.G=await start('G');await until(()=>terminal(ids.G));assert.equal(state(ids.G),'stopped')}
  ids.I=await start('I');await until(()=>terminal(ids.I));assert.equal(state(ids.I),'failed');assert.equal(count('I'),2);
  return {heartbeatCancelNoNextRound:true,explicitFail:true,explicitStop:true,maxRoundsEnforced:true};
 });
 await check('archive_and_callback_identity',async()=>{
  await until(()=>callbacks.length===Object.keys(ids).length);
  assert.equal(new Set(Object.values(ids)).size,Object.keys(ids).length);
  assert.equal(new Set(callbacks.map(x=>x.id)).size,callbacks.length);
  const expected={A:'Succeed',B:'Succeed',C:'Cancelled',D:'Cancelled',E:'Succeed',F:'Failed',G:'Stopped',H:'Cancelled',I:'Failed',J:'Succeed'};
  for(const [label,id] of Object.entries(ids)){
   const d=aa.getDelegationDetail(id),cb=callbacks.find(x=>x.id===id),archive=p.join(s,d.archivePath);
   assert.equal(cb.status,expected[label]);assert.equal(d.completionStatus,expected[label]);
   const body=fs.readFileSync(archive,'utf8');
   assert(body.startsWith('# 委托任务归档报告: '+id));assert(body.includes(marker(label)));
   assert(labels.every(x=>x===label||!body.includes(marker(x))),'archive contamination');
   if(expected[label]==='Succeed')assert(body.includes('REPORT_'+label)&&cb.report.includes('REPORT_'+label));
  }
  const score=JSON.parse(fs.readFileSync(p.join(aaDir,'agent_scores.json')));
  assert.equal(score.Kerr.totalPoints,15);assert.equal(score.Other.totalPoints,5);
  assert.equal(aa.listDelegations().active.length,0);assert.equal(unexpected.length,0);
  return {tasks:Object.keys(ids).length,uniqueArchives:Object.keys(ids).length,uniqueCallbacks:callbacks.length,successScoreUpdates:4,activeTasks:0,crossContextErrors:0};
 });
 await check('queue_deadline_and_capacity_recovery',async()=>{
  fs.writeFileSync(p.join(aaDir,'config.json'),txt({...cfg,delegationTimeout:1000}));
  aa.reloadConfig();
  const k=hold('K');ids.K=await start('K');await until(()=>count('K')===1);
  const l=limit===2?hold('L'):()=>{};
  if(limit===2){ids.L=await start('L');await until(()=>count('L')===1)}
  ids.M=await start('M');await until(()=>state(ids.M)==='waiting');
  await until(()=>terminal(ids.M));assert.equal(state(ids.M),'failed');ensureNotRun('M');
  assert(fs.readFileSync(p.join(s,aa.getDelegationDetail(ids.M).archivePath),'utf8').includes('Acquiring session lock timed out'));
  assert(aa.cancelDelegation(ids.K,'release timeout fixture').success);
  if(limit===2)assert(aa.cancelDelegation(ids.L,'release timeout fixture').success);
  k();l();await until(()=>terminal(ids.K)&&(limit===1||terminal(ids.L)));
  assert.equal(state(ids.K),'cancelled');if(limit===2)assert.equal(state(ids.L),'cancelled');
  ids.N=await start('N');await until(()=>terminal(ids.N));assert.equal(state(ids.N),'completed');
  await until(()=>callbacks.length===Object.keys(ids).length);
  assert.equal(new Set(callbacks.map(x=>x.id)).size,Object.keys(ids).length);
  assert.equal(aa.listDelegations().active.length,0);assert.equal(unexpected.length,0);
  return {queuedTimeoutBeforeDispatch:true,capacityRecovered:true,terminalCallbacks:callbacks.length};
 });
 const out={status:'PASS',variant,configuredLimit:limit,checks,peakSameAgentRequests:peakKerr,providerRequests:calls.length,callbackCount:callbacks.length,externalRequests:0};
 put(p.join(b,'receipts',variant+'-'+limit+'.json'),out);log('receipt',out);
})().catch(e=>{console.error('AA_RESEARCH_FAILURE',e.stack);process.exitCode=1}).finally(async()=>{
 for(const h of holds.values())h.release();if(aa)aa.shutdown();if(server){server.closeAllConnections();await new Promise(a=>server.close(a))}closed=true;
 process.exit(closed&&Object.keys(checks).length===5&&!process.exitCode?0:1);
});
