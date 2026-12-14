'use strict';
// Opt-in, isolated packaged smoke test. No production Chrome or VCPChat directories.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const path=require('node:path'),fs=require('node:fs'),http=require('node:http');
const {setup,until,delay,BOX,CHAT}=require('../native/fixtures/desktopBrowser.cjs');
const mac=require(CHAT+'/modules/services/browserShare/registration.cjs');
const log=(kind,value)=>console.log('PACKED',kind,JSON.stringify(value));
const executable=process.env.ISOLATED_PACKAGED_EXE;
const run=(exe,args,opts={})=>execFileSync(exe,args,{stdio:['ignore','pipe','pipe'],...opts});
test('signed arm64 app: existing Chrome directory, cold launches, device-bound read, disable and rollback',
 {skip:process.platform!=='darwin'||!executable,timeout:180000},async t=>{
 const home=fs.mkdtempSync('/private/tmp/vcr-'),profile=home+'/p';
 const resources=path.resolve(executable,'..','..','Resources');
 const manifest=JSON.parse(fs.readFileSync(resources+'/vcp-runtime-closure.json'));
 const l=mac.layout({home,profile,daily:false,resources});
 const socket=l.root+'/share.sock',key=l.root+'/channel.key';
 const other=l.registry+'/other.json';
 assert(l.root.startsWith(home+'/')&&l.chrome.startsWith(home+'/'));
 fs.mkdirSync(l.registry,{recursive:true,mode:0o700});fs.writeFileSync(other,'synthetic');
 const quit=home+'/quit';
 run('/usr/bin/xcrun',['swiftc',path.join(__dirname,'quit.swift'),'-o',quit]);
 const sandbox={PATH:'/usr/bin:/bin',HOME:home,TMPDIR:home};
 let pid,child,c,browser,web;
 const command=action=>run(executable,[path.join(__dirname,'packed-install.cjs'),resources,profile,action],
    {env:{...sandbox,ELECTRON_RUN_AS_NODE:'1'}}).toString().trim();
 async function stop(){
  if(!pid)return;
  try{process.kill(pid,0);}catch(e){if(e.code==='ESRCH'){pid=null;return;}throw e;}
  await delay(1400);
  assert.match(run(quit,[String(pid),executable]).toString(),/true/);
  await until(()=>{try{process.kill(pid,0);return false;}catch(e){return e.code==='ESRCH';}},'normal quit',30000);
  await until(()=>!fs.existsSync(key)&&!fs.existsSync(socket)&&!fs.lstatSync(profile+'/SingletonLock',{throwIfNoEntry:false}),'clean',8000);
  if(child)assert.equal(child.exitCode,0);
  child=null;pid=null;
 }
 async function boot(mode,enabled,network=false){
  const state=home+'/'+mode;
  fs.mkdirSync(state,{mode:0o700});
  const vars={VCPCHAT_APP_DATA_DIR:profile,VCPCHAT_STATE_DIR:state,VCPCHAT_BUILD_ID:manifest.buildId,VCPCHAT_BOOTSTRAP_OPERATION_ID:mode};
  const ready=state+'/ready-'+mode+'.json';
  if(network){
   const {f,grant}=c;
   assert.match(f.endpoint,/^https:\/\/127\.0\.0\.1:\d+$/);
   child=spawn(executable,['--disable-background-networking','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],{
      env:{...sandbox,...vars,NODE_EXTRA_CA_CERTS:f.certFile,VCPCHAT_CORE_REMOTE_ORIGIN:f.endpoint,
        VCPCHAT_CORE_DEVICE_TOKEN:grant.token,VCPCHAT_CORE_EXPECTED_STORAGE_ID:f.core.store.storageId},stdio:'ignore'});
   pid=child.pid;
  }else{
   const app=path.resolve(executable,'..','..','..');
   run('/usr/bin/open',['-gn',...Object.entries(vars).flatMap(([k,v])=>['--env',k+'='+v]),app,
    '--args','--disable-background-networking','--no-first-run','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']);
  }
  await until(()=>{
   if(child?.exitCode!=null)throw Error('EARLY_EXIT_'+mode+'_'+child.exitCode);
   if(fs.existsSync(state+'/diagnostics/fatal-'+mode+'.json'))throw Error('STARTUP_FAILED_'+mode);
   return fs.existsSync(ready);
  },'ready '+mode,38000);
  const record=JSON.parse(fs.readFileSync(ready));
  pid=record.pid;assert.equal(record.buildId,manifest.buildId);assert.equal(record.checks.renderer,'ready');
  if(enabled)await until(()=>fs.existsSync(key)&&fs.statSync(socket).isSocket(),'opt-in load');
  else{await delay(900);assert(!fs.existsSync(key)&&!fs.existsSync(socket));}
  log('boot',{mode,enabled,launcher:network?'executable':'LaunchServices',noBridgeVariable:true});
 }
 try{
  fs.writeFileSync(profile+'/settings.json',JSON.stringify({enableDistributedServer:false,enableVcpNotifications:false,useRustAssistant:false,ChatDataServiceEnabled:false}));
  await boot('clean',false);await stop();
  command('enable');
  assert.equal(mac.inspect(l).registered,true);
  const id=l.origin.split('/')[2];
  const hash=fs.readFileSync(l.file,'utf8');
  assert.deepEqual(JSON.parse(hash).allowed_origins,[l.origin]);
  assert.equal(fs.readFileSync(other,'utf8'),'synthetic');
  await boot('registered',true);await stop();
  await boot('relaunch',true);await stop();
  command('disable');
  assert(!fs.existsSync(l.file));assert.equal(fs.readFileSync(other,'utf8'),'synthetic');
  await boot('disabled',false);await stop();
  command('enable');assert.equal(fs.readFileSync(l.file,'utf8'),hash);
  log('reregister',{sameId:true,otherPreserved:true});
  c=await setup(t);
  const {f,grant}=c;
  await boot('paired',true,true);
  web=http.createServer((req,res)=>res.writeHead(200,{'content-type':'text/html;charset=utf-8'}).end('<main>SHARED_FIXTURE_TEXT <span>demo</span>@example.invalid</main>'));
  await new Promise(r=>web.listen(0,'127.0.0.1',r));
  browser=await require('puppeteer-core').launch({headless:true,executablePath:process.env.CHROME_BIN,
   userDataDir:l.chrome,pipe:true,enableExtensions:[l.extension],args:['--disable-background-networking','--no-first-run','--no-proxy-server',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']});
  const tab=await browser.newPage();await tab.goto('http://127.0.0.1:'+web.address().port+'/');await tab.bringToFront();
  const ext=(await browser.extensions()).get(id);assert(ext);
  await ext.triggerAction(tab);
  const popup=await (await browser.waitForTarget(t=>t.url()===l.origin+'popup.html',{timeout:6000})).asPage();
  const click=selector=>popup.$eval(selector,b=>b.click());
  const status=()=>popup.$eval('#state',b=>b.textContent);
  await until(()=>popup.$eval('#connect',b=>b.textContent.includes('通过')),'popup');
  await click('#connect');await until(async()=>await status()==='未获授权','default closed');
  c.change('on');await click('#connect');
  await until(async()=>await status()==='已连接','bound socket');
  const sender=await f.desktop('fixture-sender',grant);
  const work=await c.send(sender.runtime,'approved');
  await until(()=>popup.$eval('#request',el=>!el.hidden),'prompt');
  await click('#share');await until(()=>popup.$eval('#preview',el=>!el.hidden),'preview');
  assert.doesNotMatch(await popup.$eval('#preview',el=>el.textContent),/demo@/);
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/SHARED_FIXTURE_TEXT/);
  await click('#share');
  const result=await c.done(work);
  assert.equal(result.status,'completed');assert.deepEqual(result.calls,['returned']);
  assert.equal(c.provider.calls.filter(v=>JSON.stringify(v).includes('SHARED_FIXTURE_TEXT')).length,1);
  c.change('off');
  log('share',{actualPackage:true,actualNativeHost:true,defaultBlocked:true,onePairing:true,oneDelivery:true,revoked:true});
  await browser.close();browser=null;await stop();
  command('disable');assert(!fs.existsSync(l.file));assert.equal(fs.readFileSync(other,'utf8'),'synthetic');
  log('shutdown',{cleared:true,unregistered:true});
 }finally{
  if(browser)await browser.close();
  await stop();
  web?.closeAllConnections();web?.close();await c?.close();
  if(!pid)fs.rmSync(home,{recursive:true,force:true});
  require(BOX+'/Plugin').toolApprovalManager?.shutdown();require(BOX+'/modules/toolCallRecordStore.js').shutdown();
 }
});
