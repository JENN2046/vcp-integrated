'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {BOX,host,coreFixture,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
test('F05 real server logger + exact diagnostic writers with real chat loop and synthetic failures',async t=>{
 assert.ok(process.env.VCP_TEST_SERVER);
 const privateDir=await fs.mkdtemp(path.join(require('node:os').tmpdir(),'f05-logs-'));
 process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH=path.join(privateDir,'test.json');
 process.env.VCP_TOOL_CALL_RECORDS_DB_PATH=path.join(privateDir,'test.sqlite3');
 await fs.writeFile(process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH,JSON.stringify({enabled:true,autoCleanupEnabled:false,captureMultimodal:false}));
 const logger=require(BOX+'/modules/logger'),prior={log:console.log,warn:console.warn,error:console.error,info:console.info};
 const base=path.join(BOX,'DebugLog');
 for(const tree of ['archive','chat']){
   await fs.mkdir(path.join(base,tree,'2000-01-01'),{recursive:true});
   await fs.writeFile(path.join(base,tree,'2000-01-01','old.txt'),'synthetic');
 }
 logger.initializeServerLogger();logger.overrideConsole();
 t.after(()=>{Object.assign(console,prior);logger.getLogWriteStream().end()});
 const origin=await fs.readFile(BOX+'/server.js','utf8');
 const slice=(from,to)=>origin.slice(origin.indexOf(from),origin.indexOf(to,origin.indexOf(from))+to.length);
 const switches=slice('const DEBUG_MODE =','const CHAT_LOG_ENABLED = (process.env.CHAT_LOG_ENABLED || "false").toLowerCase() === "true";');
 const writers=slice('async function writeDebugLog(filenamePrefix, data)', 'writeChatLog = undefined;\n}');
 assert.ok(writers.includes('fs.writeFile'));
 const dayjs=require(BOX+'/node_modules/dayjs'); for(const part of ['utc','timezone'])dayjs.extend(require(BOX+'/node_modules/dayjs/plugin/'+part));
 // Only the two writer definitions and original switch expressions. No server.js startup.
 const factory=new Function('process','__dirname','fs','path','require','dayjs','DEFAULT_TIMEZONE',switches+'\n'+writers+'\nreturn {DEBUG_MODE,writeDebugLog,writeChatLog}');
 const provider=await localProvider(t);
 const {chat,pluginManager:pm}=host(provider);
 const f=await coreFixture(t,chat,{jevService:null});
 const phone=await f.mobile(),tool='SyntheticLogProbe';
 pm.plugins.set(tool,{name:tool,pluginType:'hybridservice',communication:{protocol:'direct'}});
 let seq=0,mode,step,count;
 const marker=k=>'F05_'+k+'_'+seq+'_END';
 pm.serviceModules.set(tool,{module:{async processToolCall(args){
  count++;assert.equal(args.note,marker('ARG'));
  if(step==='failure')throw Error('synthetic failure '+marker('ERR')+' note='+args.note+' authCode=INVALID_PLUGIN_TOKEN');
  return marker('RESULT');
 }}});
 const block=()=>['<<<[TOOL_REQUEST]>>>','tool_name:「始」'+tool+'「末」,','note:「始」'+marker('ARG')+'「末」,','<<<[END_TOOL_REQUEST]>>>'].join('\n');
 const cases=[];
 const reported=[];
 const print=console.error;
 console.error=(...args)=>{reported.push(args.join(' '));print(...args)};
 const all=async()=>{
   const files=await fs.readdir(base,{recursive:true,withFileTypes:true}),out={ordinary:'',debug:'',chat:''};
   for(const p of files.filter(x=>x.isFile())){
     const name=path.join(p.parentPath,p.name);
     out[name.includes('/chat/')?'chat':name.includes('/Debug/')?'debug':'ordinary']+=await fs.readFile(name,'utf8');
   }
   return out;
 };
 const modes=[['default',{}],['explicitOff',{DebugMode:'false',CHAT_LOG_ENABLED:'false'}],['debug',{DebugMode:'true'}],['chat',{CHAT_LOG_ENABLED:'true'}],['allOff',{DebugMode:'false',CHAT_LOG_ENABLED:'false'}]];
 for(const [name,env] of modes){
   mode=name;
   const tcr=require(BOX+'/modules/toolCallRecordStore');
   if(name==='allOff'){
     tcr.saveConfig({enabled:false});tcr.shutdown();tcr.initialize();
     assert.equal(tcr.getConfig().enabled,false);
   }
   const config=factory({env},BOX,fs,path,require,dayjs,'Asia/Shanghai');
   Object.assign(chat.config,config);pm.debugMode=config.DEBUG_MODE;
   for(const scenario of ['success','failure','interrupted']){
     seq++;step=scenario;count=0;
     const countBefore=tcr.queryRecords({}).total;
     const topic=await f.define({topicId:'sample'+seq,config:{name:'Caller',model:'probe',systemPrompt:'Test',streamOutput:false}});
     const start=provider.calls.length;
     provider.setReply((body,res)=>{
       if(step==='interrupted'&&provider.calls.length>start+1){res.writeHead(503,{'content-type':'application/json'});return res.end(JSON.stringify({error:{message:marker('UPSTREAM')}}))}
       const content=provider.calls.length===start+1?block():marker('REPLY');
       res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
     });
     const w=await phone.call(topic.route+'/send',{requestId:randomUUID(),text:marker('BODY')},202);
     await wait(()=>['completed','failed','review_required','cancelled'].includes(f.core.store.work(w.id).status),'terminal');
     await pause(50);
     const scan=txt=>['BODY','ARG','RESULT','ERR','REPLY','UPSTREAM'].filter(k=>String(txt).includes(marker(k)));
     const record=f.core.store.db.prepare('select * from work_invocations where work_id=?').all(w.id);
     const files=await all();
     const evidence={id:seq,mode,step,terminal:f.core.store.work(w.id).status,events:record.map(r=>r.status),calls:count,
       ...Object.fromEntries(Object.entries(files).map(([k,v])=>[k,scan(v)])),persistedResult:scan(JSON.stringify(record)),provider:scan(JSON.stringify(provider.calls.slice(start)))};

     const saved=record[0].record_id?tcr.getRecordById(record[0].record_id):null;
     evidence.toolLogEnabled=tcr.getConfig().enabled;
     evidence.newLogRows=tcr.queryRecords({}).total-countBefore;
     const actualPath=logger.getServerLogPath();
     assert.equal(actualPath,path.join(base,'ServerLog.txt'));
     const persisted=await fs.readFile(actualPath,'utf8');
     const matching=persisted.split('\n').filter(line=>line.includes('code=TOOL_EXECUTION_FAILED'));
     evidence.console=scan(reported.join('\n'));
     assert.deepEqual(evidence.console,[]);
     assert.deepEqual(evidence.ordinary,[]);
     if(step==='failure'){
       assert.equal(matching.length,cases.filter(v=>v.step==='failure').length+1);
       const last=matching.at(-1);
       assert.match(last,/tool=SyntheticLogProbe stage=execute code=TOOL_EXECUTION_FAILED/);
       if(record[0].record_id)assert.ok(last.includes(record[0].record_id));
       assert.equal(record[0].status,'unknown');
     }else{
       assert.equal(record[0].status,'returned');
       assert.deepEqual(evidence.persistedResult,['RESULT']);
     }
     assert.deepEqual(scan(persisted),evidence.ordinary);
     if(name==='allOff'){
       assert.equal(evidence.newLogRows,0);assert.equal(saved,null);
       assert.equal(config.DEBUG_MODE,false);assert.equal(config.writeChatLog,undefined);
       assert.equal(evidence.toolLogEnabled,false);
       if(step==='failure'){
         t.diagnostic(JSON.stringify({allOff:true,source:'DebugLog/ServerLog.txt',fileLine:matching.at(-1),invocationStatus:record[0].status}));
         assert.doesNotMatch(matching.at(-1),/record=|F05_|synthetic failure/);
       }
     }
     if(saved && step==='failure'){
       assert.match(saved.errorText,/synthetic failure/);
       assert.doesNotMatch(JSON.stringify(saved),/INVALID_PLUGIN_TOKEN/);
     }
     evidence.errorField=scan(saved?.errorText);
     evidence.toolRecord=scan(JSON.stringify(saved));

     if(mode==='debug')assert.deepEqual(evidence.debug,['BODY']);
     if(mode==='chat')assert.deepEqual(evidence.chat,step==='success'?['BODY','ARG','RESULT','REPLY']:step==='failure'?[]:['BODY','ARG']);
     assert.equal(evidence.terminal,step==='success'?'completed':'review_required');
     cases.push(evidence);t.diagnostic(JSON.stringify(evidence));
     assert.equal(count,1);
     assert.equal(record.length,1);
     if(name!=='debug')assert.deepEqual(evidence.debug,[]);
     if(name!=='chat')assert.deepEqual(evidence.chat,[]);
   }
 }
 const originalError='business failure token=INVALID_LOG_VALUE';
 pm.serviceModules.set(tool,{module:{async processToolCall(){throw Object.assign(Error(originalError),{code:'INVALID_LOG_CODE'});}}});
 await assert.rejects(pm.processToolCall(tool,{}),err=>JSON.parse(err.message).plugin_execution_error===originalError);
 await pause(50);
 const unsafe='unsafe\nLABEL_CANARY';
 pm.plugins.set(unsafe,{name:unsafe,pluginType:'hybridservice',communication:{protocol:'direct'}});
 pm.serviceModules.set(unsafe,pm.serviceModules.get(tool));
 await assert.rejects(pm.processToolCall(unsafe,{}),err=>JSON.parse(err.message).plugin_execution_error===originalError);
 await pause(50);
 const liveLog=await fs.readFile(logger.getServerLogPath(),'utf8');
 assert.match(liveLog,/tool=unknown stage=execute code=TOOL_EXECUTION_FAILED/);
 assert.doesNotMatch(liveLog,/INVALID_LOG_|business failure|INVALID_PLUGIN_TOKEN|LABEL_CANARY/);
 assert.doesNotMatch(reported.join('\n'),/INVALID_LOG_|business failure|INVALID_PLUGIN_TOKEN|LABEL_CANARY/);
 t.diagnostic('unmodified caller error, no raw error or untrusted code in console or file');
 const exists=async sub=>!!await fs.stat(path.join(base,sub,'2000-01-01','old.txt')).catch(()=>null);
 t.diagnostic(JSON.stringify({oldArchive:await exists('archive'),oldChat:await exists('chat')}));
 assert.equal(await exists('archive'),false);
 assert.equal(await exists('chat'),true);
});
