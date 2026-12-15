'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash,randomBytes,generateKeyPairSync,sign}=require('node:crypto');
const fs=require('node:fs/promises');
const {resolve,join}=require('node:path');
const {pathToFileURL}=require('node:url');
const {tmpdir}=require('node:os');
const {BOX,coreFixture,host,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');
const pm=require(BOX+'/Plugin');
const state=require(BOX+'/modules/nativePluginState');
const { ApprovalReceiptAuthority,digest }=require(BOX+'/modules/approvalReceiptAuthority');
const { HumanClientAdmission }=require(BOX+'/modules/humanClientAdmission');
const { TrustedClientAuthorityStore }=require(BOX+'/modules/trustedClientAuthorityStore');
const { transcript }=require(BOX+'/modules/humanClientAdmissionCrypto');
const peer=process.env.JSO_TEST_ROOT;
const enabled=process.env.JSO_EXACT_CONFIRM_BROWSER==='1';
const load=file=>import(pathToFileURL(resolve(peer,file)).href);
const name='JsoPendingOrder';
const send=(res,message,finish_reason='stop')=>res.end(JSON.stringify({choices:[{message,finish_reason}]}));
const factSnapshot=db=>['schedule_items','schedule_item_tasks','scheduling_proposals','scheduling_proposal_decisions','operations','revision_counters','notification_outbox']
  .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all());
function call(res,id,command,args){
    return send(res,{role:'assistant',content:null,tool_calls:[{id,type:'function',function:{
        name:'vcptools',arguments:JSON.stringify({tool_name:name,command,...args})
    }}]},'tool_calls');
}

async function trustedHuman(root, workspace) {
    const registryRoot = join(root, 'trust'), anchorRoot = join(root, 'anchor');
    for (const child of [registryRoot, anchorRoot]) await fs.mkdir(child, { mode: 0o700 });
    const registry = { version: 1, hostAuthorityId: randomBytes(32).toString('base64url'), epoch: 0, clients: [] };
    await fs.writeFile(join(registryRoot, 'authority.json'), JSON.stringify(registry), { mode: 0o600 });
    await fs.writeFile(join(anchorRoot, 'anchor.json'), JSON.stringify({ version: 1, hostAuthorityId: registry.hostAuthorityId,
        highestCommittedAuthorityEpoch: 0, authorityHeadCommitment: digest(registry) }), { mode: 0o600 });
    const store = new TrustedClientAuthorityStore({ registryRoot, anchorRoot, testOnly: true });
    const authority = new ApprovalReceiptAuthority({ testOnly: true });
    const human = {};
    const admission = new HumanClientAdmission({ authority, store, trustedHostOrigin: 'https://fixture.invalid',
        humanIntentVerifier: event => event.context === human && event.decision === 'approve' });
    const keys = generateKeyPairSync('ed25519');
    const prove = proof => ({ nonceId: proof.nonceId,
        signature: sign(null, transcript(proof.boundFields).bytes, keys.privateKey).toString('base64url') });
    const enrollment = admission.begin({ protocolVersion: 1,
        publicKeySpki: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
    admission.recordEnrollmentDecision(enrollment.enrollmentId, 'approve', human);
    const session = admission.claim(enrollment.enrollmentId, prove(enrollment.proof));
    const approve = async (frame, changed = frame.args) => {
        const decision = { requestId: frame.requestId, decision: 'approve', targetDigest: digest(changed) };
        const request = { method: 'POST', path: '/fixture/approve', bodyDigest: digest(decision) };
        const info = {};
        const challenge = admission.httpChallenge(session.sessionId, request);
        assert.ok(admission.completeHttpRequest(info, session.sessionId, request, prove(challenge)));
        return pm.handleSignedHumanApproval(workspace, decision, authority, info);
    };
    const unregister = pm.registerTrustedHumanAuthority(workspace, authority);
    return { approve, rejectsOrdinary: frame => pm.handleSignedHumanApproval(workspace,
        { requestId: frame.requestId, decision: 'approve', targetDigest: digest(frame.args) }, authority,
        { coreWsBinding: { deviceId: 'ordinary' } }), close() { unregister(); } };
}

async function openPwa(t,f,target,root){
    const {X509Certificate}=require('node:crypto');
    const spki=createHash('sha256').update(new X509Certificate(f.certificate).publicKey.export({type:'spki',format:'der'})).digest('base64');
    const browser=await require(BOX+'/node_modules/puppeteer').launch({headless:true,executablePath:process.env.CHROME_BIN,
        userDataDir:join(root,'browser'),args:['--ignore-certificate-errors-spki-list='+spki,
            '--disable-background-networking','--no-first-run','--no-proxy-server',
            '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1']});
    t.after(()=>browser.close());
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.setRequestInterception(true);
    page.on('request',req=>{
        const url=new URL(req.url());
        return !['http:','https:','ws:','wss:'].includes(url.protocol)||url.origin===f.endpoint?req.continue():req.abort();
    });
    await page.setViewport({width:430,height:900,isMobile:true,hasTouch:true,deviceScaleFactor:1});
    const opened=()=>page.waitForFunction(key=>document.querySelector('#topic-select')?.value===key&&
        !document.querySelector('#message-text')?.disabled,{},target.key);
    await page.goto(f.endpoint+'/mobile/',{waitUntil:'domcontentloaded'});
    const {pairingCode}=f.core.remote.sessions.createCode(['shared:personal:read','shared:personal:execute']);
    await page.waitForSelector('#pair-code',{visible:true});
    await page.type('#pair-code',pairingCode);
    await page.waitForSelector('#pair-submit:not([disabled])');
    await page.click('#pair-submit');
    await page.waitForSelector(`#topic-select option[value="${target.key}"]`);
    await page.select('#topic-select',target.key);
    await opened();
    return {
        send:async text=>{
            const n=f.core.store.db.prepare('SELECT count(*) n FROM works WHERE conversation_id=?').get(target.key).n;
            await page.type('#message-text',text);
            await page.waitForSelector('#send:not([disabled])');await page.click('#send');
            await wait(()=>f.core.store.db.prepare('SELECT count(*) n FROM works WHERE conversation_id=?').get(target.key).n===n+1,'admit real PWA chat');
            return f.core.store.db.prepare('SELECT id FROM works WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1').get(target.key).id;
        },
        waiting:()=>page.waitForFunction(()=>document.querySelector('#history')?.innerText.includes('等待桌面审批')),
        formal:(workId,match)=>{
            const row=f.core.store.work(workId);assert.ok(row.reply_message_id);
            return page.waitForFunction((messageId,text)=>{
                const list=[...document.querySelectorAll('#history article.assistant[data-message-id]')].filter(node=>node.dataset.messageId===messageId);
                return list.length===1&&list[0].querySelector('.bubble')?.innerText.includes(text);
            },{},row.reply_message_id,match);
        },
        reload:async()=>{await page.reload({waitUntil:'domcontentloaded'});await opened();},
        snapshot:async label=>{
            const folder=process.env.JSO_EXACT_CONFIRM_RENDER_EVIDENCE;
            if(folder)await page.screenshot({path:join(folder,label+'.png')});
            assert.deepEqual(errors,[]);
        }
    };
}

test('Kaka PWA exact preview and bound trusted decision commit once after drop; ordinary and other data denied',
  {timeout:65000,skip:(!peer||!enabled)&&'Use isolated companion JSO and opt into browser'},async t=>{
    const [{fixture},{createOrder}]=await Promise.all([load('tests/support/agent-order-intake-fixture.mjs'),
      load('tests/support/first-launch-v3-fixture.mjs')]);
    const j=await fixture(t,undefined,{calendarNow:'2026-10-11T17:00:00Z'});
    const {result:{requestId}}=await createOrder(j,0);
    const rev=(await j.state()).revisions;
    await j.ok(`/api/v3/business/requests/${requestId}/duration`,{operationId:'EXACT-VCP-DURATION',requestId,
      expectedScheduleRevision:rev.scheduleRevision,expectedProjectionRevision:rev.projectionRevision,durationMinutes:30});
    await j.provision({capabilities:['calendar','schedule_exact']});
    const before=factSnapshot(j.db),beforeCalls=j.calls();
    const root=await fs.mkdtemp(join(tmpdir(),'vcp-jso-exact-confirm-'));
    const env={VCP_NATIVE_PLUGIN_STATE_DIR:join(root,'plugins'),VCP_JSO_KAKA_OWNER:'fixture-kaka',
        VCP_JSO_PENDING_ORDER_BINDING_FILE:join(root,'binding.json')};
    await fs.mkdir(env.VCP_NATIVE_PLUGIN_STATE_DIR,{mode:0o700});Object.assign(process.env,env);
    const prior={ws:pm.webSocketServer,approvals:pm.toolApprovalManager.config};
    const frames=[];
    const ws={broadcast(frame){if(frame.type==='tool_approval_request')frames.push(frame.data);},cancelVcpLogApprovalCache(){}};
    t.after(async()=>{
      await pm.shutdownAllPlugins();pm.toolApprovalManager.shutdown();
      require(BOX+'/modules/toolCallRecordStore').shutdown();
      pm.webSocketServer=prior.ws;pm.toolApprovalManager.config=prior.approvals;
      for(const key of Object.keys(env))delete process.env[key];
    });
    const bind=capabilities=>fs.writeFile(env.VCP_JSO_PENDING_ORDER_BINDING_FILE,JSON.stringify({
      ownerId:'fixture-kaka',endpoint:j.endpoint,privateKeyPkcs8:j.privateKeyPkcs8,resourceIds:[j.resourceId],capabilities,
      expiresAt:Date.now()+180000
    }),{mode:0o600});
    await bind(['calendar','schedule_exact']);
    const manifest=JSON.parse(await fs.readFile(join(BOX,'Plugin',name,'plugin-manifest.json.block')));
    await state.write(name,{name,contract:state.contract(manifest),enabled:true});
    assert.equal((await pm.loadPlugins()).ok,true);
    // The normal signed approval channel is required.
    pm.toolApprovalManager.config={...prior.approvals,enabled:true,approveAll:false};
    pm.webSocketServer=ws;
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider,{webSocketServer:ws}).chat,{root});
    await fs.writeFile(join(root,'core','native-capability-grants.json'),JSON.stringify({version:2,workspace:f.workspace,
      agents:{'fixture-kaka':{jsoResources:[j.resourceId]}}}),{mode:0o600});
    const target=await f.define({ownerId:'fixture-kaka',config:{name:'Kaka',model:'synthetic',streamOutput:false,
      systemPrompt:'Synthetic exact scheduling test. {{VCPJsoPendingOrder}}',executionPolicy:{enableVcpToolInjection:true}}});
    const readOnly=await f.mobile(['read']);
    await readOnly.call(target.route+'/send',{requestId:'readonly-deny',text:'do not apply'},403);
    const human=await trustedHuman(root,f.workspace);t.after(human.close);
    const renderer=await openPwa(t,f,target,root);
    const spec={requestId,resourceId:j.resourceId,date:'2026-10-12',timeZone:'北京时间',windowStart:'14:00',windowEnd:'14:30'};
    const invocation=(workId,status)=>f.core.store.db.prepare('SELECT result_json FROM work_invocations WHERE work_id=? ORDER BY rowid')
      .all(workId).map(r=>r.result_json&&JSON.parse(r.result_json)).find(r=>r?.state===status);
    const receiptText='JSO 已核实 14:00–14:30 正式排上，缓冲至 14:50。';
    let prepared,stage=0;
    provider.setReply((body,res)=>{
      if(stage++===0){
        assert.match(JSON.stringify(body.messages),/PrepareExactSchedule/);
        return call(res,'fixture-read','PrepareExactSchedule',spec);
      }
      const id=f.core.store.db.prepare('SELECT id FROM works WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1').get(target.key).id;
      if(stage===2){
        prepared=invocation(id,'exact_preview').preview;
        return call(res,'fixture-commit','CommitExactSchedule',prepared);
      }
      if(stage===3){
        const result=invocation(id,'scheduled');
        assert.equal(result?.state,'scheduled',JSON.stringify(result));
        // Deliberate redundant request after a lost POST body and verified GET
        // must not trigger another confirmation or dispatch.
        return call(res,'fixture-double','CommitExactSchedule',prepared);
      }
      return send(res,{role:'assistant',content:receiptText});
    });
    const workId=await renderer.send('请正式把 '+requestId+' 排到 2026-10-12 北京时间 14:00 到 14:30，只排这一张。');
    await wait(()=>frames.length===1,'one native trusted approval');
    await renderer.waiting();
    const frame=frames[0];
    assert.equal(frame.requiresTrustedHumanAuthorization,true);
    assert.equal(frame.workId,workId);
    assert.equal(frame.args.command,'CommitExactSchedule');
    assert.equal(frame.args.requestId,requestId);
    assert.equal(frame.args.windowStart,'14:00');
    assert.equal(frame.args.bufferAfterMinutes,20);
    assert.deepEqual(j.calls(),{gets:beforeCalls.gets+1,posts:beforeCalls.posts});
    assert.equal(await human.rejectsOrdinary(frame),false);
    assert.equal(await human.approve(frame,{...frame.args,windowStart:'14:05'}),false);
    assert.deepEqual(factSnapshot(j.db),before);
    j.drop();
    assert.equal(await human.approve(frame),true);
    await wait(()=>f.core.store.work(workId).status==='completed','lost confirmation response settled by readback');
    await renderer.formal(workId,receiptText);
    assert.equal(frames.length,1);
    assert.equal(await human.approve(frame),false);
    const accepted=invocation(workId,'scheduled');
    assert.equal(accepted.receipt.requestId,requestId);
    assert.equal(accepted.receipt.plannedStart,'2026-10-12T06:00:00.000Z');
    assert.equal(accepted.receipt.plannedEnd,'2026-10-12T06:30:00.000Z');
    assert.equal(accepted.receipt.currentScheduleState,'confirmed');
    assert.equal(accepted.receipt.localStart,'2026-10-12T14:00:00.000+08:00');
    assert.equal(accepted.receipt.localReservedUntil,'2026-10-12T14:50:00.000+08:00');
    assert.deepEqual(j.calls(),{gets:beforeCalls.gets+2,posts:beforeCalls.posts+1});
    assert.equal(j.db.prepare('SELECT count(*) n FROM schedule_items').get().n,1);
    assert.equal(j.db.prepare('SELECT count(*) n FROM notification_outbox').get().n,0);
    const after=factSnapshot(j.db), providerCount=provider.calls.length;
    await renderer.reload();await renderer.formal(workId,receiptText);
    assert.equal(provider.calls.length,providerCount);
    assert.deepEqual(j.calls(),{gets:beforeCalls.gets+2,posts:beforeCalls.posts+1});
    assert.deepEqual(factSnapshot(j.db),after);
    await renderer.snapshot('exact-confirm');
});
