'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { createHash, X509Certificate } = require('node:crypto');
const { mkdir, mkdtemp, readFile, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { BOX, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

const name='JsoPendingOrder', owner='fixture-kaka', other='fixture-other';
const peer=process.env.JSO_TEST_ROOT;
const wantBrowser=process.env.JSO_READONLY_BROWSER==='1';
const load=file=>import(pathToFileURL(resolve(peer,file)).href);
const snapshot=db=>['operations','requests_v2','schedule_items','revision_counters','production_runs','notification_outbox','uploads']
    .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());

test('Kaka PWA asks in natural language; native FC returns private signed day/week and exact without any approval or write',
    {skip:(!peer||!wantBrowser)&&'Run against isolated companion JSO and opt into browser',timeout:65000},async t=>{
    const [{fixture},{scheduleOrders}]=await Promise.all([load('tests/support/agent-order-intake-fixture.mjs'),
      load('tests/support/first-launch-v3-fixture.mjs')]);
    const j=await fixture(t,undefined,{calendarNow:'2026-10-11T17:00:00Z'});
    await j.provision({capabilities:['calendar']});
    const sessions=await scheduleOrders(j,2);
    j.db.prepare('UPDATE schedule_items SET schedule_status=? WHERE id=?').run('draft',sessions[1].id);
    const facts=snapshot(j.db), start=j.calls();
    const root=await mkdtemp(join(tmpdir(),'vcp-jso-day-week-'));
    const plugins=join(root,'plugins');
    await mkdir(plugins,{mode:0o700});
    const pm=require(BOX+'/Plugin'), managed=require(BOX+'/modules/nativePluginState');
    const env={VCP_NATIVE_PLUGIN_STATE_DIR:plugins,VCP_JSO_KAKA_OWNER:owner,VCP_JSO_PENDING_ORDER_BINDING_FILE:join(root,'binding.json')};
    Object.assign(process.env,env);
    t.after(async()=>{
        await pm.shutdownAllPlugins();
        pm.toolApprovalManager.shutdown();
        require(BOX+'/modules/toolCallRecordStore').shutdown();
        for(const key of Object.keys(env))delete process.env[key];
    });
    const config={ownerId:owner,endpoint:j.endpoint,privateKeyPkcs8:j.privateKeyPkcs8,
        resourceIds:[j.resourceId],capabilities:['calendar'],expiresAt:Date.now()+180000};
    await writeFile(env.VCP_JSO_PENDING_ORDER_BINDING_FILE,JSON.stringify(config),{mode:0o600});
    const manifest=JSON.parse(await readFile(join(BOX,'Plugin',name,'plugin-manifest.json.block')));
    await pm.loadPlugins();
    assert.ok(!pm.getPlugin(name));
    await managed.write(name,{name,contract:managed.contract(manifest),enabled:true});
    await pm.loadPlugins();
    assert.ok(pm.getPlugin(name));
    assert.match(pm.getIndividualPluginDescriptions().get('VCPJsoPendingOrder'),/ReadCalendarRange/);
    const frames=[];
    const ws={broadcast(frame){if(frame.type==='tool_approval_request')frames.push(frame.data);},cancelVcpLogApprovalCache(){}};
    const saved={ws:pm.webSocketServer,config:pm.toolApprovalManager.config};
    pm.webSocketServer=ws;
    pm.toolApprovalManager.config={...saved.config,enabled:true,approveAll:false};
    t.after(()=>{pm.webSocketServer=saved.ws;pm.toolApprovalManager.config=saved.config;});
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider,{webSocketServer:ws}).chat,{root});
    await writeFile(join(root,'core','native-capability-grants.json'),JSON.stringify({version:2,workspace:f.workspace,
        agents:{[owner]:{jsoResources:[j.resourceId]},[other]:{jsoResources:[j.resourceId]}}}),{mode:0o600});
    const target=await f.define({ownerId:owner,config:{name:'Kaka',model:'synthetic',streamOutput:false,
        systemPrompt:'Synthetic studio question. {{VCPJsoPendingOrder}}',executionPolicy:{enableVcpToolInjection:true}}});
    const control=await f.define({ownerId:other,config:{name:'Other',model:'synthetic',streamOutput:false,
        systemPrompt:'Synthetic out of scope question. {{VCPJsoPendingOrder}}',executionPolicy:{enableVcpToolInjection:true}}});
    const spki=createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser=await require(BOX+'/node_modules/puppeteer').launch({headless:true,executablePath:process.env.CHROME_BIN,
        userDataDir:join(root,'browser'),args:['--ignore-certificate-errors-spki-list='+spki,'--disable-background-networking',
        '--no-first-run','--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']});
    t.after(()=>browser.close());
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request',req=>{
        const u=new URL(req.url());
        return !['http:','https:','ws:','wss:'].includes(u.protocol)||u.origin===f.endpoint?req.continue():req.abort();
    });
    await page.setViewport({width:430,height:900,isMobile:true,hasTouch:true,deviceScaleFactor:1});
    await page.goto(f.endpoint+'/mobile/',{waitUntil:'domcontentloaded'});
    const {pairingCode}=f.core.remote.sessions.createCode(['shared:personal:read','shared:personal:execute']);
    await page.waitForSelector('#pair-code',{visible:true});
    await page.type('#pair-code',pairingCode);await page.waitForSelector('#pair-submit:not([disabled])');await page.click('#pair-submit');
    const select=async target=>{
        await page.waitForSelector('#agent-select');
        const agent=JSON.stringify(['agent',target===control?other:owner]);
        await page.waitForFunction(id=>Array.from(document.querySelectorAll('#agent-select option')).some(o=>o.value===id),{},agent);
        await page.select('#agent-select',agent);
        await page.waitForSelector(`#topic-select option[value="${target.key}"]`);
        await page.select('#topic-select',target.key);
        await page.waitForFunction(key=>document.querySelector('#topic-select')?.value===key&&!document.querySelector('#message-text')?.disabled,{},target.key);
    };
    const formal=async(work,phrase)=>page.waitForFunction((id,text)=>{
        const bubbles=[...document.querySelectorAll('#history article.assistant[data-message-id]')].filter(node=>node.dataset.messageId===id);
        return bubbles.length===1&&bubbles[0].querySelector('.bubble')?.innerText.includes(text);
    },{},work.reply_message_id,phrase);
    const response=(res,message,finish_reason='stop')=>res.end(JSON.stringify({choices:[{message,finish_reason}]}));
    const workFor=key=>f.core.store.db.prepare('SELECT * FROM works WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1').get(key);
    async function ask(dest,text,args,inspect,phrase,invoked=true){
        await select(dest);
        const prior=workFor(dest.key)?.id;
        let round=0; const trail=[];
        provider.setReply((body,res)=>{
            trail.push(body);
            if(round++===0){
                return response(res,{role:'assistant',content:null,tool_calls:[{id:'calendar-fixture',type:'function',function:{
                    name:'vcptools',arguments:JSON.stringify({tool_name:name,...args})
                }}]},'tool_calls');
            }
            const tool=body.messages.findLast(x=>x.role==='tool');
            return response(res,{role:'assistant',content:tool&&inspect(tool.content)?phrase:'未取得预期的正式只读结果。'});
        });
        await page.type('#message-text',text);
        await page.waitForSelector('#send:not([disabled])');await page.click('#send');
        let work;
        await wait(()=>{work=workFor(dest.key);return work?.id&&work.id!==prior&&work.status==='completed';},text);
        assert.equal(trail[0]?.tools?.[0]?.function?.name,'vcptools');
        if(dest===target) assert.match(JSON.stringify(trail[0]?.messages),/ReadCalendarRange/);
        const logs=f.core.store.db.prepare('SELECT * FROM work_invocations WHERE work_id=? ORDER BY rowid').all(work.id);
        await formal(work,phrase);
        assert.equal(logs.length,invoked?1:0);
        return {work,parsed:logs[0]?.result_json&&JSON.parse(logs[0].result_json)};
    }

    const range=(mode,date)=>({command:'ReadCalendarRange',mode,date});
    const dayPhrase='09:30–09:50 是拍后缓冲，12:00–13:30 是休息，下午在营业但未占用，不等于已排。';
    const daily=await ask(target,'今天一整天哪些拍了、哪里是缓冲、几点休息？别排。',range('day','今天'),
        x=>x.includes('09:50')&&x.includes('held')&&x.includes('break')&&x.includes('free')&&x.includes('off_hours'),dayPhrase);
    assert.deepEqual(daily.parsed.days[0].segments.map(({kind,start,end})=>[kind,start,end]),[
        ['off_hours','00:00','09:00'],['booked','09:00','09:30'],['buffer','09:30','09:50'],
        ['held','09:50','10:40'],['free','10:40','12:00'],
        ['break','12:00','13:30'],['free','13:30','18:00'],['off_hours','18:00','24:00']
    ]);
    assert.equal(daily.parsed.snapshotOnly,true);
    assert.ok(!sessions.some(row=>JSON.stringify(daily.parsed).includes(row.id)));
    const weekPhrase='本周是 10 月 12 日到 18 日，周日非营业；没有做排期。';
    const week=await ask(target,'那本周呢？看看工作室各天。',range('week','本周'),
        x=>x.includes('2026-10-12')&&x.includes('2026-10-18'),weekPhrase);
    assert.equal(week.parsed.days.length,7);
    const explicit=await ask(target,'只看 10 月 17 日到 19 日。',{command:'ReadCalendarRange',mode:'range',startDate:'2026-10-17',endDate:'2026-10-19'},
        x=>x.includes('2026-10-17')&&x.includes('2026-10-19'),'观察 17 日到 19 日，没有预订。');
    assert.deepEqual(explicit.parsed.days.map(d=>d.date),['2026-10-17','2026-10-18','2026-10-19']);
    await ask(target,'查温哥华时间的今天整天，别替换时区。',{...range('day','今天'),timeZone:'America/Vancouver'},
        x=>x.includes('UNSUPPORTED_TIME_ZONE'),'JSO 不能按温哥华时区查询，不会改用北京时间。');
    await ask(control,'用其他代理查询这家工作室。',range('day','今天'),
        x=>x.includes('CORE_NATIVE_CAPABILITY_DENIED'),'没有这家工作室的 Kaka 查询授权。',false);
    await ask(target,'查另一个没有授权的工作室。',{...range('day','今天'),resourceId:'NOT-THE-STUDIO'},
        x=>x.includes('CORE_NATIVE_CAPABILITY_DENIED'),'没有另一工作室的授权。',false);
    const exact=await ask(target,'今天下午两点到三点半完整时段有空吗？',{command:'PreviewCalendar',query_json:JSON.stringify({
        mode:'exact',date:'今天',timeZone:'北京时间',resourceId:j.resourceId,windowStart:'14:00',windowEnd:'15:30',durationMinutes:90
    })},x=>x.includes('2026-10-12T06:00:00.000Z'),'14:00–15:30 可排，未确认。');
    assert.equal(exact.parsed.feasible,true);
    assert.deepEqual(j.calls(),{posts:start.posts,gets:start.gets+5});
    assert.deepEqual(frames,[]);
    assert.deepEqual(snapshot(j.db),facts);
    const rounds=provider.calls.length;
    await page.reload({waitUntil:'domcontentloaded'});await select(target);
    await formal(daily.work,dayPhrase);await formal(week.work,weekPhrase);
    assert.equal(provider.calls.length,rounds);
    assert.deepEqual(j.calls(),{posts:start.posts,gets:start.gets+5});
    assert.deepEqual(snapshot(j.db),facts);
    assert.deepEqual(errors,[]);
});
