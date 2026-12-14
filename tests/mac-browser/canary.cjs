'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),http=require('node:http'),{spawn}=require('node:child_process');
const {setup,until,delay,CHAT,BOX}=require('../native/fixtures/desktopBrowser.cjs');
const {install}=require(CHAT+'/modules/services/browserShare/install.cjs');
const {installFixture,fixturePipe}=require('./native-fixture.cjs');
const native=!!process.env.BROWSER_TEST_HELPER;
test('Chrome + Native Messaging + paired Electron desktop + HTTPS Core',{
 skip:!native&&process.platform!=='darwin',timeout:220000},async t=>{
 const tmp=process.platform==='darwin'?'/private/tmp':require('node:os').tmpdir();
 const base=fs.realpathSync(fs.mkdtempSync(path.join(tmp,'vs-')));
 const data=path.join(base,'app');
 const installed=native?installFixture(t,path.join(CHAT,'modules/services/browserShare'),base,data):
     install(base+'/link',base+'/chrome');
 const dir=installed.root||base+'/link',profile=installed.chrome||base+'/chrome';
 const pipe=fixturePipe(t);
 let input;
 const user=path.join(data,'user');
 fs.mkdirSync(user,{recursive:true});
 let browser,desktop,c,web,tab;
 const report=(label,data)=>console.log('BROWSER_TEST',label,JSON.stringify(data));
 try{
  c=await setup(t);
  const {f,grant}=c;
  report('core',{tls:f.endpoint.startsWith('https://127.0.0.1:'),desktopPairings:1});
  const electron=process.env.BROWSER_TEST_ELECTRON;
  const env={HOME:data,TMPDIR:base,TEMP:base,TMP:base,PATH:process.env.PATH,BROWSER_TEST_DATA:data};
  for(const k of ['SystemRoot','WINDIR','ComSpec','DISPLAY','XAUTHORITY','XDG_RUNTIME_DIR','CHROME_DEVEL_SANDBOX','NODE_PATH'])
    if(process.env[k])env[k]=process.env[k];
  if(pipe)Object.assign(env,{BROWSER_TEST_PIPE:pipe.name,APPDATA:data,LOCALAPPDATA:data,USERPROFILE:data});
  desktop=spawn(electron,['--user-data-dir='+user,path.join(__dirname,'desktop.cjs')],{
    env,stdio:['pipe','pipe','pipe']});
  const answers=[];
  desktop.stderr.on('data',()=>{});
  input=pipe?await pipe.connected:desktop.stdin;
  input.on('error',()=>{});
  require('node:readline').createInterface({input:pipe?input:desktop.stdout}).on('line',s=>{
    if(s.startsWith('VCP_RESULT '))answers.push(JSON.parse(s.slice(11)));
  });
  const ask=async m=>{
    input.write(JSON.stringify(m)+'\n');
    await until(()=>answers.length||desktop.exitCode!==null,'desktop '+m.cmd,18000);
    assert.ok(answers.length,'desktop stopped '+desktop.exitCode);
    const result=answers.shift();
    if(result.error)throw Error(result.error+' '+result.location);return result;
  };
  const a=await ask({cmd:'pair',origin:f.endpoint,ca:f.certificate.toString(),deviceId:grant.deviceId,token:grant.token});
  assert.deepEqual(a,{authenticated:true,same:true,grant:false});report('existing-device',a);
  assert.equal((await ask({cmd:'start',root:dir})).started,true);
  web=http.createServer((req,res)=>{
   res.writeHead(200,{'content-type':'text/html;charset=utf-8'});
   res.end('<main><h1>SHARED_FIXTURE_TEXT</h1><p>Contact demo@example.org 13800001234 <span>split</span><strong>@example.invalid</strong> <span style="display:inline-block">in</span><span style="display:inline-block">box</span><span style="display:inline-block">@</span><span style="display:inline-block">fragment</span><span style="display:inline-block">.</span><span style="display:inline-block">invalid</span> 验证码 <span>12</span><span>34</span><span>56</span></p><form><input value="FORM_PRIVATE"><label>FORM_PRIVATE</label></form><span hidden>HIDDEN_PRIVATE</span></main>');
  });
  await new Promise(r=>web.listen(0,'127.0.0.1',r));
  const url='http://127.0.0.1:'+web.address().port+'/';
  browser=await require('puppeteer-core').launch({headless:true,executablePath:process.env.CHROME_BIN,userDataDir:profile,pipe:true,
   enableExtensions:[installed.ext],args:['--disable-background-networking','--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']});
  tab=(await browser.pages())[0]||await browser.newPage();await tab.goto(url);
  await browser.waitForTarget(t=>t.url()===installed.origin+'share.js',{timeout:6000});
  const extension=(await browser.extensions()).get(installed.id);
  const openPopup=async()=>{
    await tab.bringToFront();await extension.triggerAction(tab);
    const t=await browser.waitForTarget(t=>t.url()===installed.origin+'popup.html',{timeout:3500});
    return await t.asPage();
  };
  let popup=await openPopup();
  const click=selector=>popup.$eval(selector,b=>b.click());
  const visible=async selector=>popup.$eval(selector,el=>!el.hidden&&!el.disabled);
  await until(()=>popup.$eval('#connect',b=>b.textContent.includes('通过')),'popup ready');
  await click('#connect');
  await until(()=>popup.$eval('#state',b=>b.textContent==='未获授权'),'default closed');
  report('blocked',{automaticGrant:false});
  c.change('on');
  await click('#connect');
  await until(()=>popup.$eval('#state',b=>b.textContent==='已连接'),'native connect');
  report('connected',{browser:await browser.version(),id:installed.id,credentialEntered:false});
  const send=async topicId=>{
    c.resetProvider();
    const m=await ask({cmd:'send',descriptor:c.topics.get(topicId).descriptor});
    await until(()=>visible('#request'),'request '+topicId);
    assert.equal(await popup.$eval('#preview',el=>el.textContent),'');
    return m.work;
  };
  const reject=await send('denied');
  await click('#deny');
  const denied=await c.done(reject);
  assert.deepEqual(denied.calls,['error']);
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/SHARED_FIXTURE_TEXT/);
  report('denied',denied);
  await until(async()=>!await visible('#request'),'close denial');
  const start=await send('approved');
  await click('#share');
  await until(()=>visible('#preview'),'preview',4000);
  const preview=await popup.$eval('#preview',el=>el.textContent);
  if(process.env.BROWSER_TEST_CAPTURE)await popup.screenshot({path:process.env.BROWSER_TEST_CAPTURE,fullPage:true});
  assert.match(preview,/SHARED_FIXTURE_TEXT/);assert.doesNotMatch(preview,/demo@|13800001234|FORM_PRIVATE|HIDDEN_PRIVATE|split|fragment|example.invalid|34 ?56/);
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/SHARED_FIXTURE_TEXT/);
  await click('#share');
  const ok=await c.done(start);
  assert.deepEqual(ok.calls,['returned']);assert.equal(ok.status,'completed');
  assert.match(JSON.stringify(c.provider.calls),/SHARED_FIXTURE_TEXT/);
  report('approved',ok);
  const viewer=await f.mobile(['read']);
  const read=await viewer.call(c.topics.get('approved').route+'/messages');
  assert.ok(read.messages.some(row=>row.role==='assistant' && row.id===f.core.store.work(start).reply_message_id && row.content.includes('Received the approved excerpt.')));
  report('shared',{readOnlyRecipient:true,resultVisible:true,splitSensitiveFieldsMasked:true});
  const samples=()=>c.provider.calls.filter(q=>JSON.stringify(q.messages).includes('SHARED_FIXTURE_TEXT')).length;
  assert.equal(samples(),1);
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/demo@|13800001234|FORM_PRIVATE|HIDDEN_PRIVATE/);
  await until(async()=>!await visible('#request'),'accepted');
  const again=await send('recovered');
  await click('#share');await until(()=>visible('#preview'),'preview before disconnect');
  await tab.evaluate(()=>{document.querySelector('main').textContent='NEW_TEXT_MUST_NOT_BE_READ';});
  await ask({cmd:'drop'});await click('#share');
  const resumed=await c.done(again);
  assert.deepEqual(resumed.observations,[{kind:'page_read',receipt:'returned',recovered:true}]);
  assert.deepEqual(resumed.calls,['returned']);assert.equal(resumed.status,'completed');
  assert.equal(samples(),2);
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/NEW_TEXT_MUST_NOT_BE_READ/);
  const stats=await ask({cmd:'stats',deviceId:grant.deviceId});
  assert.deepEqual(stats,{status:'ready',drops:1,sockets:2,ticketFaults:1,same:true,grant:true});
  report('recovered',{...resumed,transport:stats});
  await until(async()=>!await visible('#request'),'accepted after retry');
  const navigate=await send('navigated');
  await click('#share');await until(()=>visible('#preview'),'preview before navigation');
  await tab.goto(url+'changed');
  const refused=await c.done(navigate);
  assert.deepEqual(refused.calls,['error']);
  assert.equal(samples(),2);
  report('navigated',refused);
  if(!popup.isClosed())await popup.close();
  popup=await openPopup();
  await until(()=>popup.$eval('#state',b=>b.textContent==='已连接'),'reopen');
  const swapped=await send('switch');
  await click('#share');await until(()=>visible('#preview'),'preview before tab change');
  const other=await browser.newPage();await other.bringToFront();
  const switched=await c.done(swapped);
  assert.deepEqual(switched.calls,['error']);assert.equal(samples(),2);
  report('switch',switched);
  await other.close();
  if(!popup.isClosed())await popup.close();
  popup=await openPopup();
  await until(()=>popup.$eval('#state',b=>b.textContent==='已连接'),'reopen on original');
  if(process.env.BROWSER_TEST_EXPIRE==='1'){
    const expiring=await send('expiry');
    await click('#share');await until(()=>visible('#preview'),'expiration preview');
    await delay(31000);
    const expired=await c.done(expiring);
    assert.deepEqual(expired.calls,['error']);assert.equal(samples(),2);
    assert.equal(await visible('#request'),false);
    report('expired',expired);
  }
  const renewal=await send('off-on');
  await tab.evaluate(()=>{document.querySelector('main').textContent='ORIGINAL_RETIRED_TEXT';});
  await click('#share');await until(()=>visible('#preview'),'old preview');
  assert.equal(await popup.$eval('#preview',el=>el.textContent),'ORIGINAL_RETIRED_TEXT');
  await ask({cmd:'drop-and-hold'});await click('#share');
  await until(async()=>(await ask({cmd:'stats'})).drops===2,'lost old result');
  c.change('off');c.change('on');
  await tab.evaluate(()=>{document.querySelector('main').textContent='SHARED_FIXTURE_TEXT FRESH';});
  await ask({cmd:'continue'});
  await until(()=>popup.$eval('#share',b=>!b.disabled&&b.textContent==='本地预览'),'fresh authorization');
  assert.equal(f.core.store.work(renewal).status,'running');
  assert.equal(samples(),2);
  await click('#share');await until(()=>visible('#preview'),'new preview');
  assert.equal(await popup.$eval('#preview',el=>el.textContent),'SHARED_FIXTURE_TEXT FRESH');
  await click('#share');
  const renewed=await c.done(renewal);
  assert.equal(renewed.status,'completed');assert.deepEqual(renewed.calls,['returned']);
  assert.equal(samples(),3);
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/ORIGINAL_RETIRED_TEXT/);
  report('renewed',{...renewed,approvedAgain:true,oldTextSent:false});
  await until(async()=>!await visible('#request'),'renewed finished');
  if(native){
   const stats=()=>ask({cmd:'stats',deviceId:grant.deviceId});
   await popup.close();
   await ask({cmd:'network-stop',ms:9500});
   await until(async()=>(await stats()).status==='offline','network drop');
   await until(async()=>(await stats()).status==='ready','network recovered',26000);
   await ask({cmd:'host-stop'});
   await delay(450);
   await ask({cmd:'start',root:dir});
   await until(async()=>(await stats()).status==='ready','host recovered');
   popup=await openPopup();
   await until(()=>popup.$eval('#state',b=>b.textContent==='已连接'),'reopen after native restart');
   const active=await stats();
   assert(active.same);assert.equal(samples(),3);
   await click('#connect');await delay(1700);
   assert.equal((await stats()).sockets,active.sockets);
   assert.equal(await popup.$eval('#state',b=>b.textContent),'未连接');
   await click('#connect');
   await until(()=>popup.$eval('#state',b=>b.textContent==='已连接'),'explicit reconnect');
   const beforeStop=await stats();
   await ask({cmd:'host-stop',disabled:true});
   await delay(500);
   await ask({cmd:'start',root:dir});
   await delay(2000);
   assert.equal((await stats()).sockets,beforeStop.sockets);
   assert.equal(await popup.$eval('#state',b=>b.textContent),'未连接');
   await click('#connect');
   await until(()=>popup.$eval('#state',b=>b.textContent==='已连接'),'re-enabled');
   report('transport',{...active,manualDisconnectPreserved:true,disabledPreserved:true});
  }
  const revoke=await send('revoked');
  await click('#share');await until(()=>visible('#preview'),'preview before revocation');
  c.change('off');
  await click('#share');
  const revoked=await c.done(revoke);
  assert.deepEqual(revoked.calls,['error']);
  assert.equal(samples(),3);
  if(native){
   await until(()=>popup.$eval('#state',b=>b.textContent==='未获授权'),'revoked status');
   const blocked=await ask({cmd:'stats'});
   assert.equal(blocked.status,'blocked');
   await delay(1700);
   assert.equal((await ask({cmd:'stats'})).sockets,blocked.sockets);
  }
  report('revoked',revoked);
  assert.equal(f.core.store.db.prepare("SELECT count(*) AS n FROM mobile_sessions WHERE id=?").get(grant.deviceId).n,1);
  assert.equal(f.core.store.db.prepare('SELECT count(*) AS n FROM core_invocation_observations WHERE reconnected=1').get().n,1);
 }finally{
  try{
   await browser?.close();
   if(input&&desktop&&desktop.exitCode===null){input.end('{"cmd":"exit"}\n');await until(()=>desktop.exitCode!==null||desktop.signalCode,'quit',8000);}
  }finally{installed.remove?.();}
  web?.closeAllConnections();web?.close();
  await c?.close();
  const stopped=desktop?.exitCode===0 && !fs.existsSync(dir+'/share.sock') && !fs.existsSync(dir+'/channel.key');
  fs.rmSync(base,{recursive:true,force:true});
  report('cleanup',{stopped,removed:!fs.existsSync(base)});
  assert.equal(stopped,true,'Electron must exit normally and release its socket and local key');
  assert.equal(fs.existsSync(base),false,'test profile was not removed');
  require(BOX+'/Plugin').toolApprovalManager?.shutdown();require(BOX+'/modules/toolCallRecordStore.js').shutdown();
 }
});
