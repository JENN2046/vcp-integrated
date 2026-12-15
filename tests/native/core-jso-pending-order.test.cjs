'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { randomBytes, createHash, generateKeyPairSync, sign, verify } = require('node:crypto');
const fs = require('node:fs/promises');
const { resolve, join } = require('node:path');
const { tmpdir } = require('node:os');
const { pathToFileURL } = require('node:url');
const { BOX, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');
const name = 'JsoPendingOrder';
const file = join(BOX, 'Plugin', name, 'plugin-manifest.json.block');
const native = require(join(BOX, 'modules/requestExecutionContext'));
const pm = require(join(BOX, 'Plugin'));
const state = require(join(BOX, 'modules/nativePluginState'));
const { createWorkAuthority } = require(join(BOX, 'core/nativeCapabilityGrants'));
const { ApprovalReceiptAuthority, digest } = require(join(BOX, 'modules/approvalReceiptAuthority'));
const { HumanClientAdmission } = require(join(BOX, 'modules/humanClientAdmission'));
const { TrustedClientAuthorityStore } = require(join(BOX, 'modules/trustedClientAuthorityStore'));
const { transcript } = require(join(BOX, 'modules/humanClientAdmissionCrypto'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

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
    const approve = async frame => {
        const decision = { requestId: frame.requestId, decision: 'approve', targetDigest: digest(frame.args) };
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

async function syntheticAuthority(t) {
    // A separate contract server runs by default; the pairing acceptance
    // uses JSO's actual v3 application, real HTTP route, SQLite and uploads.
    const peer = process.env.JSO_TEST_ROOT;
    if (peer) {
        const { fixture } = await import(pathToFileURL(resolve(peer, 'tests/support/agent-order-intake-fixture.mjs')));
        return fixture(t);
    }
    const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGUlEQVQokWNgWOVCGmIY1eAyGkqrhmnSAABEZO4BnxR3LQAAAABJRU5ErkJggg==', 'base64');
    const original = { sourceId: 'attachment_' + hash(image), name: 'fixture.png', type: 'image/png', sha256: hash(image) };
    const resourceId = 'R1', keys = generateKeyPairSync('ed25519');
    const privateKeyPkcs8 = keys.privateKey.export({type:'pkcs8',format:'der'}).toString('base64url');
    const input = { submission: { schemaVersion: 3, operationId: 'SYNTHETIC-FIXTURE', productionType: '平面', uploadIds: [] } };
    let drop = false, reply, posts = 0, gets = 0;
    const server = createServer(async (req, res) => {
        assert.equal(req.url, '/api/v3/agent/order-intake/' + input.submission.operationId);
        const [encoded, sig] = req.headers.authorization.slice(7).split('.');
        const payload = Buffer.from(encoded, 'base64url');
        assert.equal(verify(null, payload, keys.publicKey, Buffer.from(sig, 'base64url')), true);
        const claim = JSON.parse(payload);
        assert.equal(claim.ownerId, 'fixture-kaka');
        assert.equal(claim.purpose, 'jso-pending-order-v1');
        assert.equal(claim.method, req.method);
        assert.deepEqual(claim.resourceIds, [resourceId]);
        if (req.method === 'GET') {
            gets++;
            return res.end(JSON.stringify(reply || { ok: true, state: 'not_observed' }));
        }
        posts++;
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks)), {
            submission: input.submission, images: [{ ...original, data: image.toString('base64') }]
        });
        assert.equal(claim.intentDigest, 'sha256:' + digest({submission:input.submission,images:[original]}));
        const receipt = { ok: true, actor: 'vcp-kaka:fixture-kaka', operationId: input.submission.operationId,
            requestId: 'REQ-11111111-1111-1111-1111-111111111111' };
        reply = { ...receipt, state: 'created', currentState: 'pending_schedule',
            attachments: [{ id: 'UP-11111111111111111', name: original.name }], receipt };
        if (drop) return req.socket.destroy();
        res.end(JSON.stringify(reply));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return { resourceId, input, image, privateKeyPkcs8, content: original, endpoint: 'http://127.0.0.1:' + server.address().port + '/api/v3/agent/order-intake',
        drop: () => { drop = true; }, calls: () => ({ posts, gets }) };
}

function nativeRequest(command, args) {
    return ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」' + name + '「末」,',
        'command:「始」' + command + '「末」,', ...Object.entries(args).map(([key, val]) => key + ':「始」' + val + '「末」,'),
        '<<<[END_TOOL_REQUEST]>>>'].join('\n');
}
function reply(res, content) {
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
}

test('default-off managed plugin; one signed Work upload + pending create, dropped response reconciled without re-POST', { timeout: 40000 }, async t => {
    const j = await syntheticAuthority(t);
    const root = await fs.mkdtemp(join(tmpdir(), 'vcp-jso-kaka-create-'));
    const manifest = JSON.parse(await fs.readFile(file));
    const pluginState = join(root, 'plugins');
    await fs.mkdir(pluginState, { mode: 0o700 });
    const cfg = pm.toolApprovalManager.config, ws = pm.webSocketServer;
    const owner = 'fixture-kaka';
    process.env.VCP_JSO_KAKA_OWNER = owner;
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR = pluginState;
    process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE = join(root, 'binding.json');
    t.after(async () => {
        pm.toolApprovalManager.config = cfg;
        pm.webSocketServer = ws;
        await pm.shutdownAllPlugins();
        delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        delete process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE;
        delete process.env.VCP_JSO_KAKA_OWNER;
    });
    const load = async () => assert.equal((await pm.loadPlugins()).ok, true);
    await load();
    assert.ok(!pm.getPlugin(name));
    const toggle = async enabled => {
        await state.write(name, { name, contract: state.contract(manifest), enabled });
        await load();
    };
    await toggle(true);
    assert.ok(pm.getPlugin(name));
    pm.toolApprovalManager.config = { ...cfg, enabled: true, approveAll: false };
    const frames = [];
    pm.webSocketServer = { broadcast(frame) { if (frame.type === 'tool_approval_request') frames.push(frame.data); },
        cancelVcpLogApprovalCache() {} };
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const f = await coreFixture(t, chat, { root });
    const human = await trustedHuman(root, f.workspace);
    t.after(human.close);
    const readArgs = { operationId: j.input.submission.operationId };
    const createArgs = { ...readArgs, submission_json: JSON.stringify(j.input.submission),
        attachment_ids_json: JSON.stringify([j.content.sourceId]) };
    await fs.writeFile(join(root, 'core', 'native-capability-grants.json'), JSON.stringify({ version: 2, workspace: f.workspace,
        agents: { [owner]: { jsoResources: [j.resourceId] }, other: { jsoResources: [j.resourceId] } } }), { mode: 0o600 });
    await fs.writeFile(process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE, JSON.stringify({
        ownerId: owner, endpoint: j.endpoint, privateKeyPkcs8: j.privateKeyPkcs8,
        resourceIds: [j.resourceId], expiresAt: Date.now() + 180000 }), { mode: 0o600 });
    await j.provision?.();
    const { route } = await f.define({ ownerId: owner, config: { name: 'Kaka', model: 'synthetic',
        systemPrompt: 'Isolated fixture', streamOutput: false } });
    const phone = await f.mobile();
    const { uploadId } = await phone.call(route + '/attachments/uploads', { requestId: 'original-image', name: j.content.name,
        type: j.content.type, size: j.image.length, expectedHash: j.content.sha256 }, 201);
    await phone.call(route + '/attachments/uploads/' + uploadId + '/chunks', { offset: 0, data: j.image.toString('base64') });
    const image = await phone.call(route + '/attachments/uploads/' + uploadId + '/finish', {});
    assert.equal(image.hash, j.content.sha256);
    let configure;
    const configured = new Promise(resolve => { configure = resolve; });
    provider.setReply((body, res) => {
        if (provider.calls.length === 1) {
            configured.then(() => reply(res, nativeRequest('CreatePendingOrder', createArgs)));
        } else {
            const text = JSON.stringify(body.messages);
            const requestId = text.match(/REQ-[a-f0-9-]{36}/u)?.[0];
            if (!requestId || !text.includes(j.content.name)) return reply(res, 'Fixture did not receive an order receipt.');
            return reply(res, '已建待排工单 '+requestId+'，附件 '+j.content.name+'。');
        }
    });
    const admitted = await phone.call(route + '/send', { requestId: 'pending-order-work',
        text: 'Fixture only: approved image and open order, no schedule.', attachments: [uploadId] }, 202);
    const workId = admitted.workId;
    const auth = (fn, agent = owner, work = workId, overrides = {}) => native.runCoreTurn({
        workId: work, workspace: f.workspace, clientKind: 'desktop', privateOwnerTurn: true, signal: new AbortController().signal, fence() {}, observe() {},
        coreNativeAuthority: createWorkAuthority(() => ({ jsoResources: [j.resourceId] }), f.workspace, agent, () => {}),
        ...overrides
    }, fn);
    const tool = pm.getServiceModule(name);
    const create = { command: 'CreatePendingOrder', ...createArgs };
    await assert.rejects(pm.processToolCall(name, create), { code: 'CORE_TRUSTED_APPROVAL_UNAVAILABLE' });
    await assert.rejects(auth(() => pm.processToolCall(name, create), 'other'), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    await assert.rejects(auth(() => pm.processToolCall(name, create), owner, 'wrong-work'), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    await assert.rejects(auth(() => pm.processToolCall(name, { ...create, path: '/not-authorized' })),
        { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    await assert.rejects(auth(() => tool.processToolCall(create)), { code: 'CORE_TRUSTED_APPROVAL_REQUIRED' });
    assert.deepEqual(j.calls(), { posts: 0, gets: 0 });
    j.drop();
    configure();
    await wait(() => frames.length === 1 || ['failed','completed','needs_reconciliation'].includes(f.core.store.work(workId)?.status),
        'signed intent, before external dispatch');
    assert.equal(frames.length, 1, 'Native execution must request human approval, Work error: ' + f.core.store.work(workId)?.error_code);
    const frame = frames[0];
    assert.equal(frame.requiresTrustedHumanAuthorization, true);
    assert.equal(frame.workId, workId);
    assert.equal(await human.rejectsOrdinary(frame), false);
    assert.deepEqual(j.calls(), { posts: 0, gets: 0 });
    assert.equal(await human.approve(frame), true);
    await wait(() => f.core.store.work(workId)?.status === 'completed', 'Core must publish final reply');
    const ledger = f.core.store.db.prepare('SELECT status,result_json FROM work_invocations WHERE work_id=?').all(workId);
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].status, 'returned');
    const result = JSON.parse(ledger[0].result_json);
    assert.equal(result.currentState, 'pending_schedule');
    assert.deepEqual(result.attachments.map(x => x.name), [j.content.name]);
    assert.match(result.requestId, /^REQ-/);
    const final = f.core.store.db.prepare('SELECT content FROM messages WHERE id=?').get(f.core.store.work(workId).reply_message_id);
    assert.ok(final?.content?.includes(result.requestId) && final?.content?.includes(j.content.name));
    assert.deepEqual(j.calls(), { posts: 1, gets: 1 });
    if (j.db) {
        assert.equal(j.db.prepare('SELECT COUNT(*) n FROM requests_v2 WHERE id=?').get(result.requestId).n, 1);
        assert.equal(j.db.prepare('SELECT COUNT(*) n FROM uploads WHERE claimed_task_id=? AND sha256=?').get(result.requestId, j.content.sha256).n, 1);
        assert.equal(j.db.prepare('SELECT COUNT(*) n FROM schedule_items').get().n, 0);
    }
    assert.equal(await human.approve(frame), false);
    await assert.rejects(auth(() => pm.processToolCall(name, { command: 'ReadOrderReceipt', ...readArgs }), owner, 'non-private-followup',
        { privateOwnerTurn: false }), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    const recovered = await auth(() => pm.processToolCall(name, { command: 'ReadOrderReceipt', ...readArgs }), owner, 'followup-work');
    assert.equal(recovered.receipt.requestId, result.requestId);
    assert.deepEqual(j.calls(), { posts: 1, gets: 2 });
    // A historical attachment is visible in model context but is not
    // transferable by a new Work that doesn't attach/authorize the original.
    const previousCalls = provider.calls.length;
    provider.setReply((_body, res) => reply(res, provider.calls.length === previousCalls + 1
        ? nativeRequest('CreatePendingOrder', createArgs) : 'No new order was submitted.'));
    const second = await phone.call(route + '/send', { requestId: 'wrong-work-same-attachment',
        text: 'Fixture: rendering history does not authorize reuse.' }, 202);
    await wait(() => ['completed','failed'].includes(f.core.store.work(second.workId)?.status), 'history-only attachment denied');
    assert.equal(frames.length, 1);
    assert.deepEqual(j.calls(), { posts: 1, gets: 2 });
    await fs.chmod(process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE, 0o644);
    await assert.rejects(auth(() => pm.processToolCall(name, { command: 'ReadOrderReceipt', ...readArgs })),
        {code: 'CORE_NATIVE_CAPABILITY_DENIED'});
    await toggle(false);
    assert.ok(!pm.getPlugin(name));
});

async function item2Authority(t,operationId){
    const peer=process.env.JSO_TEST_ROOT;
    if(peer){
        const {fixture}=await import(pathToFileURL(resolve(peer,'tests/support/agent-order-intake-fixture.mjs')));
        const j=await fixture(t,undefined,{calendarNow:'2026-10-11T17:00:00Z'});
        await j.provision({capabilities:['create','calendar','edit']});
        const created=await j.call(j.input);
        assert.equal(created.body.state,'created');
        return {...j,requestId:created.body.requestId};
    }
    const keys=generateKeyPairSync('ed25519'),resourceId='R1';
    const requestId='REQ-11111111-1111-1111-1111-111111111111';
    const privateKeyPkcs8=keys.privateKey.export({type:'pkcs8',format:'der'}).toString('base64url');
    let drop=false,posts=0,gets=0,changes;
    const server=createServer(async(req,res)=>{
        const [encoded,sig]=req.headers.authorization.slice(7).split('.');
        const proof=Buffer.from(encoded,'base64url');
        assert.equal(verify(null,proof,keys.publicKey,Buffer.from(sig,'base64url')),true);
        const claim=JSON.parse(proof),url=new URL(req.url,'http://localhost');
        assert.equal(claim.ownerId,'fixture-kaka');
        assert.equal(claim.method,req.method);
        assert.deepEqual(claim.resourceIds,[resourceId]);
        res.setHeader('Content-Type','application/json');
        if(req.method==='GET')gets++;
        const query=url.searchParams.has('query')?JSON.parse(url.searchParams.get('query')):null;
        if(query)assert.equal(claim.intentDigest,'sha256:'+digest(query));
        if(claim.purpose==='jso-calendar-preview-v1'){
            assert.equal(req.method,'GET');
            assert.equal(url.pathname,'/api/v3/agent/order-intake/preview_calendar');
            assert.equal(query.date,'今天');
            const {resourceId,date,timeZone,...requested}=query;
            return res.end(JSON.stringify({ok:true,resourceId,date:'2026-10-12',businessTimeZone:'Asia/Shanghai',requested,
                estimated:true,feasible:true,slot:{start:'2026-10-12T06:00:00.000Z',end:'2026-10-12T07:30:00.000Z',
                    reservedUntil:'2026-10-12T07:50:00.000Z',bufferMinutes:20}}));
        }
        assert.equal(url.pathname,'/api/v3/agent/order-intake/'+operationId+'/edit');
        if(claim.purpose==='jso-order-inspect-v1'){
            assert.equal(req.method,'GET');
            assert.equal(query.requestId,requestId);
            return res.end(JSON.stringify({ok:true,requestId,shootingInstructions:'原需求',deliverableCount:1,
                expectedScheduleRevision:1,expectedProjectionRevision:2}));
        }
        assert.equal(claim.purpose,'jso-order-edit-v1');
        if(req.method==='POST'){
            posts++;
            const chunks=[];
            for await(const chunk of req)chunks.push(chunk);
            const body=JSON.parse(Buffer.concat(chunks));
            assert.equal(claim.intentDigest,'sha256:'+digest(body));
            assert.deepEqual(body,{operationId,requestId,expectedProjectionRevision:2,expectedScheduleRevision:1,
                shootingInstructions:'只改标注区域',deliverableCount:4});
            changes={shootingInstructions:body.shootingInstructions,deliverableCount:body.deliverableCount};
            if(drop)return req.socket.destroy();
        }
        return res.end(JSON.stringify({ok:true,state:'edited',operationId,requestId,
            receipt:{ok:true,operationId,requestId,actor:'vcp-kaka:fixture-kaka',changes}}));
    }).listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
    return {resourceId,requestId,privateKeyPkcs8,endpoint:'http://127.0.0.1:'+server.address().port+'/api/v3/agent/order-intake',
        drop:()=>{drop=true;},calls:()=>({posts,gets})};
}

test('calendar stays unapproved/read-only; exact pending edit single approval and lost-result client reply', {timeout:40000},async t=>{
    const operationId='ONLY-EDIT-ISOLATED';
    const j=await item2Authority(t,operationId);
    const root=await fs.mkdtemp(join(tmpdir(),'vcp-jso-calendar-edit-'));
    const manifest=JSON.parse(await fs.readFile(file));
    const pluginState=join(root,'plugins');
    await fs.mkdir(pluginState,{mode:0o700});
    const owner='fixture-kaka';
    const config=pm.toolApprovalManager.config,ws=pm.webSocketServer;
    process.env.VCP_JSO_KAKA_OWNER=owner;
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=pluginState;
    process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE=join(root,'binding.json');
    t.after(async()=>{
        pm.toolApprovalManager.config=config;
        pm.webSocketServer=ws;
        await pm.shutdownAllPlugins();
        delete process.env.VCP_JSO_KAKA_OWNER;
        delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        delete process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE;
    });
    await state.write(name,{name,contract:state.contract(manifest),enabled:true});
    assert.equal((await pm.loadPlugins()).ok,true);
    pm.toolApprovalManager.config={...config,enabled:true,approveAll:false};
    const frames=[];
    pm.webSocketServer={broadcast(frame){if(frame.type==='tool_approval_request')frames.push(frame.data);},cancelVcpLogApprovalCache(){}};
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat,{root});
    const human=await trustedHuman(root,f.workspace);
    t.after(human.close);
    await fs.writeFile(join(root,'core','native-capability-grants.json'),JSON.stringify({version:2,workspace:f.workspace,
        agents:{[owner]:{jsoResources:[j.resourceId]},other:{jsoResources:[j.resourceId]}}}),{mode:0o600});
    const binding={ownerId:owner,endpoint:j.endpoint,privateKeyPkcs8:j.privateKeyPkcs8,
        resourceIds:[j.resourceId],expiresAt:Date.now()+180000};
    const setBinding=(capabilities,resourceIds=binding.resourceIds)=>fs.writeFile(process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE,JSON.stringify({...binding,resourceIds,...(capabilities&&{capabilities})}),
        {mode:0o600});
    await setBinding();
    const call=(cmd,args,agent=owner,resourceIds=[j.resourceId])=>native.runCoreTurn({workId:'isolated-work',workspace:f.workspace,clientKind:'desktop',privateOwnerTurn:true,
        signal:new AbortController().signal,fence(){},observe(){},
        coreNativeAuthority:createWorkAuthority(()=>({jsoResources:resourceIds}),f.workspace,agent,()=>{})},
    ()=>pm.processToolCall(name,{command:cmd,...args}));
    const requestId=j.requestId;
    const current=()=>j.calls();
    const baseline=current();
    await assert.rejects(call('PrepareOrderEdit',{operationId,requestId}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    await setBinding(['calendar','edit']);
    const query={resourceId:j.resourceId,date:'今天',timeZone:'北京时间',windowStart:'14:00',windowEnd:'15:30',
        durationMinutes:90,mode:'exact'};
    const args={query_json:JSON.stringify(query)};
    await assert.rejects(call('PreviewCalendar',args,'other'),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    await assert.rejects(call('PreviewCalendar',{query_json:JSON.stringify({...query,resourceId:'OUTSIDE'})}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    const flat = {date:'今天', windowStart:'14:00', windowEnd:'15:30',durationMinutes:'90',mode:'exact'};
    await assert.rejects(call('PreviewCalendar',{...flat,resourceId:'OUTSIDE'}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    await assert.rejects(call('PreviewCalendar',{...flat,...args}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    assert.equal((await call('PreviewCalendar',{...flat,durationMinutes:'90 minutes'})).code,'JSO_CALENDAR_INPUT_INVALID');
    await setBinding(['calendar','edit'],[j.resourceId,'R2']);
    const ambiguous=(await call('PreviewCalendar',flat,owner,[j.resourceId,'R2']));
    assert.deepEqual({ok:ambiguous.ok,code:ambiguous.code,authorizedResourceIds:ambiguous.authorizedResourceIds},{ok:false,code:'JSO_CALENDAR_RESOURCE_REQUIRED',authorizedResourceIds:[j.resourceId,'R2']});
    await setBinding(['calendar','edit']);
    assert.deepEqual(current(),baseline);
    const {route}=await f.define({ownerId:owner,config:{name:'Kaka',model:'synthetic',systemPrompt:'Local synthetic preview and edit. {{VCPJsoPendingOrder}}',streamOutput:false,executionPolicy:{enableVcpToolInjection:true}}});
    const phone=await f.mobile();
    const workReply=workId=>f.core.store.db.prepare('SELECT content FROM messages WHERE id=?').get(f.core.store.work(workId).reply_message_id)?.content;
    const ledger=workId=>f.core.store.db.prepare('SELECT status,result_json FROM work_invocations WHERE work_id=? ORDER BY rowid').all(workId)
        .map(row=>({status:row.status,result:JSON.parse(row.result_json)}));
    let round=0;
    provider.setReply((body,res)=>{
        if(round++===0) {
            assert.equal(body.tools?.[0]?.function?.name,'vcptools');
            assert.ok(body.messages.some(message => typeof message.content === 'string' && message.content.includes('明天下午两点到六点找一个小时拍摄')));
            const instructions=body.messages.map(message=>message.content).filter(content=>typeof content==='string').join('\n');
            assert.match(instructions,/date \(string, 必填\)/);
            assert.match(instructions,/resourceId \(string, 可选\)/);
            assert.match(instructions,/durationMinutes \(integer, 必填\)/);
            return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,tool_calls:[{
                id:'call_preview_fixture',type:'function',function:{name:'vcptools',
                    arguments:JSON.stringify({tool_name:name,command:'PreviewCalendar',...flat,durationMinutes:90})}
            }]},finish_reason:'tool_calls'}]}));
        }
        const known=JSON.stringify(body.messages).includes('2026-10-12T06:00:00.000Z')&&
            JSON.stringify(body.messages).includes('2026-10-12T07:30:00.000Z');
        return reply(res,known?'2026-10-12 北京时间 14:00–15:30 可排，尚未排期。':'没有拿到确定的档期。');
    });
    const preview=await phone.call(route+'/send',{requestId:'preview-calendar-fixture',
        text:'今天下午两点到三点半能连拍一个半小时吗？只查。'},202);
    await wait(()=>f.core.store.work(preview.workId)?.status==='completed','read-only preview completes');
    assert.match(workReply(preview.workId),/14:00–15:30 可排，尚未排期/);
    assert.equal(ledger(preview.workId)[0].result.feasible,true);
    assert.equal(frames.length,0);
    assert.deepEqual(current(),{posts:baseline.posts,gets:baseline.gets+1});
    // Same original legacy wire format, including explicit timezone.
    assert.equal((await call('PreviewCalendar',args)).feasible,true);
    // A harmless correlation ID is ignored only by this read command.
    assert.equal((await call('PreviewCalendar',{...flat,operationId:'calendar-prompt-fixture'})).feasible,true);
    assert.deepEqual(current(),{posts:baseline.posts,gets:baseline.gets+3});

    round=0;
    provider.setReply((body,res)=>{
        if(round++===0)return reply(res,nativeRequest('PrepareOrderEdit',{operationId,requestId}));
        const trail=JSON.stringify(body.messages).replaceAll('\\','');
        if(round===2){
            const expectedProjectionRevision=Number(/"expectedProjectionRevision":\s*(\d+)/u.exec(trail)?.[1]);
            const expectedScheduleRevision=Number(/"expectedScheduleRevision":\s*(\d+)/u.exec(trail)?.[1]);
            if(!Number.isSafeInteger(expectedProjectionRevision)||!Number.isSafeInteger(expectedScheduleRevision))
                return reply(res,'没有查到可修改版本。');
            return reply(res,nativeRequest('EditPendingOrder',{operationId,edit_json:JSON.stringify({operationId,requestId,
                expectedProjectionRevision,expectedScheduleRevision,shootingInstructions:'只改标注区域',deliverableCount:4})}));
        }
        return reply(res,/"state"\s*:\s*"edited"/u.test(trail)&&trail.includes(requestId)
            ? 'JSO 已核对 '+requestId+'：只改标注区域，成片 4 张，未排期。':'未拿到正式修改回执。');
    });
    const edited=await phone.call(route+'/send',{requestId:'pending-edit-fixture',
        text:'把 '+requestId+' 的拍摄简述改为只改标注区域、成片改成 4 张，不要排期。'},202);
    await wait(()=>frames.length===1||['failed','completed'].includes(f.core.store.work(edited.workId)?.status),'only write requests a human approval');
    assert.equal(frames.length,1);
    assert.equal(frames[0].workId,edited.workId);
    assert.equal(frames[0].requiresTrustedHumanAuthorization,true);
    assert.equal(await human.rejectsOrdinary(frames[0]),false);
    assert.deepEqual(current(),{posts:baseline.posts,gets:baseline.gets+4});
    j.drop();
    assert.equal(await human.approve(frames[0]),true);
    await wait(()=>f.core.store.work(edited.workId)?.status==='completed','formal edit receipt returned and published');
    assert.match(workReply(edited.workId),/成片 4 张，未排期/,JSON.stringify({ledger:ledger(edited.workId),calls:current()}));
    assert.ok(workReply(edited.workId).includes(requestId));
    const results=ledger(edited.workId);
    assert.deepEqual(results.map(row=>row.status),['returned','returned']);
    assert.equal(results[1].result.state,'edited');
    assert.deepEqual(results[1].result.changes,{shootingInstructions:'只改标注区域',deliverableCount:4});
    assert.deepEqual(current(),{posts:baseline.posts+1,gets:baseline.gets+5});
    if(j.db){
        assert.equal(j.db.prepare("SELECT count(*) n FROM operations WHERE kind='business.order.kaka-edit.v1'").get().n,1);
        assert.equal(j.db.prepare('SELECT count(*) n FROM uploads WHERE claimed_task_id=?').get(requestId).n,1);
        assert.equal(j.db.prepare('SELECT count(*) n FROM schedule_items').get().n,0);
    }
    assert.equal(await human.approve(frames[0]),false);
    const receipt=await call('ReadOrderEditReceipt',{operationId});
    assert.equal(receipt.requestId,requestId);
    assert.deepEqual(current(),{posts:baseline.posts+1,gets:baseline.gets+6});
});

async function stage3Pwa(t,f,target,root){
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
            const folder=process.env.JSO_STAGE3_RENDER_EVIDENCE;
            if(folder)await page.screenshot({path:join(folder,label+'.png')});
            assert.deepEqual(errors,[]);
        }
    };
}

test('paired JSO: private reschedule suggestion, independent shooting/registration facts and one owner approval',
  {timeout:45000,skip:!process.env.JSO_TEST_ROOT&&'Run with the isolated companion JSO checkout'},async t=>{
    const {fixtureItem3,share,date,abilities}=await import(pathToFileURL(resolve(process.env.JSO_TEST_ROOT,'tests/support/agent-jso-item3-fixture.mjs')).href);
    const j=await fixtureItem3(t);
    await j.complete();
    const root=await fs.mkdtemp(join(tmpdir(),'vcp-jso-progress-delivery-'));
    const manifest=JSON.parse(await fs.readFile(file));
    const pluginState=join(root,'plugins');
    await fs.mkdir(pluginState,{mode:0o700});
    const owner='fixture-kaka', config=pm.toolApprovalManager.config, ws=pm.webSocketServer;
    process.env.VCP_JSO_KAKA_OWNER=owner;
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=pluginState;
    process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE=join(root,'binding.json');
    t.after(async()=>{
        pm.toolApprovalManager.config=config;
        pm.webSocketServer=ws;
        await pm.shutdownAllPlugins();
        delete process.env.VCP_JSO_KAKA_OWNER;
        delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
        delete process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE;
    });
    await state.write(name,{name,contract:state.contract(manifest),enabled:true});
    assert.equal((await pm.loadPlugins()).ok,true);
    pm.toolApprovalManager.config={...config,enabled:true,approveAll:false};
    const frames=[];
    pm.webSocketServer={broadcast(frame){if(frame.type==='tool_approval_request')frames.push(frame.data);},cancelVcpLogApprovalCache(){}};
    const provider=await localProvider(t);
    const f=await coreFixture(t,host(provider).chat,{root});
    const human=await trustedHuman(root,f.workspace);t.after(human.close);
    await fs.writeFile(join(root,'core','native-capability-grants.json'),JSON.stringify({version:2,workspace:f.workspace,
        agents:{[owner]:{jsoResources:[j.resourceId]},other:{jsoResources:[j.resourceId]}}}),{mode:0o600});
    const binding={ownerId:owner,endpoint:j.endpoint,privateKeyPkcs8:j.privateKeyPkcs8,
        resourceIds:[j.resourceId],expiresAt:Date.now()+180000,capabilities:abilities};
    await fs.writeFile(process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE,JSON.stringify(binding),{mode:0o600});
    const call=(cmd,args,privateOwnerTurn,agent=owner)=>native.runCoreTurn({workId:'synthetic-followup',workspace:f.workspace,clientKind:'desktop',
        privateOwnerTurn,signal:new AbortController().signal,fence(){},observe(){},
        coreNativeAuthority:createWorkAuthority(()=>({jsoResources:[j.resourceId]}),f.workspace,agent,()=>{})},
    ()=>pm.processToolCall(name,{command:cmd,...args}));
    await assert.rejects(call('ReadShootingProgress',{requestId:j.linkedId},false),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    await assert.rejects(call('ReadShootingProgress',{requestId:j.linkedId},true,'other'),{code:'CORE_NATIVE_CAPABILITY_DENIED'});

    const target=await f.define({ownerId:owner,config:{name:'Kaka',model:'synthetic',systemPrompt:'Isolated native JSO tool provider stub',streamOutput:false}});
    const renderer=process.env.JSO_STAGE3_RENDERER==='1'?await stage3Pwa(t,f,target,root):null;
    const phone=renderer?null:await f.mobile();
    const originalCalls=j.calls(), originalSchedule=j.db.prepare('SELECT * FROM schedule_items').all();
    const originalOutbox=j.db.prepare('SELECT * FROM notification_outbox').all();
    const inHistory=id=>f.core.store.db.prepare('SELECT content FROM messages WHERE id=?').get(f.core.store.work(id).reply_message_id)?.content;
    const results=id=>f.core.store.db.prepare('SELECT result_json FROM work_invocations WHERE work_id=? ORDER BY rowid').all(id).map(x=>JSON.parse(x.result_json));
    async function work(n,text,command,args,final){
        let round=0;
        provider.setReply((body,res)=>reply(res,round++===0?nativeRequest(command,args):final(JSON.stringify(body.messages).replaceAll('\\',''))));
        return renderer?renderer.send(text):(await phone.call(target.route+'/send',{requestId:n,text},202)).workId;
    }
    const previewId='SYN-RESCHEDULE-CLIENT-ONLY';
    const suggest=await work('suggestion-only','看看这一场如果改到北京时间14:00，半小时拍摄加缓冲是否可行，只建议，不动排期。',
      'PreviewReschedule',{operationId:previewId,query_json:JSON.stringify({operationId:previewId,resourceId:j.resourceId,scheduleItemId:j.reschedule.id,
        date,timeZone:'北京时间',windowStart:'14:00',windowEnd:'14:30'})},trail=>
          trail.includes(date+'T06:50:00.000Z')&&/"applied"\s*:\s*false/u.test(trail)
            ? '建议北京时间 14:00–14:30、缓冲到 14:50；没改排期。':'没有拿到确认的改期建议。');
    await wait(()=>f.core.store.work(suggest)?.status==='completed','no approved reschedule execution');
    assert.match(inHistory(suggest),/14:50；没改排期/);
    await renderer?.formal(suggest,'14:50；没改排期');
    assert.equal(results(suggest)[0].applied,false);
    const shot=await work('progress-only','看看正式拍摄和成片路径分别到哪一步。','ReadShootingProgress',{requestId:j.linkedId},
        trail=>trail.includes('shooting_completed')&&trail.includes('not_recorded')?'已拍完，成片路径尚未登记。':'未核对进度。');
    await wait(()=>f.core.store.work(shot)?.status==='completed','shooting completed and delivery equivalent explicitly rejected');
    assert.match(inHistory(shot),/已拍完，成片路径尚未登记/);
    await renderer?.formal(shot,'已拍完，成片路径尚未登记');
    const notLinked=await work('ordinary-kaka-created','这张普通单可以登记白色成片吗？','ReadShootingProgress',{requestId:j.standaloneId},
        trail=>trail.includes('not_tracked_for_order')?'这张工单没有对应的正式颜色来源，不能登记颜色级成片。':'未核对交付范围。');
    await wait(()=>f.core.store.work(notLinked)?.status==='completed','standalone unlinked answer');
    assert.match(inHistory(notLinked),/没有对应的正式颜色来源/);
    await renderer?.formal(notLinked,'没有对应的正式颜色来源');
    await renderer?.snapshot('01-item3-read-only-chat');
    assert.equal(frames.length,0);
    assert.deepEqual(j.calls(),{posts:originalCalls.posts,gets:originalCalls.gets+3});

    const operationId='JSO-DELIVERY:SYNTHETIC-CLIENT-WHITE';
    const path=share+'/FIXTURE/white-v1';
    const recorded=await work('register-only','我确认白色成片好了，登记已确认的公司共享盘路径；不通知、不传文件。',
        'RecordSharedDriveDelivery',{operationId,delivery_json:JSON.stringify({operationId,orderId:j.linkedId,sku:j.sku,color:'白色',version:1,path})},
        trail=>trail.includes(path)&&trail.includes('not_requested')&&trail.includes('not_verified')
          ? '白色第 1 版路径已登记。没通知，也没核实同事能否打开。':'没拿到登记回执。');
    await wait(()=>frames.length===1||['failed','completed'].includes(f.core.store.work(recorded)?.status),'only approval is exact delivery registration');
    assert.equal(frames.length,1);
    assert.equal(frames[0].workId,recorded);
    assert.equal(frames[0].requiresTrustedHumanAuthorization,true);
    assert.equal(await human.rejectsOrdinary(frames[0]),false);
    await renderer?.waiting();
    await renderer?.snapshot('02-delivery-awaits-trusted-desktop');
    j.drop();
    assert.equal(await human.approve(frames[0]),true);
    await wait(()=>f.core.store.work(recorded)?.status==='completed','lost receipt recovered in client conversation');
    assert.match(inHistory(recorded),/路径已登记。没通知，也没核实同事能否打开/);
    await renderer?.formal(recorded,'路径已登记。没通知，也没核实同事能否打开');
    await renderer?.snapshot('03-delivery-authoritative-chat');
    if(renderer){
        const providerCalls=provider.calls.length;
        await renderer.reload();
        await renderer.formal(recorded,'路径已登记。没通知，也没核实同事能否打开');
        assert.equal(provider.calls.length,providerCalls);
        await renderer.snapshot('04-reload-same-delivery-bubble');
    }
    const registered=results(recorded)[0];
    assert.equal(registered.state,'registered');
    assert.equal(registered.receipt.orderId,j.linkedId);
    assert.equal(registered.receipt.path,path);
    assert.equal(registered.receipt.confirmedBy,'Jenn');
    assert.equal(await human.approve(frames[0]),false);
    assert.deepEqual(j.calls(),{posts:originalCalls.posts+1,gets:originalCalls.gets+4});
    const readback=await call('ReadDeliveryRegistrationReceipt',{operationId},true);
    assert.equal(readback.receipt.path,path);
    assert.deepEqual(j.db.prepare('SELECT * FROM schedule_items').all(),originalSchedule);
    assert.deepEqual(j.db.prepare('SELECT * FROM notification_outbox').all(),originalOutbox);
    assert.equal((await j.applicantView()).delivery,undefined);
    assert.equal((await j.studio.sendNext(()=>assert.fail('new registration should not enqueue'))).state,'empty');
});

test('paired JSO natural draft collects all missing facts; flat submission needs one signed approval', {timeout:35000},async t=>{
    if (!process.env.JSO_TEST_ROOT) return t.skip('Requires the isolated real JSO service');
    const j=await syntheticAuthority(t);
    await j.provision();
    const owner='fixture-kaka', root=await fs.mkdtemp(join(tmpdir(),'vcp-jso-natural-draft-'));
    const pluginState=join(root,'plugins'), bind=join(root,'scope.json');
    await fs.mkdir(pluginState,{mode:0o700});
    process.env.VCP_JSO_KAKA_OWNER=owner;
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR=pluginState;
    process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE=bind;
    const prior=pm.toolApprovalManager.config, priorWs=pm.webSocketServer;
    t.after(async()=>{
        pm.toolApprovalManager.config=prior;pm.webSocketServer=priorWs;
        await pm.shutdownAllPlugins();
        delete process.env.VCP_JSO_KAKA_OWNER;delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;delete process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE;
    });
    await fs.writeFile(bind,JSON.stringify({ownerId:owner,endpoint:j.endpoint,privateKeyPkcs8:j.privateKeyPkcs8,
        resourceIds:[j.resourceId],expiresAt:Date.now()+180000}),{mode:0o600});
    const manifest=JSON.parse(await fs.readFile(file));
    await state.write(name,{name,contract:state.contract(manifest),enabled:true});
    assert.ok((await pm.loadPlugins()).ok);
    const provider=await localProvider(t), f=await coreFixture(t,host(provider).chat,{root}), human=await trustedHuman(root,f.workspace);
    t.after(human.close);
    await fs.writeFile(join(root,'core','native-capability-grants.json'),JSON.stringify({version:2,workspace:f.workspace,
        agents:{[owner]:{jsoResources:[j.resourceId]},other:{jsoResources:[j.resourceId]}}}),{mode:0o600});
    pm.toolApprovalManager.config={...prior,enabled:true,approveAll:false};
    const frames=[];pm.webSocketServer={broadcast(e){if(e.type==='tool_approval_request')frames.push(e.data);},cancelVcpLogApprovalCache(){}};
    const {route}=await f.define({ownerId:owner,config:{name:'Kaka',model:'synthetic',systemPrompt:'Only synthetic. {{VCPJsoPendingOrder}}',
        streamOutput:false,executionPolicy:{enableVcpToolInjection:true}}});
    const phone=await f.mobile();
    const toolReq=(res,command,args)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:null,
        tool_calls:[{id:'call_'+command,type:'function',function:{name:'vcptools',arguments:JSON.stringify({tool_name:name,command,...args})}}]},finish_reason:'tool_calls'}]}));
    const {uploadId}=await phone.call(route+'/attachments/uploads',{requestId:'draft-image',name:j.content.name,
        type:j.content.type,size:j.image.length,expectedHash:j.content.sha256},201);
    await phone.call(route+'/attachments/uploads/'+uploadId+'/chunks',{offset:0,data:j.image.toString('base64')});
    await phone.call(route+'/attachments/uploads/'+uploadId+'/finish',{});
    const photo=j.content.sourceId;
    const counts=j.calls();
    const snapshots=workId=>f.core.store.db.prepare('SELECT result_json FROM work_invocations WHERE work_id=? ORDER BY rowid').all(workId)
        .map(r=>JSON.parse(r.result_json));
    const msg=workId=>f.core.store.db.prepare('SELECT content FROM messages WHERE id=?').get(f.core.store.work(workId).reply_message_id)?.content;
    const partial={sku:'SYNTHETIC-NATURAL-01',name:'合成样帽',coreBriefSummary:'保留织标，只拍内衬',};
    provider.setReply((body,res)=>{
        if(provider.calls.length===1){
            assert.ok(body.messages.some(x=>typeof x.content==='string'&&x.content.includes('只针对清单用一句话补齐')));
            const {coreBriefSummary,...other}=partial;
            return toolReq(res,'PreparePendingOrder',{...other,shootingInstructions:coreBriefSummary});
        }
        const photoInfo=JSON.parse(body.messages.findLast(m=>m.role==='tool').content);
        if(provider.calls.length===2){
            assert.equal(photoInfo.availablePhotos[0].sourceId,photo);
            return toolReq(res,'PreparePendingOrder',{...partial,attachmentIds:[photo]});
        }
        const trail=JSON.stringify(body.messages);
        assert.match(trail,/期望交图日/); assert.match(trail,/样品状态/);
        return reply(res,'请一次补齐：提报人、期望交图日、光照、样品状态、优先级和成片张数。');
    });
    const d=await phone.call(route+'/send',{requestId:'draft-natural',text:'先整理这单样帽，保留织标，只拍内衬。参考图在这里。',attachments:[uploadId]},202);
    await wait(()=>f.core.store.work(d.workId)?.status==='completed','local draft returns missing facts');
    const [found,r]=snapshots(d.workId);
    assert.equal(found.availablePhotos[0].name,j.content.name);
    assert.equal(found.order.coreBriefSummary,partial.coreBriefSummary);
    assert.equal(r.ready,false);assert.equal(r.state,'draft_only');
    assert.deepEqual(r.missing.map(x=>x.field).sort(),['deliverableCount','desiredDate','lightingPreset','priority','requestedBy','sampleStatus']);
    assert.equal(r.photos[0].name,j.content.name); assert.ok(!r.photos[0].data);assert.match(msg(d.workId),/一次补齐/);
    assert.equal(frames.length,0);assert.deepEqual(j.calls(),counts);
    const base=j.input.submission;
    const complete={...partial,attachmentIds:[photo],requestedBy:base.requestedBy,desiredDate:base.desiredDate,lightingPreset:base.lightingPreset,
        priority:base.priority,sampleStatus:base.sampleStatus,deliverableCount:4,kind:base.kind,shootingSubtype:base.shootingSubtype};
    const lookup=(id)=>id===photo?{blob:{hash:j.content.sha256,type:j.content.type,size:j.image.length},
        attachment:{name:j.content.name},bytes:j.image}:null;
    const direct=(command,args,agent=owner,attach=lookup)=>native.runCoreTurn({
        workId:'natural-intake-check',workspace:f.workspace,clientKind:'desktop',privateOwnerTurn:true,
        signal:new AbortController().signal,fence(){},observe(){},readWorkAttachment:attach,
        coreNativeAuthority:createWorkAuthority(()=>({jsoResources:[j.resourceId]}),f.workspace,agent,()=>{})
    },()=>pm.processToolCall(name,{command,...args}));
    await assert.rejects(direct('PreparePendingOrder',partial,'other'),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    await assert.rejects(direct('CreatePendingOrder',partial),{code:'JSO_DRAFT_INCOMPLETE'});
    const oldPhoto=await direct('PreparePendingOrder',complete,owner,()=>null);
    assert.equal(oldPhoto.ready,false);
    assert.deepEqual(oldPhoto.invalid.map(x=>x.field),['attachmentIds']);
    await assert.rejects(direct('CreatePendingOrder',complete,owner,()=>null),{code:'JSO_DRAFT_INCOMPLETE'});
    assert.equal(frames.length,0);assert.deepEqual(j.calls(),counts);

    // The follow-up contains no image, but explicitly continues this draft and uses its selected reference.
    const carry={...complete,reusePreviousDraftPhotos:true};
    let turn=0;
    provider.setReply((body,res)=>{
        const result=()=>JSON.parse(body.messages.findLast(m=>m.role==='tool').content);
        if(turn++===0)return toolReq(res,'PreparePendingOrder',{...carry,sku:'SYNTHETIC-WRONG-SKU'});
        if(turn===2){
            assert.equal(result().ready,false);
            assert.deepEqual(result().invalid.map(x=>x.field),['attachmentIds']);
            const {attachmentIds,...discover}=carry;
            return toolReq(res,'PreparePendingOrder',discover);
        }
        if(turn===3){
            assert.equal(result().ready,true);
            assert.equal(result().photos[0].sourceId,photo);
            assert.ok(!result().photos[0].data);
            return toolReq(res,'CreatePendingOrder',carry);
        }
        if(turn===4){
            assert.equal(result().state,'created');
            // Even a different payload must not request a second approval or attempt a POST in this Work.
            return toolReq(res,'CreatePendingOrder',{...carry,deliverableCount:5});
        }
        const ack=JSON.stringify(body.messages).match(/REQ-[a-f0-9-]{36}/u)?.[0];
        return reply(res,ack?'已建待排工单 '+ack+'，没有排期。':'未收到正式回执。');
    });
    const created=await phone.call(route+'/send',{requestId:'flat-natural-create',text:'补齐刚才的样帽，还是用刚才的参考图，建成待排单，不排期。'},202);
    await wait(()=>frames.length===1||f.core.store.work(created.workId)?.status==='completed','one write approval arrives');
    assert.equal(frames.length,1);assert.equal(frames[0].workId,created.workId);
    assert.equal(frames[0].requiresTrustedHumanAuthorization,true);
    assert.equal(frames[0].args.requestedBy,complete.requestedBy);
    assert.equal(frames[0].args.operationId,undefined);
    assert.equal(frames[0].args.reusePreviousDraftPhotos,true);
    assert.deepEqual(frames[0].args.attachmentIds,[photo]);
    assert.equal(await human.rejectsOrdinary(frames[0]),false);
    assert.deepEqual(j.calls(),counts);
    assert.equal(await human.approve(frames[0]),true);
    await wait(()=>f.core.store.work(created.workId)?.status==='completed','flat order is reported');
    const results=snapshots(created.workId).slice(1);
    assert.equal(results[0].ready,true);assert.equal(results[1].state,'created');assert.equal(results[1].currentState,'pending_schedule');
    assert.match(results[1].operationId,/^JSO-NATURAL:[a-f0-9]{64}$/);
    assert.deepEqual(results[1].attachments.map(a=>a.name),[j.content.name]);
    assert.match(msg(created.workId),/没有排期/);
    assert.equal(await human.approve(frames[0]),false);
    assert.equal(frames.length,1);
    assert.equal(j.calls().posts,counts.posts+1);
    assert.equal(j.db.prepare('select count(*) n from schedule_items').get().n,0);
    assert.equal(j.db.prepare('select count(*) n from uploads where claimed_task_id=?').get(results[1].requestId).n,1);
    let follow=0;
    provider.setReply((body,res)=>follow++===0 ? toolReq(res,'PreparePendingOrder',carry) : reply(res,'不能跨过已处理的话题引用旧图。'));
    const later=await phone.call(route+'/send',{requestId:'after-created-no-reuse',text:'再建另一张，沿用之前那张图。'},202);
    await wait(()=>f.core.store.work(later.workId)?.status==='completed','used old draft is no longer eligible');
    assert.deepEqual(snapshots(later.workId)[0].invalid.map(x=>x.field),['attachmentIds']);
    assert.equal(frames.length,1);
    assert.equal(j.calls().posts,counts.posts+1);

});
