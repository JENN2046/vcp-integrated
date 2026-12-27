'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { TrustedClientAuthorityStore } = require('../trustedClientAuthorityStore');
const { createTrustedHumanRouter } = require('../../core/trustedHuman');
const { CommitmentStore, fail } = require('./store');
const { Commitments } = require('./index');

const profile = 'vcp_chat.r3.daily';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function requireValid(value) {
    if (!value) throw fail('R3_DAILY_BINDING_INVALID');
}

// The store belongs to the workspace and owner. Each authenticated enrollment
// binds a distinct desktop to a key in the existing anchored registry.
function options(core, env) {
    const origin = env.VCP_CORE_PUBLIC_ORIGIN;
    const root = env.VCP_CORE_R3_HOME, anchorRoot = env.VCP_CORE_R3_ANCHOR;
    const ownerId = env.VCP_CORE_R3_NATIVE_OWNER;
    requireValid(env.VCP_CORE_R3_PERSISTENT === '1' && !env.VCP_R3_ISOLATED_ENROLLMENT &&
        !env.VCP_CORE_R3_DEVICE_ID && !env.VCP_CORE_R3_FINGERPRINT &&
        origin && origin !== core.remote.url.origin && new URL(origin).protocol === 'https:' &&
        core.remote.origins.get(new URL(origin).host)?.origin === origin &&
        core.workspace && core.store.storageId && ownerId?.trim() &&
        path.isAbsolute(root) && path.isAbsolute(anchorRoot));
    const slots = JSON.parse(env.VCP_CORE_R3_DAILY_SIGNERS);
    requireValid(Array.isArray(slots) && slots.length >= 1 && slots.length <= 2);
    const devices = new Map(), keys = new Set();
    for (const slot of slots) {
        requireValid(slot && uuid.test(slot.deviceId) && (slot.fingerprint === null || /^[0-9a-f]{64}$/.test(slot.fingerprint)) &&
            !keys.has(slot.fingerprint) && !devices.has(slot.deviceId) && slot.origin === origin &&
            slot.ownerId === ownerId && slot.workspace === core.workspace && slot.storageId === core.store.storageId);
        if (slot.fingerprint) keys.add(slot.fingerprint);
        devices.set(slot.deviceId, {...slot, keyVersion:1});
    }
    return {devices, registryRoot:path.join(root,'signers'), anchorRoot,
        file:path.join(root,'responsibilities.sqlite'),
        binding:{profile, origin, workspace:core.workspace, storageId:core.store.storageId, ownerId}};
}

// Explicit, offline, create-only. A missing store at startup is never provisioned.
function provisionDaily(core, env) {
    const opts = options(core, env);
    for (const dir of [env.VCP_CORE_R3_HOME, opts.registryRoot, opts.anchorRoot]) fs.mkdirSync(dir,{mode:0o700});
    const registry = TrustedClientAuthorityStore.initialize({...opts,
        responsibilityHead:CommitmentStore.emptyHead(opts.binding)});
    new CommitmentStore({...opts, authorityStore:registry, create:true},
        {...opts.binding, authority:registry.snapshot().hostAuthorityId}).close();
}

function attachDaily(core, env) {
    const opts = options(core, env);
    const { devices, binding } = opts;
    const registry = new TrustedClientAuthorityStore({...opts, bindResponsibilities:true});
    const snapshot = registry.snapshot();
    const routers = new Map();
    for (const {deviceId, fingerprint} of devices.values()) {
        for (const r of snapshot.clients) {
            requireValid(r.implementationProfileId === profile);
            if (r.publicKeyFingerprint === fingerprint) requireValid(r.r3DeviceId === deviceId);
            if (r.r3DeviceId === deviceId && r.enrollmentState === 'ENROLLED')
                requireValid(r.publicKeyFingerprint === fingerprint);
        }
        if (fingerprint) routers.set(deviceId, createTrustedHumanRouter({origin:binding.origin,store:registry,
            fingerprint,daily:true,researchDeviceId:deviceId}));
    }
    const daily = {origin:binding.origin, ownerId:binding.ownerId, devices, routers, registry, profile};
    let store;
    try {
        store = new CommitmentStore({...opts, authorityStore:registry},
            {...binding,authority:snapshot.hostAuthorityId});
    } catch (error) {
        if (error.code === 'COMMITMENT_STORE_MISSING') {
            // The verified registry can still revoke a matching device. Do
            // not expose empty slots, issue new enrollments or recreate work.
            for (const [id,slot] of devices) {
                if (snapshot.clients.some(c=>c.r3DeviceId===id && c.enrollmentState==='ENROLLED' &&
                    c.publicKeyFingerprint===slot.fingerprint)) continue;
                routers.delete(id);
                devices.delete(id);
            }
            if (routers.size) core.remote.dailySigners={...daily,revokeOnly:true};
        }
        throw error;
    }
    const domain = new Commitments(core,store,{store:registry,client:id=>registry.get(id)});
    domain.daily = daily;
    core.commitments = domain;
    core.remote.dailySigners = daily;
}
module.exports = { provisionDaily, attachDaily, options };
