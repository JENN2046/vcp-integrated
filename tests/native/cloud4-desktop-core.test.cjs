'use strict';

// Requires the CloudNext Mac desktop wiring and cloud signing host together.
// Uses the real native HTTPS routes, desktop runtime and signing code, with
// a loopback model, temporary paired identities and an in-memory keyring.
// This does not exercise a packaged Electron app, macOS Keychain or tray.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const {randomUUID} = require('node:crypto');
const {BOX, CHAT, host, localProvider, coreFixture, wait} = require('./fixtures/coreSingleHarness.cjs');
const {provision, attach} = require(BOX + '/modules/commitments/host');
const cloud = require(CHAT + '/modules/bootstrap/mac-cloud.cjs');
const {openLocalCore} = require(CHAT + '/modules/services/localCoreRuntime');
const trusted = CHAT + '/modules/services/trustedConversation/';
const {createHumanClientTransport} = require(trusted + 'humanClientTransport.cjs');
const {createCommitmentReview} = require(trusted + 'commitments.cjs');
const {createHumanClientIdentity} = require(trusted + 'humanClientIdentity.cjs');
const {desktopIdentity, exportCloudBinding} = require(trusted + 'isolatedEnrollment.cjs');

test('CloudNext native desktop pairs once, enrolls, signs and reopens against the same Core', async t => {
    const provider = await localProvider(t,{assent:true});
    const {chat} = host(provider);
    const {workspace, ownerId} = cloud;
    const f = await coreFixture(t, chat, {workspace});
    const topic = await f.define({ownerId});
    const {descriptor} = topic;
    const origin = f.endpoint, storageId = f.core.store.storageId;
    const dispatcher = new (require(CHAT + '/node_modules/undici').Agent)({connect:{ca:f.certificate}});
    const config = cloud.active = {...cloud, origin, storageId, dispatcher};
    const profile = path.join(f.root, 'mac');
    const home = '/run/user/' + process.getuid() + '/r3-cloud-' + randomUUID();
    const anchor = '/dev/shm/r3-cloud-' + randomUUID();
    let runtime;
    t.after(async () => {
        delete cloud.active;
        await runtime?.close();
        await dispatcher.close();
        for (const dir of [home, anchor]) fs.rmSync(dir, {recursive:true, force:true});
    });

    const keyring = new Map();
    const safeStorage = {
        isEncryptionAvailable: () => true,
        encryptString(value) {
            const id = randomUUID();
            keyring.set(id, value);
            return Buffer.from(id);
        },
        decryptString: id => keyring.get(id.toString())
    };
    const load = Module._load;
    t.mock.method(Module, '_load', (name, ...args) =>
        name === 'electron' ? {safeStorage} : load.call(Module, name, ...args));
    fs.mkdirSync(profile, {mode:0o700});
    const ownerFile = path.join(profile, 'Agents', ownerId, 'config.json');
    const client = () => createHumanClientIdentity({root:profile, safeStorage});
    const transportFor = (url, identity) => createHumanClientTransport(url, identity, runtime.cloudSigner().post);
    let consent = false;
    const options = {
        workspace, queue:{configureSync() {}}, appDataRoot:profile, expectedStorageId:storageId,
        remoteOrigin:origin, readSettings:async () => ({}),
        readAgent:async () => JSON.parse(fs.readFileSync(ownerFile)),
        writeOwner:async (kind, id, config) => {
            assert.equal(kind, 'agent');
            assert.equal(id, ownerId);
            fs.mkdirSync(path.dirname(ownerFile), {recursive:true});
            fs.writeFileSync(ownerFile, JSON.stringify(config));
        },
        reviewCommitment:createCommitmentReview({
            cloud:config, identityFor:url => client().existing(url), transportFor, confirm:async () => consent
        })
    };
    await assert.rejects(openLocalCore(options), {code:'CORE_REMOTE_PAIR_REQUIRED'});
    const scopes = ['read','execute','config'].map(p => 'shared:' + workspace + ':' + p);
    const {pairingCode} = f.core.remote.sessions.createCode(['desktop', ...scopes]);
    runtime = await openLocalCore({...options, remotePairCode:pairingCode});
    const initial = await runtime.getExecutionStatus(descriptor);
    assert.equal(initial.commitmentIdentity, true);
    assert.equal(initial.responsibilities, undefined);
    const identity = await desktopIdentity(profile, client(), origin);
    await exportCloudBinding(profile, config, runtime.cloudSigner().target, identity.fingerprint);
    const pin = JSON.parse(fs.readFileSync(path.join(profile, 'enrollment.public.json')));
    assert.deepEqual(pin, {...runtime.cloudSigner().target, ownerId, fingerprint:identity.fingerprint});

    // Only the public binding is carried across the offline provisioning step.
    await f.stopCore();
    provision({workspace, store:{storageId}}, origin, home, anchor, pin.fingerprint, undefined, true,
        {deviceId:pin.deviceId, ownerId:pin.ownerId});
    await f.restart();
    attach(f.core, origin, {
        VCP_CORE_R3_HOME:home, VCP_CORE_R3_ANCHOR:anchor, VCP_CORE_R3_NATIVE_OWNER:ownerId,
        VCP_CORE_R3_PERSISTENT:'1', VCP_CORE_R3_FINGERPRINT:pin.fingerprint, VCP_CORE_R3_DEVICE_ID:pin.deviceId
    });
    f.core.remoteDesktopRouter = f.core.remote.router('desktop');
    const transport = transportFor(origin, identity);
    await assert.rejects(transport.authenticate(), {code:'TRUSTED_CLIENT_NOT_ENROLLED'});
    const {client:enrolled} = await transport.enroll();
    assert.equal(enrolled.productionAdmission, 'DENIED');
    assert.equal(enrolled.implementationProfileId, 'vcp_chat.c2.r3');

    const route = '/core/api/' + workspace + '/' + topic.key;
    const work = await runtime.send(route + '/send', {body:{text:'帮我等两份合成资料', requestId:randomUUID()}});
    await wait(() => f.core.store.work(work.id)?.status === 'completed', 'synthetic chat');
    const request = {kind:'accept', operationId:randomUUID(), messageId:work.messageId, expected:0,
        wait:{count:2, until:Date.now() + 3600000}};
    assert.deepEqual(await runtime.manageCommitment(descriptor, request), {cancelled:true});
    const status = async () => (await runtime.getExecutionStatus(descriptor)).responsibilities;
    assert.equal((await status()).items.length, 0);
    consent = true;
    const accepted = await runtime.manageCommitment(descriptor, request);
    assert.equal(accepted.receipt.version, 1);
    const until = Math.floor(Date.now()/1000) * 1000 + 27 * 3600000;
    const renewal = {kind:'renew', expected:1, id:accepted.receipt.id, grant:request.operationId,
        from:request.wait.until, operationId:randomUUID(), wait:{count:2, until}};
    assert.equal((await runtime.manageCommitment(descriptor, renewal)).receipt.version, 2);

    const directory = (await status()).items[0].progress.directory;
    const current = () => f.core.commitments.store.get(ownerId, request.operationId);
    fs.writeFileSync(path.join(directory, 'first.txt'), '第一份合成资料');
    await wait(() => current().progress.count === 1, 'first material');
    assert.equal(provider.calls.length, 1);
    await runtime.close();
    runtime = null;
    fs.writeFileSync(path.join(directory, 'second.txt'), '第二份合成资料');
    await wait(() => current().progress.state === 'delivered', 'delivery without a desktop runtime');
    runtime = await openLocalCore(options);
    assert.equal(runtime.cloudSigner().target.deviceId, pin.deviceId);
    const restored = await desktopIdentity(profile, client(), origin);
    const reopened = await transportFor(origin, restored).authenticate();
    assert.equal(reopened.client.clientEnrollmentId, enrolled.clientEnrollmentId);
    const snapshot = await status();
    assert.equal(snapshot.items.length, 1);
    assert.equal(snapshot.items[0].progress.until, until);
    assert.equal(snapshot.items[0].progress.renewableGrant, request.operationId);
    assert.equal(snapshot.preciseRenew, true);
    assert.equal(snapshot.signingOnly, true);
    const messages = await runtime.send(route + '/messages');
    assert.equal(messages.messages.filter(m => m.id === current().progress.last.reply).length, 1);
    assert.equal(provider.calls.length, 2);
});
