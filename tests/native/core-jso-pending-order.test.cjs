'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { randomBytes, createHash, generateKeyPairSync, sign } = require('node:crypto');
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
    const resourceId = 'R1', key = randomBytes(32).toString('base64url');
    const input = { submission: { schemaVersion: 3, operationId: 'SYNTHETIC-FIXTURE', productionType: '平面', uploadIds: [] } };
    let drop = false, reply, posts = 0, gets = 0;
    const server = createServer(async (req, res) => {
        assert.equal(req.url, '/api/v3/agent/order-intake/' + input.submission.operationId);
        assert.equal(req.headers.authorization, 'Bearer ' + key);
        assert.equal(req.headers['x-vcp-owner'], 'fixture-kaka');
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
        const receipt = { ok: true, actor: 'vcp-kaka:fixture-kaka', operationId: input.submission.operationId,
            requestId: 'REQ-11111111-1111-1111-1111-111111111111' };
        reply = { ...receipt, state: 'created', currentState: 'pending_schedule',
            attachments: [{ id: 'UP-11111111111111111', name: original.name }], receipt };
        if (drop) return req.socket.destroy();
        res.end(JSON.stringify(reply));
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
    return { resourceId, input, image, key, content: original, endpoint: 'http://127.0.0.1:' + server.address().port + '/api/v3/agent/order-intake',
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
    const bind = async workId => {
        await fs.writeFile(process.env.VCP_JSO_PENDING_ORDER_BINDING_FILE, JSON.stringify({ ...readArgs,
            ownerId: owner, workId, endpoint: j.endpoint, token: j.key, resourceIds: [j.resourceId] }), { mode: 0o600 });
        await j.provision?.({ workId, ownerId: owner });
    };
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
    provider.setReply((_body, res) => {
        if (provider.calls.length === 1) configured.then(() => reply(res, nativeRequest('CreatePendingOrder', createArgs)));
        else reply(res, 'Fixture order receipt checked.');
    });
    const admitted = await phone.call(route + '/send', { requestId: 'pending-order-work',
        text: 'Fixture only: approved image and open order, no schedule.', attachments: [uploadId] }, 202);
    const workId = admitted.workId;
    const auth = (fn, agent = owner, work = workId, overrides = {}) => native.runCoreTurn({
        workId: work, workspace: f.workspace, clientKind: 'desktop', signal: new AbortController().signal, fence() {}, observe() {},
        coreNativeAuthority: createWorkAuthority(() => ({ jsoResources: [j.resourceId] }), f.workspace, agent, () => {}),
        ...overrides
    }, fn);
    await bind(workId);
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
    assert.deepEqual(j.calls(), { posts: 1, gets: 1 });
    if (j.db) {
        assert.equal(j.db.prepare('SELECT COUNT(*) n FROM requests_v2 WHERE id=?').get(result.requestId).n, 1);
        assert.equal(j.db.prepare('SELECT COUNT(*) n FROM uploads WHERE claimed_task_id=? AND sha256=?').get(result.requestId, j.content.sha256).n, 1);
        assert.equal(j.db.prepare('SELECT COUNT(*) n FROM schedule_items').get().n, 0);
    }
    assert.equal(await human.approve(frame), false);
    const recovered = await auth(() => pm.processToolCall(name, { command: 'ReadOrderReceipt', ...readArgs }), owner, 'followup-work');
    assert.equal(recovered.receipt.requestId, result.requestId);
    assert.deepEqual(j.calls(), { posts: 1, gets: 2 });
    await toggle(false);
    assert.ok(!pm.getPlugin(name));
});
