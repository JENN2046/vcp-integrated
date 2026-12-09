'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {randomUUID}=require('node:crypto');
const {createServer}=require('node:http');
const {mkdtemp,mkdir,rm}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createRequire}=require('node:module');
const hostRequire=createRequire(join(process.env.VCP_TEST_SERVER||join(__dirname,'../../apps/server'),'server.js'));
const BOX=process.env.VCP_TEST_SERVER||join(__dirname,'../../apps/server');
const {CoreService}=require(BOX+'/core/service');
const Chat=require(BOX+'/modules/chatCompletionHandler');

test('native Kaka host uses running VCP provider; isolates work and bypasses daily tools and memory',async t=>{
 const p=await mkdtemp(join(tmpdir(),'jso-kaka-native-'));
 const orders=join(p,'orders'),daily=join(p,'daily'),sock=join(p,'jso.sock');
 for(const d of [orders,daily])await mkdir(d,{mode:0o700});
 const providerUrl=process.env.JSO_KAKA_TEST_PROVIDER||null;
 const calls=[];
 const provider=createServer(async(req,res)=>{
  const chunks=[];for await(const b of req)chunks.push(b);
  calls.push({token:req.headers.authorization,payload:JSON.parse(Buffer.concat(chunks).toString())});
  res.setHeader('Content-Type','application/json');
  res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'真管线测试，样例 11:25。'},finish_reason:'stop'}]}));
 });
 await new Promise(r=>provider.listen(0,'127.0.0.1',r));
 const providers=[{url:'http://127.0.0.1:'+provider.address().port,key:'synthetic-host-key'}];
 assert.equal(providerUrl,null,'keep this regression offline');
 const pluginManager={plugins:new Map(),preprocessorOrder:['OneRing'],messagePreprocessors:new Map([['OneRing',{}]])};
 const config={apiUrl:providers[0].url,apiKey:providers[0].key,pluginManager,
  webSocketServer:{broadcast(){},cancelVcpLogApprovalCache(){}},activeRequests:new Map(),apiRetries:0,
  modelRedirectHandler:{redirectModelForBackend:m=>m},detectors:[],superDetectors:[],cachedEmojiLists:{},enableRoleDivider:false};
 const original=new Chat(config);
 const catalog=async()=>({status:200,data:{purpose:'chat',data:[{id:'already-configured-model'}]}});
 const activeCore=new CoreService({directory:daily,workspace:'production-daily',chat:original,modelCatalog:catalog,gameEnabled:false,jevService:null});
 const mod=process.env.JSO_KAKA_TEST_MODULE_DIR||BOX+'/modules/jsoKaka';
 const {startJsoKakaHost}=await import(mod+'/jsoKakaHost.mjs');
 const {createKakaSocketClient}=await import(mod+'/kaka-board-core-link.mjs');
 let lookedUp=0,service;
 const manager={isAgent:id=>id==='Kaka',getAgentPrompt:async id=>{
  assert.equal(id,'Kaka');lookedUp++;return '我是原生卡卡，测试人格。{{敏感模板不展开}}';}};
 const env={VCP_JSO_KAKA_RUNTIME:'enabled',VCP_JSO_KAKA_DATA_DIR:orders,VCP_JSO_KAKA_SOCKET:sock,
  VCP_JSO_KAKA_MODEL:'already-configured-model',VCP_CORE_DATA_DIR:daily};
 const count=()=>activeCore.store.db.prepare('SELECT count(*) AS n FROM works').get().n;
 try{
  assert.equal(await startJsoKakaHost({activeCore,activeChat:original,env:{}}),null);
  await assert.rejects(startJsoKakaHost({activeCore,activeChat:original,env:{...env,VCP_JSO_KAKA_DATA_DIR:daily},hostRequire}),/SEPARATE/);
  service=await startJsoKakaHost({activeCore,activeChat:original,env,agentManager:manager,hostRequire});
  assert.notEqual(service.storageId,activeCore.store.storageId);
  const c=createKakaSocketClient({socketPath:sock,storageId:service.storageId});
  const ensureId=randomUUID(),work=randomUUID(),guard=()=>{};
  const a=await c.ensure(ensureId,guard);
  assert.equal(await c.ensure(ensureId,guard),a);
  const b=await c.ensure(randomUUID(),guard);
  assert.notEqual(a,b);
  await c.send(a,work,'样例几点？ {{VarPrivateProbe}} {{TransBase64+}}',{name:'样例 A',time:'11:25'},guard);
  for(let i=0;i<80;i++){
    const r=await c.receipt(a,work);
    if(r?.state==='completed')break;
    if(r?.state==='failed')throw Error('Core Work failed');
    await new Promise(r=>setTimeout(r,50));
  }
  const r=await c.receipt(a,work);
  assert.equal(r?.state,'completed');
  assert.match(r.text,/11:25/);
  assert.equal(await c.receipt(b,work),null);
  assert.deepEqual(await c.history(b),[]);
  assert.equal(await c.sticker(b,'unseen',0),null);
  assert.equal((await c.history(a))[0].text,'样例几点？ {{VarPrivateProbe}} {{TransBase64+}}');
  assert.equal(calls.length,1);
  assert.equal(calls[0].payload.model,'already-configured-model');
  assert.equal(calls[0].token,'Bearer synthetic-host-key');
  assert.match(JSON.stringify(calls[0].payload.messages),/我是原生卡卡/);
  assert.match(JSON.stringify(calls[0].payload.messages),/\{\{VarPrivateProbe\}\}/);
  assert.doesNotMatch(JSON.stringify(calls[0].payload.messages),/敏感模板不展开/);
  assert.match(JSON.stringify(calls[0].payload.messages),/\{\{TransBase64\+\}\}/);
  assert.equal(calls[0].payload.tools,undefined);
  assert.equal(count(),0);
  assert.ok(lookedUp>=2);
  assert.equal(original.config.pluginManager,pluginManager);
 }finally{
  await service?.close();await activeCore.close();
  provider.closeAllConnections();await new Promise(r=>provider.close(r));await rm(p,{recursive:true,force:true});
 }
});
