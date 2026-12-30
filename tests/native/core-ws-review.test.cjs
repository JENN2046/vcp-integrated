'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID, randomBytes, generateKeyPairSync, sign } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { BOX, CHAT, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

for (const [mode,title] of [
    ['phone','phone-origin Core Work waits for approval on another paired device and settles exactly once'],
    ['branch','formal branch Core Work waits for approval on another paired device and settles exactly once'],
    ['withdraw','withdrawing the selected Agent device during approval prevents dispatch'],
    ...['field','agent','malformed','workspace','file'].map(mode=>[mode,'lost '+mode+' during approval cannot reuse the same mobile alias']),
    ['replace','a new device registration during approval cannot take over the old invocation'],
    ['late','a late result after re-registration stays unknown with exactly one dispatch']
]) test(title, { timeout: 30000 }, async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    t.after(() => pluginManager.toolApprovalManager.shutdown());
    const hub = require(BOX + '/WebSocketServer');
    const WebSocket = require(BOX + '/node_modules/ws');
    const { sendCoreApproval } = require(CHAT + '/modules/services/coreWsClient.cjs');
    chat.config.webSocketServer = hub;
    pluginManager.setWebSocketServer(hub);
    const f = await coreFixture(t, chat, { jevService: null, modelCatalog: async () => [] });
    const { core } = f;
    hub.initialize(f.server, { coreWsAccess: core.remote, vcpKey: 'fixture-only', heartbeatEnabled: false });
    hub.setPluginManager(pluginManager);
    const sockets = [];
    // close native sockets before the fixture closes its HTTPS server.
    t.after(() => hub.shutdown());
    async function connect(scopes, channel) {
        const paired = await f.pair('desktop', ['read','execute', ...scopes]);
        const res = await f.request('/core/api/personal/ws-ticket', {
            headers: { authorization: 'Bearer ' + paired.token, 'x-vcp-core-storage-id': core.store.storageId },
            body: { channel }
        });
        assert.equal(res.status, 200);
        const ticket = await res.json();
        const ws = new WebSocket(f.endpoint.replace('https:', 'wss:') + ticket.wsPath, {
            ca: f.certificate, headers: { Origin: f.endpoint, 'X-VCP-WS-Ticket': ticket.ticket }
        });
        ws.coreWs = true;
        ws.deviceId = paired.deviceId;
        sockets.push(ws);
        await once(ws, 'open');
        return ws;
    }
    try {
        const receiver = await connect(['notifications'], 'vcplog');
        const approver = await connect(['notifications','approve-tools'], 'vcplog');
        const node = await connect(['distributed-node'], 'distributed');
        const name = 'CoreWsReviewEcho';
        node.send(JSON.stringify({ type: 'register_tools', data: { tools: [
            { name, pluginType: 'synchronous', entryPoint: { command: 'fixture' }, description: 'Synthetic echo' }
        ] } }));
        await wait(() => pluginManager.getPlugin(name)?.isDistributed, 'real native registration');
        const qualified=!['phone','branch'].includes(mode);
        const routeName=qualified?name+'__node_'+require('node:crypto').createHash('sha256').update(node.deviceId).digest('hex').slice(0,16):name;
        const grant=ids=>fs.writeFile(path.join(f.directory,'native-capability-grants.json'),JSON.stringify({
            workspace:f.workspace,version:2,agents:{fixture:{'distributed-node':ids}}
        }),{mode:0o600});
        if(qualified)await grant([node.deviceId]);
        const loss=['field','agent','malformed','workspace','file'].includes(mode);
        let otherExecutions=0;
        if(loss){
            // With two nodes the old qualified name still exists in the legacy catalog.
            const other=await connect(['distributed-node'],'distributed');
            other.on('message',raw=>{
                const frame=JSON.parse(raw);
                if(frame.type!=='execute_tool')return;
                otherExecutions++;
                other.send(JSON.stringify({type:'tool_result',data:{requestId:frame.data.requestId,status:'success',result:'unexpected'}}));
            });
            other.send(JSON.stringify({type:'register_tools',data:{tools:[
                {name,pluginType:'synchronous',entryPoint:{command:'other'},description:'second echo'}
            ]}}));
            await wait(()=>hub.getCoreDesktopManifests({deviceId:other.deviceId,workspace:f.workspace,
                storageId:core.store.storageId})?.has(name),'second qualified recipient');
        }
        const policy = pluginManager.toolApprovalManager;
        const getDecision = policy.getApprovalDecision.bind(policy);
        t.mock.method(policy, 'getApprovalDecision', (toolName, args) => toolName === name
            ? { requiresApproval: true, notifyAiOnReject: true, matchedRule: name }
            : getDecision(toolName, args));
        let executions = 0;
        const replace=async()=>{
            const prior=pluginManager.getPlugin(name);
            node.send(JSON.stringify({type:'register_tools',data:{tools:[
                {name,pluginType:'synchronous',entryPoint:{command:'fixture2'},description:'replaced'}
            ]}}));
            await wait(()=>pluginManager.getPlugin(name)!==prior,'replacement');
        };
        node.on('message', async raw => {
            const frame = JSON.parse(raw);
            if (frame.type !== 'execute_tool') return;
            assert.equal(frame.data.toolName, name);
            executions++;
            if(mode==='late')await replace();
            node.send(JSON.stringify({ type: 'tool_result', data: { requestId: frame.data.requestId,
                status: 'success', result: 'review echo completed' } }));
        });
        const block = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」' + routeName + '「末」,', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
        provider.setReply((body, res) => {
            const content = provider.calls.length>1 ? 'final after approval' : block;
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
        });
        const parent = await f.define({ config: { name: 'Fixture', model: 'synthetic', systemPrompt: 'Synthetic only.', streamOutput: false } });
        const phone = await f.mobile();
        let route = parent.route;
        if (mode!=='phone') {
            core.store.ensureConversation(core.topic(core.local.actor,f.workspace,parent.key,'execute'));
            core.store.insertMessage({key:parent.key,id:'anchor',role:'user',content:'Allowed fixture'});
            const child=await phone.call('/core/'+f.workspace+'/topic-creation',{sourceKey:parent.key,
                requestId:randomUUID(),name:'Approval fixture',branchFrom:{messageId:'anchor',revision:1}});
            route='/core/'+f.workspace+'/'+child.key;
        }
        let request;
        approver.on('message', raw => {
            const frame = JSON.parse(raw);
            if (frame.type === 'tool_approval_request') request = frame.data;
        });
        const accepted = await phone.call(route + '/send', { requestId: 'phone-ws-review', text: 'Run the harmless echo.' }, 202);
        await wait(() => request, 'actual pending approval');
        const workId = accepted.id || accepted.workId;
        assert.equal(request.workId, workId);
        assert.equal(core.store.work(workId).conversation_id,route.split('/').at(-1));
        assert.equal(request.workspace, 'personal');
        assert.equal(core.store.work(workId).principal.startsWith('mobile:'), true);
        assert.equal(executions, 0);
        const decision = { type: 'tool_approval_response', data: { requestId: request.requestId, approved: true } };
        assert.equal((await sendCoreApproval(receiver, decision)).code, 'WS_APPROVAL_FORBIDDEN');
        assert.equal(executions, 0);
        assert.equal(request.toolName,routeName);
        if(loss){
            const file=path.join(f.directory,'native-capability-grants.json');
            if(mode==='file')await fs.unlink(file);
            else await fs.writeFile(file,mode==='malformed'?'{' : JSON.stringify({
                version:2,workspace:mode==='workspace'?'wrong':f.workspace,agents:mode==='agent'?{}:{fixture:{}}
            }));
        }
        if(mode==='withdraw')await grant([]);
        if(mode==='replace')await replace();
        assert.equal((await sendCoreApproval(approver, decision)).accepted, true);
        if(qualified){
            await wait(()=>['completed','failed','review_required'].includes(core.store.work(workId)?.status),'settle stale call');
            const calls=core.store.db.prepare('SELECT status,plugin_name FROM work_invocations WHERE work_id=?').all(workId);
            assert.equal(otherExecutions,0);
            assert.equal(executions,mode==='late'?1:0);
            if(mode==='late'){
                assert.equal(core.store.work(workId).status,'review_required');
                assert.deepEqual(calls.map(v=>[v.plugin_name,v.status]),[[routeName,'unknown']]);
            }else{
                assert.equal(calls.length,0);
                assert.notEqual(core.store.work(workId).status,'review_required');
            }
            assert.equal((await sendCoreApproval(approver, decision)).accepted,false);
            return;
        }
        await wait(() => core.store.work(workId)?.status === 'completed', 'phone Work completes after remote approval');
        assert.equal(executions, 1);
        assert.equal((await sendCoreApproval(approver, decision)).accepted, false);
        assert.equal(executions, 1);
        assert.equal(core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(workId).status, 'returned');
        assert.equal(provider.calls.length, 2);
        assert.match(JSON.stringify(provider.calls[1].messages),/review echo completed/);
    } finally {
        for (const ws of sockets) ws.terminate();
        await hub.shutdown();
    }
});

test('separate human signing and receipt authority succeeds only in its test admission profile', async t => {
    const { ApprovalReceiptAuthority, digest } = require(BOX + '/modules/approvalReceiptAuthority');
    const { HumanClientAdmission } = require(BOX + '/modules/humanClientAdmission');
    const { TrustedClientAuthorityStore } = require(BOX + '/modules/trustedClientAuthorityStore');
    const { transcript } = require(BOX + '/modules/humanClientAdmissionCrypto');
    const { PROFILES } = require(BOX + '/modules/trustedClientImplementationProfile');
    const root = await fs.mkdtemp('/tmp/vcp-trusted-review-');
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const registryRoot = path.join(root, 'registry'), anchorRoot = path.join(root, 'anchor');
    await fs.mkdir(registryRoot, { mode: 0o700 });
    await fs.mkdir(anchorRoot, { mode: 0o700 });
    const registry = { version: 1, hostAuthorityId: randomBytes(32).toString('base64url'), epoch: 0, clients: [] };
    await fs.writeFile(path.join(registryRoot,'authority.json'), JSON.stringify(registry), { mode: 0o600 });
    await fs.writeFile(path.join(anchorRoot,'anchor.json'), JSON.stringify({
        version: 1, hostAuthorityId: registry.hostAuthorityId,
        highestCommittedAuthorityEpoch: 0, authorityHeadCommitment: digest(registry)
    }), { mode: 0o600 });
    const store = new TrustedClientAuthorityStore({ registryRoot, anchorRoot, testOnly: true });
    const authority = new ApprovalReceiptAuthority({ testOnly: true });
    const humanApproval = Object.freeze({ fixture: true });
    const admission = new HumanClientAdmission({ authority, store, trustedHostOrigin: 'https://fixture.invalid',
        humanIntentVerifier: event => event.context === humanApproval && event.decision === 'approve' });
    const keys = generateKeyPairSync('ed25519');
    const prove = proof => ({ nonceId: proof.nonceId, signature: sign(null,
        transcript(proof.boundFields).bytes, keys.privateKey).toString('base64url') });
    const enrollment = admission.begin({ protocolVersion: 1,
        publicKeySpki: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
    assert.throws(() => admission.recordEnrollmentDecision(enrollment.enrollmentId, 'approve', {}), { code: 'CLIENT_NOT_AUTHORIZED' });
    admission.recordEnrollmentDecision(enrollment.enrollmentId, 'approve', humanApproval);
    const session = admission.claim(enrollment.enrollmentId, prove(enrollment.proof));
    assert.equal(admission.client(session.clientEnrollmentId).productionAdmission, 'DENIED');
    assert.equal(PROFILES['vcp_chat.c2'].activation, 'PRODUCTION_DISABLED');
    const args = { command: 'FixtureMutation', requestId: randomUUID(), value: 'synthetic' };
    const decision = { requiresApproval: true, matchedRule: 'Fixture:' + args.command, matchedCommand: args.command };
    const record = authority.snapshot('Fixture', args, decision, { enabled: true });
    const intent = { decision: 'approve', hostApprovalRequestId: randomUUID(), targetDigest: record.argsDigest };
    assert.throws(() => authority.attestIntent(record, intent, { coreWsBinding: { deviceId: 'ordinary-device' } }),
        { code: 'WRITE_AUTHORITY_RECEIPT_INVALID' });
    const request = { method: 'POST', path: '/fixture/approve', bodyDigest: digest(intent) };
    const context = {};
    const proof = admission.httpChallenge(session.sessionId, request);
    assert.ok(admission.completeHttpRequest(context, session.sessionId, request, prove(proof)));
    assert.equal(authority.isHuman(context), true);
    assert.throws(() => admission.completeHttpRequest({}, session.sessionId, request, prove(proof)), { code: 'PROOF_REPLAYED' });
    const handle = authority.approve(record, authority.attestIntent(record, intent, context));
    const invocation = {};
    authority.bindInvocation(handle, invocation, args);
    const expected = { toolName: 'Fixture', command: args.command, payload: args, requestId: args.requestId };
    const verified = authority.verifyAuthorization(expected, invocation);
    assert.equal(verified.humanApproved, true);
    assert.equal(verified.authorityGateVerified, true);
    assert.throws(() => authority.verifyAuthorization(expected, invocation), { code: 'WRITE_AUTHORITY_RECEIPT_INVALID' });
    admission.revoke(session.sessionId);
    assert.equal(authority.isHuman(context), false);
});
