'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFile,mkdir,mkdtemp,writeFile}=require('node:fs/promises');
const {createServer}=require('node:http');
const {once}=require('node:events');
const {createHash,randomBytes,X509Certificate}=require('node:crypto');
const {resolve,join}=require('node:path');
const {pathToFileURL}=require('node:url');
const {tmpdir}=require('node:os');
const {BOX,coreFixture,host,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');

const syntheticPeer=process.env.JSO_TEST_ROOT;
const wantBrowser=process.env.JSO_READONLY_BROWSER==='1';
const load=p=>import(pathToFileURL(resolve(syntheticPeer,p)).href);
const name='JennShootingOperations';
const reply=(res,content)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
const nativeCall=(command,query)=>['<<<[TOOL_REQUEST]>>>','tool_name:「始」'+name+'「末」,',
    'command:「始」'+command+'「末」,','payload_json:「始」'+JSON.stringify(query)+'「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
const asFacts=db=>['revision_counters','requests_v2','schedule_items','operations','production_runs','notification_outbox']
    .map(key=>db.prepare('SELECT * FROM '+key+' ORDER BY rowid').all());

test('read-only Kaka renderer against a genuine isolated JSO planner; business windows are not free time',
    {skip:!syntheticPeer||!wantBrowser?'Supply the isolated JSO checkout and opt into the Chromium test':false,timeout:80000},async t=>{
    const [{launch,scheduleOrders,createOrder},{ScheduleStore},{createJsoAgentBoundary},{JSO_AGENT_PATH}]=await Promise.all([
        load('tests/support/first-launch-v3-fixture.mjs'),load('src/store.mjs'),
        load('src/jso-agent-host-v1.mjs'),load('src/jso-agent-api-v1.mjs')
    ]);
    // Only the fixture bootstrap prepares data. Acceptance opens it read-only;
    // Kaka has no operation capable of touching the SQLite facts.
    const peer=await launch();
    t.after(()=>peer.close());
    const planned=await scheduleOrders(peer,2);
    const {result:pending}=await createOrder(peer,2);
    const shot=planned[0],upcoming=planned[1];
    const readResource=peer.resourceId;
    peer.setTime(shot.plannedStart);
    await peer.ok('/api/v3/business/run-events',{eventId:'SYN-READ-START',runId:'SYN-READ-RUN',scheduleItemId:shot.id,eventType:'start',expectedRunRevision:0});
    peer.setTime(shot.plannedEnd);
    await peer.ok('/api/v3/business/run-events',{eventId:'SYN-READ-DONE',runId:'SYN-READ-RUN',scheduleItemId:shot.id,eventType:'complete',expectedRunRevision:1});
    const uploadRoot=peer.server.store.uploadRoot;
    peer.server.store.close();
    const store=new ScheduleStore({filename:peer.filename,uploadRoot,readOnly:true,writeAdmissionMode:'disabled'});
    t.after(()=>store.close());
    const snapshot=asFacts(store.db);
    const credential=randomBytes(32).toString('hex');
    const {handler}=createJsoAgentBoundary({store,identities:[
        {mode:'planner',token:credential,subjectId:'isolated-readonly-planner',resourceIds:[readResource]}
    ]});
    const reached=[];
    const service=createServer(async(req,res)=>{
        const bytes=[];for await(const part of req)bytes.push(part);
        const body=JSON.parse(Buffer.concat(bytes));
        reached.push({path:req.url,method:req.method,command:body.command});
        const {Readable}=require('node:stream'),stream=Readable.from(bytes);
        stream.url=req.url;stream.method=req.method;stream.headers=req.headers;
        await handler(stream,res);
    }).listen(0,'127.0.0.1');
    await once(service,'listening');
    t.after(()=>new Promise(resolve=>{service.close(resolve);service.closeAllConnections();}));

    const root=await mkdtemp(join(tmpdir(),'vcp-jso-daily-readonly-'));
    const managed=require(BOX+'/modules/nativePluginState'),pm=require(BOX+'/Plugin.js');
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=join(root,'plugins');
    await mkdir(process.env.VCP_NATIVE_PLUGIN_STATE_DIR,{mode:0o700});
    process.env.VCP_JSO_KAKA_OWNER='isolated-kaka';
    process.env.VCP_JSO_KAKA_BINDING_FILE=join(root,'synthetic-planner.env');
    await writeFile(process.env.VCP_JSO_KAKA_BINDING_FILE,
        'JSO_LOCAL_AGENT_ENDPOINT=http://127.0.0.1:'+service.address().port+JSO_AGENT_PATH+'\nJSO_LOCAL_AGENT_TOKEN='+credential+
        '\nJSO_CALL_POLICY=read-only\nJSO_RESOURCE_IDS='+readResource,{mode:0o600});
    t.after(async()=>{
        await pm.shutdownAllPlugins();
        pm.toolApprovalManager.shutdown();
        require(BOX+'/modules/toolCallRecordStore').shutdown();
        for (const key of ['VCP_NATIVE_PLUGIN_STATE_DIR','VCP_JSO_KAKA_OWNER','VCP_JSO_KAKA_BINDING_FILE']) delete process.env[key];
    });
    const manifest=JSON.parse(await readFile(join(BOX,'Plugin',name,'plugin-manifest.json.block')));
    assert.deepEqual(manifest.nativeConversation.agentCommands,['read_state','preview_calendar']);
    await pm.loadPlugins();assert.ok(!pm.getPlugin(name));
    await managed.write(name,{name,contract:managed.contract(manifest),enabled:true});
    await pm.loadPlugins();assert.ok(pm.getPlugin(name));

    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat,{root});
    await writeFile(join(root,'core','native-capability-grants.json'),JSON.stringify({version:2,workspace:f.workspace,
        agents:{'isolated-kaka':{jsoResources:[readResource]},other:{jsoResources:[readResource]}}}),{mode:0o600});
    const target=await f.define({ownerId:'isolated-kaka',name:'Kaka 合成只读',config:{name:'Kaka',model:'synthetic',systemPrompt:'Read only',streamOutput:false}});
    const other=await f.define({ownerId:'other',name:'其他代理',config:{name:'Other',model:'synthetic',systemPrompt:'Unauthorized fixture',streamOutput:false}});
    const spki=createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser=await require(BOX+'/node_modules/puppeteer').launch({headless:true,executablePath:process.env.CHROME_BIN,
        userDataDir:join(root,'browser'),args:['--ignore-certificate-errors-spki-list='+spki,'--disable-background-networking','--no-first-run',
            '--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']});
    t.after(()=>browser.close());
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request',req=>{const url=new URL(req.url());return !['http:','https:','ws:','wss:'].includes(url.protocol)||
        url.origin===f.endpoint?req.continue():req.abort();});
    await page.setViewport({width:430,height:900,isMobile:true,hasTouch:true,deviceScaleFactor:1});
    await page.goto(f.endpoint+'/mobile/',{waitUntil:'domcontentloaded'});
    const {pairingCode}=f.core.remote.sessions.createCode(['shared:personal:read','shared:personal:execute']);
    await page.waitForSelector('#pair-code',{visible:true});
    await page.type('#pair-code',pairingCode);await page.waitForSelector('#pair-submit:not([disabled])');await page.click('#pair-submit');
    const select=async key=>{
        const owner=key===target.key?'isolated-kaka':'other';
        const agent=JSON.stringify(['agent',owner]);
        await page.waitForFunction(id=>[...document.querySelectorAll('#agent-select option')].some(o=>o.value===id),{},agent);
        await page.select('#agent-select',agent);
        await page.waitForSelector(`#topic-select option[value="${key}"]`);
        await page.select('#topic-select',key);
        await page.waitForFunction(key=>document.querySelector('#topic-select')?.value===key&&!document.querySelector('#message-text')?.disabled,{},key);
    };
    const formal=async (work,phrase)=>page.waitForFunction((id,text)=>{
        const bubbles=[...document.querySelectorAll('#history article.assistant[data-message-id]')].filter(node=>node.dataset.messageId===id);
        return bubbles.length===1&&bubbles[0].querySelector('.bubble')?.innerText.includes(text);
    },{},work.reply_message_id,phrase);
    async function check(key,text,call,interpret,phrase){
        await select(key);
        let round=0;provider.setReply((body,res)=>reply(res,round++===0?call:interpret(JSON.stringify(body.messages).replaceAll('\\',''))));
        await page.type('#message-text',text);
        await page.waitForSelector('#send:not([disabled])');await page.click('#send');
        let work;
        await wait(()=>{work=f.core.store.db.prepare('SELECT * FROM works WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1').get(key);
            return work?.id!==prior&&work?.status==='completed';},phrase);
        prior=work.id;await formal(work,phrase);return work;
    }
    let prior;
    const work=await check(target.key,'查这边工单、正式排期和拍摄进度，只看。',nativeCall('read_state',{resourceScope:[readResource]}),
        trail=>trail.includes(shot.id)&&trail.includes(upcoming.id)&&trail.includes('completed')&&trail.includes('ordersVerified')&&
         trail.includes('progressVerified')&&/"deliveryVerified"\s*:\s*false/u.test(trail)?
          '已核对合成工单、正式排程以及已拍完的场次；这里不能确认成片交付。':'没有核到状态。','已核对合成工单、正式排程');
    const facts=JSON.parse(f.core.store.db.prepare('SELECT result_json FROM work_invocations WHERE work_id=?').get(work.id).result_json);
    assert.ok(facts.ordersVerified&&facts.progressVerified);
    assert.equal(facts.deliveryVerified,false);
    assert.equal(Object.hasOwn(facts,'writeAdmission'),false);
    assert.equal(facts.unassignedOrdersIncluded,true);
    assert.ok(facts.orders.some(order=>order.id===pending.requestId));
    assert.ok(!facts.progress.some(row=>row.requestIds.includes(pending.requestId)));
    assert.ok(facts.sessions.every(row=>Number.isInteger(row.bufferAfterMinutes)&&row.plannedStart<row.plannedEnd));
    assert.deepEqual(facts.sessions.map(row=>row.scheduleItemId),planned.map(row=>row.id));
    assert.ok(facts.progress.find(row=>row.scheduleItemId===shot.id).runs.some(run=>run.status==='completed'));

    const cal=await check(target.key,'查演练日期 2026-10-12 的营业窗口，不要把窗口当成空档。',nativeCall('preview_calendar',{
        resourceId:readResource,startDate:'2026-10-12',endDate:'2026-10-12'
    }),trail=>trail.includes('business_hours_only')&&/"availabilityVerified"\s*:\s*false/u.test(trail)&&
        trail.includes('2026-10-12T01:00:00.000Z')?'营业窗口 09:00–12:00、13:30–18:00（北京时间）；没验证指定时段是否有空。':'未核到工作室营业时间。',
        '没验证指定时段是否有空');
    await check(other.key,'用另一个代理尝试查同一个 JSO 资源。',nativeCall('read_state',{resourceScope:[readResource]}),
        trail=>trail.includes('CORE_NATIVE_CAPABILITY_DENIED')?'这项只读权限只给 Kaka。':'不能确认另一个代理的权限。','只读权限只给 Kaka');
    assert.deepEqual(reached,[
        {path:JSO_AGENT_PATH,method:'POST',command:'read_state'},
        {path:JSO_AGENT_PATH,method:'POST',command:'preview_calendar'}
    ]);
    assert.deepEqual(asFacts(store.db),snapshot);
    const count=provider.calls.length;
    await page.reload({waitUntil:'domcontentloaded'});await select(target.key);
    await formal(work,'已核对合成工单、正式排程');
    await formal(cal,'没验证指定时段是否有空');
    assert.equal(reached.length,2);
    assert.deepEqual(asFacts(store.db),snapshot);
    assert.equal(provider.calls.length,count);
    assert.deepEqual(errors,[]);
    if(process.env.JSO_READONLY_SCREENSHOT)await page.screenshot({path:process.env.JSO_READONLY_SCREENSHOT});
});
