'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { readdirSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { generateKeyPairSync, randomBytes, sign } = require('node:crypto');
const execution = require('../modules/requestExecutionContext');
const grants = require('../core/nativeCapabilityGrants');
const { ApprovalReceiptAuthority, digest } = require('../modules/approvalReceiptAuthority');
const { HumanClientAdmission } = require('../modules/humanClientAdmission');
const { TrustedClientAuthorityStore } = require('../modules/trustedClientAuthorityStore');
const { transcript } = require('../modules/humanClientAdmissionCrypto');

test('trusted diary writes use the ordinary plugin pipeline and a signed Work-bound decision', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-diary-approved-'));
    const diaryRoot = path.join(root, 'diary');
    const folder = 'Approved';
    const destination = path.join(diaryRoot, folder);
    const registryRoot = path.join(root, 'registry');
    const anchorRoot = path.join(root, 'anchor');
    await fs.mkdir(destination, { recursive: true });
    await fs.mkdir(registryRoot, { mode: 0o700 });
    await fs.mkdir(anchorRoot, { mode: 0o700 });
    const registry = { version: 1, hostAuthorityId: randomBytes(32).toString('base64url'), epoch: 0, clients: [] };
    await fs.writeFile(path.join(registryRoot, 'authority.json'), JSON.stringify(registry), { mode: 0o600 });
    await fs.writeFile(path.join(anchorRoot, 'anchor.json'), JSON.stringify({
        version: 1, hostAuthorityId: registry.hostAuthorityId, highestCommittedAuthorityEpoch: 0,
        authorityHeadCommitment: digest(registry)
    }), { mode: 0o600 });
    const oldRoot = process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH = diaryRoot;
    const daily = require('../Plugin/DailyNote/dailynote');
    const organizer = require('../Plugin/DailyNoteManager/daily-note-manager');
    t.after(async () => {
        await daily.shutdown();
        await organizer.shutdown();
        if (oldRoot === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = oldRoot;
        await fs.rm(root, { recursive: true, force: true });
    });
    const index = new Map();
    const coordination = {
        async runExternalFileMutation(_name, perform) {
            const result = await perform();
            for (const file of result.mutationPaths?.deletes || []) index.delete(file);
            for (const file of result.mutationPaths?.upserts || []) index.set(file, await fs.readFile(file, 'utf8'));
            if (result.result?.folder && result.result?.fileName) {
                const file = path.join(diaryRoot, result.result.folder, result.result.fileName);
                index.set(file, await fs.readFile(file, 'utf8'));
            }
            return result;
        }
    };
    daily.initialize({}, { knowledgeBaseManager: coordination });
    organizer.initialize({ IsolatedOrganizeFolder: folder }, { knowledgeBaseManager: coordination });
    const authority = new ApprovalReceiptAuthority({ testOnly: true });
    const ownerIntent = {};
    const admission = new HumanClientAdmission({
        authority, store: new TrustedClientAuthorityStore({ registryRoot, anchorRoot, testOnly: true }),
        trustedHostOrigin: 'https://fixture.invalid', humanIntentVerifier: event => event.context === ownerIntent
    });
    const keys = generateKeyPairSync('ed25519');
    const prove = challenge => ({ nonceId: challenge.nonceId, signature: sign(null,
        transcript(challenge.boundFields).bytes, keys.privateKey).toString('base64url') });
    const enroll = () => {
        const enrollment = admission.begin({ protocolVersion: 1,
            publicKeySpki: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url') });
        admission.recordEnrollmentDecision(enrollment.enrollmentId, 'approve', ownerIntent);
        return admission.claim(enrollment.enrollmentId, prove(enrollment.proof));
    };
    let session = enroll();
    const singleton = require('../Plugin');
    await singleton.toolApprovalManager.shutdown();
    const modules = new Map([['DailyNote', daily], ['DailyNoteManager', organizer]]);
    const workspace = 'fixture';
    const workId = 'work-fixture';
    const sent = [];
    let mutateAtDispatch = false;
    const manager = Object.assign(Object.create(Object.getPrototypeOf(singleton)), {
        pendingApprovals: new Map(), trustedHumanAuthorities: new Map(),
        serviceModules: new Map([...modules].map(([key, module]) => [key, { module }])),
        plugins: new Map([...modules].map(([name]) => [name, {
            name, pluginType: 'hybridservice', communication: { protocol: 'direct', timeout: 1000 }
        }])),
        webSocketServer: { broadcast: event => sent.push(event) },
        toolLifecycleVcpInfo: { createContext() {}, emit() {} },
        toolApprovalManager: singleton.toolApprovalManager,
        executionBridgeRegistry: {
            execute(plugin, args, context) {
                const effective = mutateAtDispatch ? { ...args, Content: 'changed after signing' } : args;
                return singleton.executionBridgeRegistry.execute(plugin, effective, context);
            }
        }
    });
    t.after(() => { for (const id of manager.pendingApprovals.keys()) manager._takePendingApproval(id); });
    let permissions = { diaries: [folder], diaryWrites: [folder] };
    let revokeBeforeDispatch = false;
    let revokeAfterOrganizedWrite = false;
    const controller = new AbortController();
    const base = { folder, Date: '2026-12-03', maid: 'Fixture', Tag: 'fixture' };
    const original = 'Original synthetic note for the exact update.';
    const changed = 'Updated synthetic note for the exact update.';
    const create = { ...base, command: 'create', Content: original + '\n![x](file:///tmp/synthetic-outside.png)' };
    const update = { ...base, command: 'update', target: original, replace: changed };
    const run = (tool, args) => execution.runCoreTurn({
        workspace, workId, fence() {}, signal: controller.signal, observe() {},
        coreNativeAuthority: grants.createWorkAuthority(() => {
            if (revokeAfterOrganizedWrite && readdirSync(destination).some(name => name.includes('partial-proof'))) {
                return { diaries: [folder] };
            }
            return permissions;
        }, workspace, 'fixture-agent', () => {}),
    }, () => manager._processToolCall(tool, args, {
        invokeDirect(fn) {
            if (revokeBeforeDispatch) permissions = { diaries: [folder] };
            return fn();
        },
        executionOptions: {}
    }));
    const awaiting = async (tool, args) => {
        const result = run(tool, args);
        result.catch(() => {});
        for (let i = 0; i < 40 && !manager.pendingApprovals.size; i++) await new Promise(resolve => setTimeout(resolve, 5));
        assert.equal(manager.pendingApprovals.size, 1);
        return { result, item: [...manager.pendingApprovals.values()][0].request.data };
    };
    function signed(item, targetDigest = digest(item.args)) {
        const payload = { requestId: item.requestId, targetDigest, decision: 'approve' };
        const details = { method: 'POST', path: '/core/api/human-client/approvals/decision', bodyDigest: digest(payload) };
        const request = {};
        const challenge = admission.httpChallenge(session.sessionId, details);
        admission.completeHttpRequest(request, session.sessionId, details, prove(challenge));
        return { request, payload };
    }
    const approve = (item, targetDigest) => {
        const { request, payload } = signed(item, targetDigest);
        return manager.handleSignedHumanApproval(workspace, payload, authority, request);
    };

    await t.test('authorized resources still need a registered trusted authority', async () => {
        await assert.rejects(run('DailyNote', create), { code: 'CORE_TRUSTED_APPROVAL_UNAVAILABLE' });
        assert.equal(manager.pendingApprovals.size, 0);
        assert.deepEqual(await fs.readdir(destination), []);
    });
    manager.registerTrustedHumanAuthority(workspace, authority);
    await t.test('read grants and malformed commands fail before asking for approval', async () => {
        permissions = { diaries: [folder] };
        for (const [tool, args] of [['DailyNote', create], ['DailyNote', update],
            ['DailyNoteManager', { ...base, command: 'organize', urls: folder + '/absent.txt' }],
            ['DailyNote', { ...create, command: 'Create' }], ['DailyNote', { ...create, command: undefined }]]) {
            await assert.rejects(run(tool, args), grants.isDeniedBeforeEffect);
        }
        assert.equal(sent.length, 0);
        assert.deepEqual(await fs.readdir(destination), []);
        const grantPath = path.join(root, 'native-capability-grants.json');
        await fs.writeFile(grantPath, JSON.stringify({ version: 2, workspace,
            agents: { Owner: { diaries: [folder], diaryWrites: [folder] } },
            diaryBindings: [{ ownerId: 'Owner', aaName: 'Assistant', aaBaseName: 'Assistant', agentAlias: 'Owner' }]
        }), { mode: 0o600 });
        const aa = grants.createWorkAuthority(grants.createGrantReader(root), workspace,
            'aa:Assistant', () => {}, { kind: 'aa', name: 'Assistant', alias: 'Owner' });
        assert.equal(aa.allows('diaries', folder), true);
        assert.equal(aa.allows('diaryWrites', folder), false);
        permissions = { diaries: [folder], diaryWrites: [folder] };
    });
    let sourceName;
    await t.test('only the correct signed session, Work and arguments can release approval', async () => {
        const { result, item } = await awaiting('DailyNote', create);
        assert.equal(manager.handleCoreDeviceApprovalResponse(workspace, item.requestId, true), false);
        assert.equal(await manager.handleApprovalResponse(item.requestId, true), false);
        assert.equal(await approve(item, '0'.repeat(64)), false);
        const { request, payload } = signed(item);
        assert.equal(await manager.handleSignedHumanApproval('wrong', payload, authority, request), false);
        assert.equal(await manager.handleSignedHumanApproval(workspace, payload, {}, request), false);
        assert.deepEqual(await fs.readdir(destination), []);
        const pending = manager.pendingApprovals.get(item.requestId);
        pending.owner.workId = 'different-Work';
        assert.equal(await approve(item), false);
        pending.owner.workId = workId;
        assert.equal(await approve(item), true);
        sourceName = (await result).fileName;
        assert.match(await fs.readFile(path.join(destination, sourceName), 'utf8'), /file:\/\/\/tmp\/synthetic-outside\.png/);
    });
    await t.test('approved normal plugins perform exact update, in-folder archive and index readback', async () => {
        const modification = await awaiting('DailyNote', { ...update, fileName: sourceName });
        assert.equal(await approve(modification.item), true);
        await modification.result;
        const organization = await awaiting('DailyNoteManager', {
            ...base, command: 'organize', urls: folder + '/' + sourceName,
            Content: 'Consolidated synthetic diary content.'
        });
        assert.equal(await approve(organization.item), true);
        const result = await organization.result;
        const old = path.join(destination, sourceName);
        assert.equal(result.status, 'success');
        assert.deepEqual(result.mutationPaths.deletes, [old]);
        assert.equal(index.has(old), false);
        assert.match(index.get(result.mutationPaths.upserts[0]), /Consolidated synthetic diary content/);
        assert.match(await fs.readFile(path.join(destination, '已整理', sourceName), 'utf8'), /Updated synthetic note/);
        await assert.rejects(fs.stat(path.join(diaryRoot, '已整理')), { code: 'ENOENT' });
    });
    await t.test('different effective arguments and changed archive inode are rejected before writing', async () => {
        const before = await fs.readdir(destination);
        const replacedArgs = await awaiting('DailyNote', create);
        mutateAtDispatch = true;
        assert.equal(await approve(replacedArgs.item), true);
        await assert.rejects(replacedArgs.result, /CORE_TRUSTED_APPROVAL_REVOKED/);
        mutateAtDispatch = false;
        const existing = before.find(name => name.endsWith('.txt'));
        const source = path.join(destination, existing);
        const originalBytes = await fs.readFile(source);
        const archived = await awaiting('DailyNoteManager', {
            ...base, command: 'organize', urls: folder + '/' + existing,
            Content: 'Should not create a merged note after source replacement.'
        });
        await fs.writeFile(source + '.tmp', originalBytes);
        await fs.rename(source + '.tmp', source);
        assert.equal(await approve(archived.item), true);
        await assert.rejects(archived.result, /DIARY_ARCHIVE_SOURCE_CHANGED/);
        assert.deepEqual(await fs.readdir(destination), before);
    });
    await t.test('revoked session or write grant cannot change an approved file', async () => {
        const existing = (await fs.readdir(destination)).find(name => name.endsWith('.txt'));
        const file = path.join(destination, existing);
        const before = await fs.readFile(file);
        const attempt = await awaiting('DailyNote', { ...update, fileName: existing,
            target: 'Consolidated synthetic diary content.' });
        const { request, payload } = signed(attempt.item);
        admission.revoke(session.sessionId);
        assert.equal(await manager.handleSignedHumanApproval(workspace, payload, authority, request), false);
        pendingCancel(attempt.item);
        await assert.rejects(attempt.result);
        session = enroll();
        const dispatched = await awaiting('DailyNote', {
            ...update, fileName: existing, target: 'Consolidated synthetic diary content.'
        });
        revokeBeforeDispatch = true;
        assert.equal(await approve(dispatched.item), true);
        await assert.rejects(dispatched.result, /CORE_NATIVE_CAPABILITY_REVOKED/);
        assert.deepEqual(await fs.readFile(file), before);
    });
    await t.test('revocation after a merge is recorded as partial with the source preserved', async () => {
        revokeBeforeDispatch = false;
        permissions = { diaries: [folder], diaryWrites: [folder] };
        const existing = (await fs.readdir(destination)).find(name => name.endsWith('.txt'));
        const file = path.join(destination, existing);
        const originalBytes = await fs.readFile(file);
        const task = await awaiting('DailyNoteManager', {
            ...base, command: 'organize', urls: folder + '/' + existing,
            fileName: 'partial-proof', Content: 'Known new file before authority revocation.'
        });
        revokeAfterOrganizedWrite = true;
        assert.equal(await approve(task.item), true);
        const result = await task.result;
        assert.equal(result.status, 'partial');
        assert.equal(result.error, 'CORE_NATIVE_CAPABILITY_REVOKED');
        assert.deepEqual(result.mutationPaths.deletes, []);
        assert.equal(result.mutationPaths.upserts.length, 1);
        assert.match(index.get(result.mutationPaths.upserts[0]), /Known new file/);
        assert.deepEqual(await fs.readFile(file), originalBytes);
    });
    function pendingCancel(item) { manager._takePendingApproval(item.requestId)?.reject(Error('fixture cancelled')); }
});
