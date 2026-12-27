'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { filterChatModels } = require('./nativeSync/contracts.generated.cjs');
const { CoreSingleClient } = require('./nativeSync/coreSingleClient');
const { createCoreConnectionStatus } = require('../nativeSyncDesktopRuntime/coreConnectionStatus');
const { openCoreWs, SCOPES } = require('./coreWsClient.cjs');
const { registerNativeSyncQueries } = require('./nativeSync/queries');
const { durableJson } = require('./nativeSync/durableJson');
const { ownedJson } = require('./nativeSync/sharedLocal');
const { fail, stable } = require('./nativeSync/protocol');
const { DesktopAttachments } = require('./nativeSync/attachments');
const { extractAgentDTO } = require('../../VCPDistributedServer/Plugin/VCPMobileSync/dto/agent.dto');
const { extractGroupDTO } = require('../../VCPDistributedServer/Plugin/VCPMobileSync/dto/group.dto');

function mapTopic(descriptor) {
    const { itemType = 'agent', itemId, topicId } = descriptor;
    if (!['agent','group'].includes(itemType) || [itemId, topicId].some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id))) {
        throw fail('INVALID_CORE_TOPIC');
    }
    return { local: { itemType, itemId, topicId },
        sharedId: 'local_' + createHash('sha256').update(JSON.stringify([itemType,itemId,topicId])).digest('hex') };
}

const agentConfiguration = config => {
    const projected = extractAgentDTO(config);
    if (Array.isArray(config.stripRegexes)) projected.stripRegexes = config.stripRegexes;
    return projected;
};

class LocalCoreClient extends CoreSingleClient {
    owns(descriptor) {
        return this.runtime.enabled && ['agent','group'].includes(descriptor?.itemType || 'agent');
    }

    mapping(descriptor) { return mapTopic(descriptor); }
    route(mapping, resource) {
        return this.runtime.base + '/' + encodeURIComponent(this.runtime.workspace) + '/' + mapping.sharedId + '/' + resource;
    }

    async listModels() {
        this.runtime.assertSharedAccess();
        const data = await this.runtime.send(this.runtime.base + '/' + encodeURIComponent(this.runtime.workspace) + '/models');
        if (!Array.isArray(data?.data)) throw fail('CORE_MODEL_CATALOG_UNAVAILABLE');
        return data.purpose === 'chat' ? data.data : filterChatModels(data.data);
    }

    async announceResources() {
        const { nativeSyncRouteId } = require('./topicSponsorDelivery');
        await this.runtime.send(this.runtime.base + '/' + encodeURIComponent(this.runtime.workspace) + '/resource-node', {
            body: { routeHash: createHash('sha256').update(nativeSyncRouteId).digest('hex') }
        });
    }

    async history(descriptor) {
        try { await this.runtime.define(descriptor); }
        catch (error) {
            if (error.code !== 'NETWORK_UNAVAILABLE') throw error;
        }
        return super.history(descriptor);
    }

    async send(descriptor, message) {
        await this.runtime.define(descriptor);
        return super.send(descriptor, message);
    }

    async defineTopic(descriptor) { await this.runtime.define(descriptor); }
    assertCanConfigure() { this.runtime.assertCanConfigure(); }
    groupMode(descriptor) { return this.runtime.groupModes.get(this.mapping(descriptor).sharedId); }
    async invite(descriptor, member, redo) { await this.runtime.define(descriptor); return super.invite(descriptor, member, redo); }
    async jev(descriptor, action, member) { await this.runtime.define(descriptor); return super.jev(descriptor, action, member); }
    async gameEvent(descriptor, payload) { await this.runtime.define(descriptor); return super.gameEvent(descriptor, payload); }
    async gameTurn(descriptor, payload) { await this.runtime.define(descriptor); return super.gameTurn(descriptor, payload); }
}

async function openLocalCore({ queue, appDataRoot, workspace, readSettings, readAgent, readGroup,
    ipcMain, getMainWindow, notify, notifyExecutionStatus, notifyGroupEvent, notifyTrustedApproval, reviewCommitment, storeAttachment, writeOwner, updateOwnerTopics, notifyDirectory,
    remoteOrigin, remoteToken, remotePairCode, expectedStorageId = process.env.VCPCHAT_CORE_EXPECTED_STORAGE_ID,
    assertActive = () => {}, connectionStatus, onStartupStage = () => {}, registerRuleProvider, pairedAdminEnabled = false }) {
    assertActive();
    const settings = await readSettings();
    const cloud = require('../bootstrap/mac-cloud.cjs').active;
    if (cloud && (cloud.origin !== remoteOrigin || cloud.workspace !== workspace ||
        expectedStorageId !== cloud.storageId || remoteToken)) throw fail('CORE_LOCAL_PROFILE_CHANGED');
    const remote = Boolean(remoteOrigin);
    const endpoint = new URL(remoteOrigin || settings.vcpServerUrl);
    let credential = remote ? remoteToken : settings.vcpApiKey;
    if (endpoint.username || endpoint.password || (remote
        ? endpoint.protocol !== 'https:' || endpoint.origin !== remoteOrigin
        : !['http:', 'https:'].includes(endpoint.protocol) || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
            typeof credential !== 'string' || !credential.trim())) {
        throw fail(remote ? 'CORE_REMOTE_HTTPS_ORIGIN_REQUIRED' : 'CORE_LOCAL_REQUIRES_AUTHENTICATED_LOOPBACK');
    }
    const root = path.resolve(appDataRoot);
    const dir = path.join(root, '.vcp-core');
    const marker = path.join(dir, 'profile.json');
    const previous = await ownedJson(root, marker, { optional: true });
    if (cloud && previous && (previous.storageId !== cloud.storageId || remotePairCode))
        throw fail('CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED');
    // This migration is explicit and limited to the two known addresses of
    // the same deployment. A profile never sends its device token elsewhere.
    const allowedMigration = previous?.remote && remote && previous.storageId &&
        new Set([previous.origin, endpoint.origin]).size === 2 &&
        [previous.origin, endpoint.origin].every(value =>
            ['https://core.skmt617.top:18443', 'https://vcp.skmt617.top'].includes(value));
    if (previous && (previous.workspace !== workspace || previous.origin !== endpoint.origin && !allowedMigration || Boolean(previous.remote) !== remote)) {
        throw fail('CORE_LOCAL_PROFILE_CHANGED');
    }
    if (allowedMigration && (remotePairCode || remoteToken)) throw fail('CORE_MIGRATION_REQUIRES_EXISTING_DEVICE');
    if (queue.syncPolicy?.isRecoveryFence || queue.syncPolicy?.sharedSpaceId ||
        await ownedJson(root, path.join(root, '.native-sync', 'connection.json'), { optional: true })) {
        throw fail('CORE_LOCAL_REQUIRES_SEPARATE_PROFILE');
    }
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const binding = { workspace, origin: endpoint.origin, ...(remote && { remote: true }) };
    if (!previous && !remote) await durableJson(marker, { ...binding, storageId: null });
    if (previous && !Object.hasOwn(previous, 'storageId') && !expectedStorageId) {
        throw fail('CORE_DATABASE_IDENTITY_REQUIRED');
    }
    let storageId = previous?.storageId || expectedStorageId;
    if (storageId && !/^[0-9a-f-]{36}$/.test(storageId)) throw fail('CORE_DATABASE_IDENTITY_REQUIRED');
    const status = remote ? connectionStatus || createCoreConnectionStatus() : null;
    status?.begin({ origin: endpoint.origin, workspace, configured: Boolean(previous?.storageId) });
    let renewal;
    const request = async (route, options = {}) => {
        // Explicit candidate credentials are inspected without changing the active binding's status.
        if (options.pairedAdmin && !['/core/api/r3-admin/handoff','/core/api/r3-admin/session/exchange','/core/api/r3-admin/session'].includes(route))
            throw fail('R3_ADMIN_PAIR_REQUIRED');
        const ticket = options.connectionTicket || (!Object.hasOwn(options, 'credential') ? status?.startRequest() : null);
        try {
            if (renewal && !Object.hasOwn(options, 'credential')) await renewal.ensure();
            const requestCredential = Object.hasOwn(options, 'credential') ? options.credential : credential;
            const response = await fetch(endpoint.origin + route, {
                ...(cloud && {dispatcher:cloud.dispatcher}),
                method: options.method || (options.body ? 'POST' : 'GET'),
                headers: { ...(storageId && { 'X-VCP-Core-Storage-Id': storageId }), ...(requestCredential && { Authorization: 'Bearer ' + requestCredential }),
                    ...(options.pairedAdmin && { Origin: endpoint.origin }),
                    ...(options.adminCookie && { Cookie: options.adminCookie }),
                    ...(options.body && { 'Content-Type': 'application/json' }) },
                ...(options.body && { body: JSON.stringify(options.body) }),
                redirect: 'error', cache: 'no-store', signal: options.signal || AbortSignal.timeout(15000)
            });
            if (!response.ok) {
                const data = await response.json().catch(() => null);
                if(options.pairedAdmin && data?.code==='R3_ADMIN_PAIRED_OWNER_REQUIRED')
                    throw Object.assign(fail(data.code),{status:response.status});
                throw Object.assign(fail(data?.error?.code || 'CORE_REQUEST_FAILED'), { status: response.status });
            }
            if (!options.connectionTicket && !options.observation) status?.requestSucceeded(ticket);
            return response;
        } catch (error) {
            const problem = error.status ? error : fail('NETWORK_UNAVAILABLE');
            if (!options.signal?.aborted && !(options.observation && problem.code === 'NETWORK_UNAVAILABLE')) {
                status?.requestFailed(ticket, problem);
            }
            throw problem;
        }
    };
    const base = remote ? '/core/api' : '/api/core';
    const workspaceRoute = base + '/' + encodeURIComponent(workspace);
    const readRemotePermissions = async (candidate = credential, connectionTicket = null) => {
        const session = await (await request(base + '/session', { credential: candidate, connectionTicket })).json();
        if (!Array.isArray(session.permissions)) throw fail('CORE_REMOTE_DEVICE_INVALID');
        if (session.workspace !== workspace || !session.permissions.includes('read')) {
            throw Object.assign(fail('CORE_WORKSPACE_FORBIDDEN'), { status: 403 });
        }
        if (session.wsTicketVersion === 1 && !/^[0-9a-f-]{36}$/.test(session.deviceId || '')) throw fail('CORE_REMOTE_DEVICE_INVALID');
        const signer = session.responsibilitySigner;
        const dailySigner = signer?.profile === 'vcp_chat.r3.daily' && session.permissions.includes('execute') &&
            typeof signer.ownerId === 'string' && signer.ownerId.trim() &&
            (signer.fingerprint === null || /^[a-f0-9]{64}$/.test(signer.fingerprint)) ?
            {ownerId:signer.ownerId, fingerprint:signer.fingerprint, ...(signer.revokeOnly===true && {revokeOnly:true})} : null;
        const admin = session.pairedAdmin;
        return { ...(dailySigner && {dailySigner}),
            ...(admin?.enabled === true && {pairedAdmin:{owner:admin.owner===true}}),
            permissions: new Set(session.permissions), wsTicketVersion: session.wsTicketVersion === 1 ? 1 : 0,
            deviceId: typeof session.deviceId === 'string' ? session.deviceId : null };
    };
    let permissions, remoteSession, storage, stored, pendingDevice;
    let currentMarker = previous;
    const secretFile = path.join(dir, 'device.json');
    const safeStorageAvailable = () => storage?.isEncryptionAvailable() && storage.getSelectedStorageBackend?.() !== 'basic_text';
    const validateIdentity = identity => {
        if (identity.workspace !== workspace || !/^[0-9a-f-]{36}$/.test(identity.storageId || '') ||
            storageId && identity.storageId !== storageId) throw fail('CORE_DATABASE_IDENTITY_MISMATCH');
        return identity.storageId;
    };
    const enroll = async code => {
        if (!safeStorageAvailable()) throw fail('CORE_REMOTE_KEYRING_REQUIRED');
        const enrollment = await (await request(base + '/pair', { body: { code }, credential: null })).json();
        if (enrollment.workspace !== workspace || !/^[A-Za-z0-9_-]{43}$/.test(enrollment.token)) throw fail('CORE_REMOTE_DEVICE_INVALID');
        return enrollment.token;
    };
    const inspectCredential = async (candidate, connectionTicket = null, reportStage = () => {}) => {
        const current = await readRemotePermissions(candidate, connectionTicket);
        reportStage('storage-identity');
        const identity = await (await request(workspaceRoute + '/identity', { credential: candidate, connectionTicket })).json();
        return { ...current, storageId: validateIdentity(identity) };
    };
    async function persistConnection(device) {
        assertActive();
        const nextMarker = { ...binding, storageId };
        let changedDevice = false, changedMarker = false;
        try {
            if (device) {
                changedDevice = true;
                await durableJson(secretFile, device);
            }
            if (currentMarker?.storageId !== storageId || currentMarker?.origin !== binding.origin) {
                changedMarker = true;
                await durableJson(marker, nextMarker);
            }
        } catch (error) {
            // Preserve the previous binding if either native atomic replace fails.
            if (changedMarker) {
                if (currentMarker) await durableJson(marker, currentMarker);
                else await fs.rm(marker, { force: true });
            }
            if (changedDevice) {
                if (stored) await durableJson(secretFile, stored);
                else await fs.rm(secretFile, { force: true });
            }
            throw error;
        }
        currentMarker = nextMarker;
        if (device) stored = device;
    }
    if (remote) {
        onStartupStage('device-authentication');
        storage = require('electron').safeStorage;
        stored = await ownedJson(root, secretFile, { optional: true });
        if (!credential && remotePairCode) {
            credential = await enroll(remotePairCode);
            pendingDevice = { encrypted: storage.encryptString(credential).toString('base64') };
        } else if (!credential && stored) {
            // A saved device is not revoked simply because the OS keyring is
            // inaccessible. Preserve its ciphertext and report the keyring fault.
            try {
                credential = require('../bootstrap/mac-profile.cjs').duringKeychainAccess(() => {
                    if (!safeStorageAvailable()) throw fail('CORE_REMOTE_KEYRING_REQUIRED');
                    return storage.decryptString(Buffer.from(stored.encrypted, 'base64'));
                });
            } catch {
                throw fail('CORE_REMOTE_KEYRING_REQUIRED');
            }
        }
        if (!/^[A-Za-z0-9_-]{43}$/.test(credential || '')) throw fail('CORE_REMOTE_PAIR_REQUIRED');
        const recovery = !remotePairCode && !remoteToken && stored?.desktopRenewal;
        if (recovery) {
            if (recovery.origin !== endpoint.origin || recovery.storageId !== previous?.storageId ||
                !/^[a-f0-9-]{36}$/.test(recovery.deviceId)) throw fail('CORE_LOCAL_PROFILE_CHANGED');
            renewal = require('./desktopRenewal.cjs').desktopRenewal({
                binding: recovery, storage, request,
                commit: async (token,device) => {
                    await persistConnection(device);
                    credential = token;
                }
            });
            await renewal.ensure();
        }
        let inspection;
        try { inspection = await inspectCredential(credential, null, onStartupStage); }
        catch (error) {
            // Only repeat the read-only handshake, never a chat or tool request.
            if (!renewal || error.status !== 401) throw error;
            await renewal.ensure(true);
            inspection = await inspectCredential(credential, null, onStartupStage);
        }
        if (recovery && inspection.deviceId !== recovery.deviceId) throw fail('CORE_REMOTE_DEVICE_INVALID');
        permissions = inspection.permissions;
        remoteSession = inspection;
        storageId = inspection.storageId;
    } else {
        onStartupStage('storage-identity');
        const identity = await request(workspaceRoute + '/identity').then(response => response.json()).catch(error => {
            if (previous?.storageId && error.code === 'NETWORK_UNAVAILABLE') return null;
            throw error;
        });
        if (identity) {
            storageId = validateIdentity(identity);
            if (previous?.storageId !== storageId) await durableJson(marker, { ...binding, storageId });
        }
    }
    assertActive();
    const pending = new Map(), written = new Map(), commands = new Map();
    const versions = new Map(), ownerVersions = new Map();
    let rulePublication = null;
    const nativeFile = (kind, id) => path.join(root, kind === 'agent' ? 'Agents' : 'AgentGroups', id, 'config.json');
    const coreProjection = (kind, config) => kind === 'agent'
        ? agentConfiguration(config)
        : { ...extractGroupDTO(config), ...(config.modeSettings && { modeSettings: config.modeSettings }),
            ...(config.sequentialSpeakerOrder && { sequentialSpeakerOrder: config.sequentialSpeakerOrder }) };
    const ownerFingerprint = (kind, owner, topic) => JSON.stringify([coreProjection(kind, owner), topic?.name]);
    const baseline = new Map();
    const remoteProjection = path.join(dir, 'catalog.json');
    let topicRevision, directoryTimer, directoryTask, directoryEpoch = 0;
    const stopDirectory = new AbortController();
    const confirmedNames = new Map(), changedOwners = new Map();
    function watchDirectory() {
        clearTimeout(directoryTimer);
        // Normally the current topic's SSE heartbeat carries the revision.
        // An empty desktop, deleted current topic or lost stream has no heartbeat.
        if (remote && !runtime.closed && topicRevision)
            directoryTimer = setTimeout(() => observeDirectory(), 16000).unref();
    }
    function observeDirectory(hint) {
        return refreshDirectory(hint)?.catch(error => {
            if (!runtime.closed) console.warn('[Core] Topic directory refresh pending', error.code || 'CORE_DIRECTORY_INVALID');
        });
    }
    function refreshDirectory(hint) {
        if (!remote || runtime.closed) return;
        watchDirectory();
        if (hint && hint === topicRevision) return;
        if (directoryTask) return directoryTask;
        directoryTask = loadRemoteDirectory(undefined, true)
            .finally(() => { directoryTask = null; watchDirectory(); });
        return directoryTask;
    }
    async function loadRemoteDirectory(reportStage = () => {}, live = false) {
        const epoch = directoryEpoch;
        const check = () => {
            runtime.assertSharedAccess();
            if (live && (epoch !== directoryEpoch || redoPairing)) throw fail('CORE_CONNECTION_CHANGED');
        };
        const suffix = live && topicRevision ? '?since=' + encodeURIComponent(topicRevision) : '';
        const snapshot = await (await request(workspaceRoute + '/desktop-directory' + suffix, {
            signal: AbortSignal.any([stopDirectory.signal, AbortSignal.timeout(15000)])
        })).json();
        check();
        if (live && snapshot.unchanged === true && snapshot.topicRevision === topicRevision) return;
        if (!Array.isArray(snapshot.agents) || !Array.isArray(snapshot.topics)) throw fail('CORE_DIRECTORY_INVALID');
        reportStage('directory-projection');
        const owners = new Map();
        for (const item of snapshot.agents) {
            owners.set('agent:' + item.id, { kind: 'agent', id: item.id, config: item.config, topics: [] });
            if (!live || !ownerVersions.has(item.id)) ownerVersions.set(item.id, item.version);
        }
        for (const row of snapshot.topics) {
            const { sharedId } = mapTopic({ itemType: row.ownerType, itemId: row.ownerId, topicId: row.topicId });
            if (row.key !== sharedId) throw fail('CORE_DIRECTORY_INVALID');
            const identity = row.ownerType + ':' + row.ownerId;
            let owner = owners.get(identity);
            if (!owner) owners.set(identity, owner = { kind: row.ownerType, id: row.ownerId, topics: [], config: row.config.group || row.config });
            owner.topics.push({ id: row.topicId, name: row.name, createdAt: row.createdAt ?? null });
            if (live && versions.get(sharedId) > row.version) throw fail('CORE_DIRECTORY_STALE');
        }
        const last = await ownedJson(root, remoteProjection, { optional: true });
        for (const [identity, owner] of owners) {
            const { kind, id, config, topics } = owner;
            const current = await ownedJson(root, nativeFile(kind, id), { optional: true });
            const managedTopics = new Set(last?.[identity] || []);
            check();
            if (live && current) {
                // Re-merge inside the native writer. A topic notice must never
                // replace local ordering, drafts, agent settings or the selection.
                const incoming = new Map(topics.map(t => [t.id, t]));
                const key = topicId => mapTopic({ itemType: kind, itemId: id, topicId }).sharedId;
                const merge = value => {
                    check();
                    if (value._historyDeleting) return value;
                    const seen = new Set(value._historyDeletedTopics || []);
                    const kept = [];
                    for (const t of value.topics || []) {
                        seen.add(t.id);
                        const next = incoming.get(t.id);
                        if (!next && managedTopics.has(t.id)) continue;
                        kept.push(next && confirmedNames.get(key(t.id)) === t.name && next.name !== t.name
                            ? { ...t, name: next.name } : t);
                    }
                    const added = topics.filter(t => !seen.has(t.id)).reverse();
                    if (!added.length && kept.length === value.topics.length && kept.every((t,i) => t === value.topics[i])) return value;
                    const list = [...added, ...kept];
                    return { ...value, topics: list, current_topic_id: managedTopics.has(value.current_topic_id) &&
                        !incoming.has(value.current_topic_id) ? list[0]?.id ?? null : value.current_topic_id };
                };
                if (merge(current) !== current) {
                    await updateOwnerTopics(kind, id, merge);
                    changedOwners.set(identity, { ownerType: kind, ownerId: id });
                }
                continue;
            }
            const kept = (current?.topics || []).filter(topic => !managedTopics.has(topic.id) && !topics.some(row => row.id === topic.id));
            const projected = {
                ...current, ...coreProjection(kind, kind === 'agent' && config.promptTemplate ? { ...config, systemPrompt: config.promptTemplate } : config), id, _historyDeleting: false, topics: [...topics, ...kept],
                current_topic_id: topics.some(row => row.id === current?.current_topic_id) ? current.current_topic_id : topics[0]?.id || kept[0]?.id
            };
            await writeOwner(kind, id, projected, Boolean(current));
            changedOwners.set(identity, { ownerType: kind, ownerId: id });
        }
        for (const [identity, topics] of Object.entries(last || {})) {
            if (owners.has(identity)) continue;
            const [kind, id] = identity.split(':');
            if (!['agent', 'group'].includes(kind) || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw fail('CORE_DIRECTORY_INVALID');
            const current = await ownedJson(root, nativeFile(kind, id), { optional: true });
            if (!current) continue;
            const remaining = current.topics.filter(topic => !topics.includes(topic.id));
            check();
            if (live) await updateOwnerTopics(kind, id, value => {
                check();
                const kept = value.topics.filter(topic => !topics.includes(topic.id));
                return { ...value, topics: kept, _historyDeleting: !kept.length };
            });
            else await writeOwner(kind, id, { ...current, topics: remaining, _historyDeleting: !remaining.length }, true);
            changedOwners.set(identity, { ownerType: kind, ownerId: id });
        }
        check();
        for (const row of snapshot.topics) {
            const mapping = mapTopic({ itemType: row.ownerType, itemId: row.ownerId, topicId: row.topicId });
            const key = mapping.sharedId;
            const { kind, config } = owners.get(row.ownerType + ':' + row.ownerId);
            const projected = kind === 'agent' && config.promptTemplate ? { ...config, systemPrompt: config.promptTemplate } : config;
            if (!live || !versions.has(key) || confirmedNames.get(key) !== row.name) {
                versions.set(key, row.version);
                baseline.set(key, ownerFingerprint(kind, projected, row));
                written.delete(key);
            }
            confirmedNames.set(key, row.name);
            runtime.localTopics.set(key, mapping);
            if (row.config.group) runtime.groupModes.set(key, row.config.group.mode);
        }
        await durableJson(remoteProjection, Object.fromEntries([...owners].map(([key, row]) => [key, row.topics.map(topic => topic.id)])));
        check();
        if (live) {
            for (const change of changedOwners.values()) notifyDirectory?.(change);
        } else notifyDirectory?.();
        changedOwners.clear();
        topicRevision = snapshot.topicRevision;
    }
    const redoAuthorityInstance = randomUUID();
    let redoAuthorityGeneration = 0, redoDraftWrites = 0, redoPairing = false;
    const redoIdentity = () => ({
        origin: endpoint.origin, workspace, storageId, deviceId: remote ? remoteSession?.deviceId : null
    });
    async function configureConnection({ origin, pairCode }) {
        runtime.assertSharedAccess();
        if (rulePublication) throw fail('CORE_CONFIGURATION_BUSY');
        if (cloud && pairCode) throw fail('CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED');
        if (!remote || origin !== endpoint.origin) throw fail('CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED');
        if (renewal) await renewal.ensure();
        const candidate = pairCode ? await enroll(pairCode) : credential;
        const ticket = pairCode ? null : status.startRequest();
        let inspection;
        try { inspection = await inspectCredential(candidate, ticket); }
        catch (error) { if (ticket) status.sessionFailed(ticket, error); throw error; }
        runtime.assertSharedAccess();
        const device = pairCode ? { encrypted: storage.encryptString(candidate).toString('base64') } : null;
        if (device && renewal) { await renewal.stop(); renewal = null; }
        await persistConnection(device);
        runtime.assertSharedAccess();
        if (ticket && !status.verifySession(ticket, inspection.permissions, { identityVerified: true })) {
            throw fail('CORE_CONNECTION_CHANGED');
        }
        credential = candidate;
        permissions = inspection.permissions;
        remoteSession = inspection;
        status.activate(permissions);
        // Reopen only the native observation stream; never replay a Work or command.
        const observer = runtime.coreSingle.observer;
        const mapping = observer && runtime.localTopics.get(observer.key);
        if (observer) {
            await runtime.coreSingle.close();
            runtime.assertSharedAccess();
            if (mapping) runtime.coreSingle.observe(mapping);
        }
        return { remote: true, authenticated: true, read: permissions.has('read'), config: permissions.has('config') };
    }

    const runtime = {
        enabled: true, root, dir, workspace, base, queue, notify, notifyExecutionStatus, notifyGroupEvent, storeAttachment, readOnly: false,
        notifyTrustedApproval: remote ? (type, event) => notifyTrustedApproval?.(type, event, endpoint.origin, workspace) : undefined,
        connectionStatus: status,
        groupModes: new Map(), localTopics: new Map(), onTopicRevision: observeDirectory,
        attachments: { localFile: DesktopAttachments.prototype.localFile.bind({ root }) },
        execution: { async run(key, fn) {
            const op = (commands.get(key) || Promise.resolve()).catch(() => {}).then(fn);
            commands.set(key, op);
            try { return await op; }
            finally { if (commands.get(key) === op) commands.delete(key); }
        } },
        close: null,
        captureRedoAuthority(expectedStamp) {
            const identity = redoIdentity();
            const key = stable(identity);
            const generation = redoAuthorityGeneration;
            const stamp = createHash('sha256').update(stable([redoAuthorityInstance, generation, identity])).digest('hex');
            if (expectedStamp !== undefined && expectedStamp !== stamp) {
                throw fail('CORE_REGENERATION_AUTHORITY_UNCONFIRMED');
            }
            const assertCurrent = () => {
                runtime.assertSharedAccess();
                if (!identity.storageId || remote && !identity.deviceId || redoPairing ||
                    redoAuthorityGeneration !== generation || stable(redoIdentity()) !== key) {
                    throw fail('CORE_REGENERATION_AUTHORITY_UNCONFIRMED');
                }
            };
            assertCurrent();
            return {
                identity, stamp, assertCurrent,
                async send(route, options) {
                    assertCurrent();
                    try {
                        return await runtime.send(route, options);
                    } finally {
                        assertCurrent();
                    }
                },
                async writeDraft(file, value) {
                    assertCurrent();
                    // A new pairing must not publish while a draft change is committing.
                    redoDraftWrites++;
                    try {
                        await durableJson(file, value);
                    } finally {
                        redoDraftWrites--;
                    }
                }
            };
        },
        assertSharedAccess() { if (runtime.closed) throw fail('HOST_DRAINING'); assertActive(); },
        async getSessionStatus() {
            if (!remote) return null;
            runtime.assertSharedAccess();
            const ticket = status.startRequest();
            try {
                if (renewal) await renewal.ensure();
                const current = await readRemotePermissions(credential, ticket);
                runtime.assertSharedAccess();
                if (!status.verifySession(ticket, current.permissions)) throw fail('CORE_CONNECTION_CHANGED');
                permissions = current.permissions;
                remoteSession = current;
                return { remote: true, authenticated: true, read: permissions.has('read'), config: permissions.has('config') };
            } catch (error) {
                if (error.code !== 'CORE_CONNECTION_CHANGED') status.sessionFailed(ticket, error);
                throw error;
            }
        },
        async configureConnection(options) {
            if (!options.pairCode) return configureConnection(options);
            if (redoPairing || redoDraftWrites) throw fail('CORE_CONFIGURATION_BUSY');
            directoryEpoch++;
            redoPairing = true;
            redoAuthorityGeneration++;
            try {
                return await configureConnection(options);
            } finally {
                redoPairing = false;
            }
        },
        hasPairedAdmin() { return pairedAdminEnabled || !!remoteSession?.pairedAdmin; },
        async beginPairedAdmin(confirmLocalOwner) {
            if (!runtime.hasPairedAdmin() || !remote || !currentMarker?.remote || !remoteSession?.deviceId)
                throw fail('R3_ADMIN_PAIR_REQUIRED');
            const identity=redoIdentity(), generation=redoAuthorityGeneration;
            if (!pairedAdminEnabled && !remoteSession.pairedAdmin.owner) throw fail('R3_ADMIN_OWNER_REQUIRED');
            if (!permissions.has('config')) throw fail('R3_ADMIN_PAIR_REQUIRED');
            if (renewal) await renewal.ensure();
            const bearer=credential;
            const assertCurrent=()=>{
                if(runtime.closed||redoPairing||redoAuthorityGeneration!==generation||!currentMarker?.remote||
                    stable(redoIdentity())!==stable(identity)||!permissions.has('config')||
                    currentMarker.origin!==identity.origin||currentMarker.workspace!==identity.workspace||currentMarker.storageId!==identity.storageId)
                    throw fail('R3_ADMIN_CONNECTION_CHANGED');
                if (!pairedAdminEnabled && !remoteSession.pairedAdmin?.owner) throw fail('R3_ADMIN_OWNER_REQUIRED');
                runtime.assertSharedAccess();
            };
            const {beginPairedAdmin,verifyLeaf,COOKIE}=require('./pairedAdminHandoff.cjs');
            let missingOwner=false;
            const open=async()=>{
                const access=await beginPairedAdmin({
                    identity,profile:pairedAdminEnabled?undefined:currentMarker,assertCurrent,
                    certificate:origin=>verifyLeaf(origin,cloud?.ca),
                    request:async(route,body,sendPair)=>{
                        try { return await request(route,{body,credential:sendPair?bearer:null,pairedAdmin:true}); }
                        catch(error){
                            missingOwner=sendPair && error.status===403 && error.code==='R3_ADMIN_PAIRED_OWNER_REQUIRED';
                            throw error;
                        }
                    }
                });
                // A Core restart or bearer rotation invalidates only the short-lived
                // admin session. Check it without ever sending a pairing token.
                async function sessionValid() {
                    assertCurrent();
                    if (bearer!==credential || access.expiresAt<=Date.now()) return false;
                    try {
                        const response=await request('/core/api/r3-admin/session',{pairedAdmin:true,
                            credential:null, adminCookie:COOKIE+'='+access.cookie});
                        const info=await response.json();
                        assertCurrent();
                        return info.pairedOwner===true && info.workspace===workspace &&
                            info.audience==='r3-admin-panel' && Number.isSafeInteger(info.expiresAt) && access.expiresAt>Date.now();
                    } catch (error) {
                        if (error.status===401 || error.status===403) return false;
                        throw error;
                    }
                }
                return Object.freeze({...access, sessionValid});
            };
            try { return await open(); }
            catch(error){
                if(!pairedAdminEnabled||!missingOwner||error.code!=='R3_ADMIN_OWNER_REQUIRED'||typeof confirmLocalOwner!=='function')throw error;
                assertCurrent();
                if(!await confirmLocalOwner(Object.freeze({...identity}),assertCurrent))return null;
                assertCurrent();
                return open();
            }
        },
        dailySigner() {
            if (!remote || !remoteSession?.dailySigner || !remoteSession.deviceId || !runtime.canExecute() ||
                runtime.closed || redoPairing || !currentMarker?.remote ||
                currentMarker.storageId !== storageId || currentMarker.origin !== endpoint.origin ||
                currentMarker.workspace !== workspace) return null;
            return {...redoIdentity(), ...remoteSession.dailySigner, daily:true, title:'日用版 · 责任签署'};
        },
        cloudSigner() {
            runtime.assertSharedAccess();
            if ((!cloud && !pairedAdminEnabled && !runtime.dailySigner()) || !runtime.canExecute() || !remoteSession?.deviceId) throw fail('R3_IDENTITY_REQUIRED');
            const target = redoIdentity();
            return {target, post(url, options) {
                runtime.assertSharedAccess();
                const path = new URL(url);
                if (path.origin !== (cloud?.origin || endpoint.origin) || path.search || path.hash || !path.pathname.startsWith('/core/api/human-client/') ||
                    options.method !== 'POST' || target.deviceId !== remoteSession?.deviceId || !runtime.canExecute())
                    throw fail('CORE_CONNECTION_CHANGED');
                // Use the native device and database headers without exposing either credential.
                return request(path.pathname, {body:JSON.parse(options.body),signal:options.signal});
            }};
        },
        getNativeWsAccess() {
            if (!remote) return null;
            const deviceId = remoteSession?.deviceId;
            const isCurrent = () => !runtime.closed && remoteSession?.deviceId === deviceId;
            const snapshot = status.snapshot();
            return {
                origin: endpoint.origin, deviceId, version: remoteSession?.wsTicketVersion || 0,
                error: snapshot.error, authenticated: snapshot.authenticated,
                notifications: permissions.has('notifications'), distributed: permissions.has('distributed-node'),
                approveTools: permissions.has('approve-tools'), browserRead: permissions.has('browser-read'),
                browserAccessState() {
                    if (!isCurrent() || redoPairing || !permissions.has('browser-read')) return 'blocked';
                    const latest = status.snapshot();
                    if (latest.state === 'offline' && latest.error === 'NETWORK_UNAVAILABLE') return 'offline';
                    return latest.authenticated ? 'authorized' : 'blocked';
                },
                refresh: () => runtime.getSessionStatus(),
                resumeObservation: () => {
                    if (isCurrent() && !redoPairing && status.snapshot().authenticated) runtime.coreSingle.resumeObservation();
                },
                async openSocket(channel, options = {}) {
                    runtime.assertSharedAccess();
                    if (!isCurrent()) throw fail('CORE_WS_CONNECTION_CHANGED');
                    if (remoteSession.wsTicketVersion !== 1) throw fail('WS_TICKET_UNSUPPORTED');
                    if (!Object.hasOwn(SCOPES, channel)) throw fail('WS_TICKET_RESPONSE_INVALID');
                    const ticket = status.startRequest();
                    const current = () => isCurrent() && status.current(ticket) && (options.isCurrent?.() ?? true);
                    return openCoreWs({
                        origin: endpoint.origin, channel, isCurrent: current, WebSocket: require('ws'),
                        ca: cloud?.ca, maxPayload: options.maxPayload,
                        request: async selected => (await request(workspaceRoute + '/ws-ticket', {
                            body: { channel: selected, deviceName: 'VCPChat-Desktop' },
                            connectionTicket: ticket
                        })).json(),
                        reportFailure(code) {
                            if (code === 'PAIR_REQUIRED' || code === 'CORE_DATABASE_IDENTITY_MISMATCH') {
                                status.requestFailed(ticket, Object.assign(fail(code), { status: code === 'PAIR_REQUIRED' ? 401 : 409 }));
                            }
                        }
                    });
                }
            };
        },
        assertCanConfigure() {
            runtime.assertSharedAccess();
            if (remote && !permissions.has('config')) throw fail('CORE_WORKSPACE_FORBIDDEN');
        },
        send: async (route, options) => (await request(route, options)).json(),
        download: async route => Buffer.from(await (await request(route)).arrayBuffer()),
        observeRequest: (route, signal) => request(route, { signal, observation: true }),
        nativeObject: (_kind, id) => ({ id }),
        localFor: id => ({ localId: id }),
        async defineNativeRuleOwners(agents) {
            runtime.assertCanConfigure();
            const definitions = agents.map(({id, config}) => ({
                id, config: agentConfiguration(config)
            }));
            for (const {id, config} of definitions) {
                if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw fail('INVALID_CORE_OWNER');
                const accepted = await runtime.send(workspaceRoute + '/agents/' + encodeURIComponent(id), {
                    method: 'PUT', body: { config, version: 0 }
                });
                if (accepted?.id !== id || accepted.version !== 1) throw fail('CORE_OWNER_IMPORT_UNCONFIRMED');
            }
        },
        async readRuleAuthoring() {
            runtime.assertSharedAccess();
            const snapshot = await runtime.send(workspaceRoute + '/rule-authoring');
            runtime.assertSharedAccess();
            return validateRuleAuthoringSnapshot(snapshot);
        },
        async editRuleAuthoring(body) {
            runtime.assertCanConfigure();
            if (rulePublication) throw fail('CORE_CONFIGURATION_BUSY');
            const operation = Promise.resolve().then(async () => {
                runtime.assertCanConfigure();
                const snapshot = validateRuleAuthoringSnapshot(await runtime.send(workspaceRoute + '/rule-authoring', { body }));
                runtime.assertSharedAccess();
                if (!snapshot.initialized || !snapshot.canConfigure ||
                    ![body.base.revision, body.base.revision + 1].includes(snapshot.base.revision)) {
                    throw fail('CORE_RULE_AUTHORING_RECEIPT_INVALID');
                }
                // Rule publication has no effect on topic versions or cached
                // owner definitions. Never rebase a stale topic edit here.
                return snapshot;
            });
            rulePublication = operation;
            try { return await operation; }
            finally { if (rulePublication === operation) rulePublication = null; }
        },
        async define(descriptor, redoAuthority) {
            runtime.assertSharedAccess();
            redoAuthority?.assertCurrent();
            const mapping = mapTopic(descriptor);
            const { local: { itemType, itemId, topicId }, sharedId } = mapping;
            const prior = pending.get(sharedId) || Promise.resolve();
            const operation = prior.catch(() => {}).then(async () => {
                redoAuthority?.assertCurrent();
                const owner = await (itemType === 'group' ? readGroup(itemId) : readAgent(itemId));
                redoAuthority?.assertCurrent();
                const topic = owner?.topics?.find(value => value.id === topicId);
                if (!topic || owner.error || owner._historyDeleting) throw fail('CORE_TOPIC_NOT_FOUND');
                if (remote && versions.has(sharedId) && (!permissions.has('config') ||
                    baseline.get(sharedId) === ownerFingerprint(itemType, owner, topic))) return;
                if (remote && !permissions.has('config')) throw fail('CORE_WORKSPACE_FORBIDDEN');
                const native = await queue.inspect(mapping.local);
                redoAuthority?.assertCurrent();
                if (native.history?.length) throw fail('CORE_OFFLINE_HISTORY_IMPORT_REQUIRED');
                const s = await readSettings();
                const executionPolicy = {
                    userName: s.userName || '用户', enableThoughtChainInjection: s.enableThoughtChainInjection === true,
                    enableContextSanitizer: s.enableContextSanitizer === true,
                    contextSanitizerDepth: Number(s.contextSanitizerDepth ?? 2), enableVcpToolInjection: s.enableVcpToolInjection === true,
                    enableContextCompaction: s.enableContextCompaction === true,
                    ...(typeof s.contextCompactionModel === 'string' && { contextCompactionModel: s.contextCompactionModel }),
                    ...(typeof s.contextCompactionFallbackModel === 'string' && { contextCompactionFallbackModel: s.contextCompactionFallbackModel })
                };
                let config = { ...agentConfiguration(owner), executionPolicy };
                if (itemType === 'group') {
                    const group = { ...extractGroupDTO(owner), ...(owner.modeSettings && { modeSettings: owner.modeSettings }),
                        ...(owner.sequentialSpeakerOrder && { sequentialSpeakerOrder: owner.sequentialSpeakerOrder }) };
                    const agents = await Promise.all(group.members.map(async id => {
                        const member = await readAgent(id);
                        return member && !member.error && member.model ? { id, ...agentConfiguration(member) } : { id, unavailable: true };
                    }));
                    config = { group, agents, executionPolicy };
                    redoAuthority?.assertCurrent();
                    runtime.groupModes.set(sharedId, group.mode);
                }
                const body = { ownerType: itemType, ownerId: itemId, topicId, name: topic.name || topicId,
                    createdAt: topic.createdAt ?? null, config };
                const signature = JSON.stringify(body);
                if (written.get(sharedId) !== signature) {
                    const send = redoAuthority ? redoAuthority.send : runtime.send;
                    const result = await send(runtime.coreSingle.route(mapping, 'definition'), { method: 'PUT',
                        body: { ...body, ...(remote && { version: versions.get(sharedId) ?? 0 }) } });
                    redoAuthority?.assertCurrent();
                    directoryEpoch++;
                    confirmedNames.set(sharedId, topic.name);
                    versions.set(sharedId, result.version);
                    baseline.set(sharedId, ownerFingerprint(itemType, owner, topic));
                    written.set(sharedId, signature);
                    runtime.localTopics.set(sharedId, mapping);
                }
            });
            pending.set(sharedId, operation);
            try { await operation; }
            finally { if (pending.get(sharedId) === operation) pending.delete(sharedId); }
        },
        async prepareSharedSend({ descriptor, message, localOnly, kind, targetMessage, expectedTail, redoAuthorityStamp, name }) {
            if (localOnly) return { handled: false };
            if (kind !== 'regenerate' && kind !== 'branch') return runtime.coreSingle.send(descriptor, message);
            const client = runtime.coreSingle;
            if (kind === 'regenerate') {
                if (typeof redoAuthorityStamp !== 'string' || !redoAuthorityStamp) {
                    throw fail('CORE_REGENERATION_AUTHORITY_UNCONFIRMED');
                }
                return client.regenerate(descriptor, targetMessage, expectedTail, redoAuthorityStamp);
            }
            await runtime.define(descriptor);
            const mapping = client.mapping(descriptor);
            const target = { messageId: targetMessage?.id, revision: targetMessage?.revision };
            const branch = await runtime.send(workspaceRoute + '/topic-creation', {
                body: { requestId: message.id, name, sourceKey: mapping.sharedId, branchFrom: target }
            });
            if (remote) {
                directoryEpoch++;
                await directoryTask?.catch(() => {});
                await refreshDirectory();
            }
            else {
                const { itemType, itemId } = descriptor;
                const read = itemType === 'agent' ? readAgent : readGroup;
                const owner = await read(itemId);
                if (!owner.topics.some(topic => topic.id === branch.topicId)) {
                    await writeOwner(itemType, itemId, { ...owner, topics: [...owner.topics,
                        { id: branch.topicId, name, createdAt: Date.now() }] }, true);
                    notifyDirectory?.();
                }
            }
            return { handled: true, topicId: branch.topicId };
        },
        async saveOwnerConfig(request) {
            runtime.assertSharedAccess();
            if (remote && !permissions.has('config')) throw fail('CORE_WORKSPACE_FORBIDDEN');
            if (request.kind !== 'agent') {
                const result = await request.saveLocal?.();
                if (result?.success !== false) {
                    const owner = await readGroup(request.localId);
                    for (const topic of owner?.topics || []) await runtime.define({ itemType: 'group', itemId: request.localId, topicId: topic.id });
                }
                return result;
            }
            const owner = await readAgent(request.localId);
            const result = await runtime.send(workspaceRoute + '/agents/' + encodeURIComponent(request.localId), {
                method: 'PUT', body: { config: agentConfiguration({ ...owner, ...request.config }), version: ownerVersions.get(request.localId) ?? 0 }
            });
            ownerVersions.set(request.localId, result.version);
            return request.saveLocal?.();
        },
        async removeDefinition({ itemType, itemId, topicId }) {
            runtime.assertSharedAccess();
            if (remote && !permissions.has('config')) throw fail('CORE_WORKSPACE_FORBIDDEN');
            const current = await ownedJson(root, nativeFile(itemType, itemId), { optional: true });
            if (!current) throw fail('CORE_TOPIC_NOT_FOUND');
            const requestId = 'remove_' + createHash('sha256').update(JSON.stringify([itemType,itemId,topicId])).digest('hex');
            if (topicId) await runtime.define({ itemType, itemId, topicId }).catch(error => {
                if (error.status !== 404) throw error;
            });
            const { removed } = await runtime.send(workspaceRoute + '/remove-definition', { body: { kind: itemType, id: itemId, topicId, requestId } });
            directoryEpoch++;
            const observer = runtime.coreSingle.observer;
            if (observer && removed.some(topic => topic.id === observer.key)) await runtime.coreSingle.close();
            const remaining = topicId ? current.topics.filter(topic => topic.id !== topicId) : [];
            await writeOwner(itemType, itemId, { ...current, topics: remaining, ...(!topicId && { _historyDeleting: true }),
                current_topic_id: remaining.find(topic => topic.id === current.current_topic_id)?.id || remaining[0]?.id || null }, true);
            notifyDirectory?.();
            return { success: true, remainingTopics: remaining, newTopicId: remaining[0]?.id || null };
        },
        nativeDeletionContext(scope) { return { success: true, kind: 'shared', core: true, ...(scope?.topicId && { sharedId: mapTopic(scope).sharedId }) }; },
        canExecute: () => !remote || permissions.has('execute'),
        async manageCommitment(descriptor, intent) {
            if (intent?.kind==='activityToggle') {
                if(!remote || !runtime.canExecute() || descriptor?.itemType!=='agent')throw fail('ACTIVITY_UNAVAILABLE');
                runtime.assertCanConfigure();
                const {operationId,enabled,expected}=intent;
                const receipt=await runtime.send(runtime.coreSingle.route(mapTopic(descriptor),'activity'),
                    {body:{operationId,enabled,expected}});
                if(receipt?.operationId!==operationId || receipt.version!==expected+1 ||
                    receipt.state!==(enabled?'enabled':'paused'))throw fail('ACTIVITY_CHANGED');
                return {receipt};
            }
            if (!remote || !reviewCommitment || !runtime.canExecute() || descriptor?.itemType!=='agent')
                throw fail('RESPONSIBILITY_UNAVAILABLE');
            const deviceId=remoteSession?.deviceId;
            const topic=mapTopic(descriptor).sharedId;
            const current=()=>{runtime.assertSharedAccess();return !!deviceId && remoteSession?.deviceId===deviceId && runtime.canExecute();};
            const send=body=>runtime.send(runtime.coreSingle.route(mapTopic(descriptor),'responsibilities'),{body});
            return reviewCommitment({origin:endpoint.origin,workspace,owner:descriptor.itemId,topic,
                storageId,deviceId,current,send},intent);
        },
        async getExecutionStatus(descriptor) {
            if (!descriptor.itemId || !descriptor.topicId) return { enabled: true, core: true };
            await runtime.define(descriptor);
            const status = await runtime.coreSingle.status(descriptor);
            const daily=runtime.dailySigner();
            if (remote && reviewCommitment && (!reviewCommitment.dailyOnly || daily?.ownerId===descriptor.itemId) &&
                runtime.canExecute() && descriptor.itemType === 'agent')
                status.commitmentIdentity = true;
            if ((daily || cloud) && status.commitmentIdentity && status.responsibilities && descriptor.itemId === (daily || cloud).ownerId)
                status.responsibilities = {...status.responsibilities, preciseRenew:true, signingOnly:true};
            return status;
        },
        cancelNativeSession({ descriptor, executionId, operationId }) { return runtime.coreSingle.control(descriptor, executionId, 'cancel', operationId); },
        async submitSharedSteering({ descriptor, message, observedWorkId }) {
            const receipt = await runtime.coreSingle.steer(descriptor, observedWorkId, message.content, message.id);
            return { ...receipt, handled: true, inputAccepted: true, success: true };
        },
        stopNativeTask({ descriptor, workId, nativeTaskId }) { return runtime.coreSingle.stopTask(descriptor, workId, nativeTaskId); },
        getNativeTaskResult(...args) { return runtime.coreSingle.taskResult(...args); },
        abandonSharedSend({ descriptor, requestId, confirmed, evidenceVersion }) {
            if (confirmed !== true) throw fail('WORK_REVIEW_CONFIRMATION_REQUIRED');
            return runtime.coreSingle.control(descriptor, requestId, 'release', undefined, evidenceVersion);
        }
    };
    runtime.coreSingle = new LocalCoreClient(runtime);
    if (remote) {
        onStartupStage('desktop-directory');
        await loadRemoteDirectory(onStartupStage);
    }
    onStartupStage('core-runtime');
    assertActive();
    const previousPolicy = queue.syncPolicy;
    const reject = () => { throw fail('CORE_ROUTE_REQUIRED'); };
    const beforeHistoryWrite = async d => {
        if (d.itemType === 'group' || !d.topicId) return reject();
        const { local } = mapTopic(d);
        const owner = await readAgent(local.itemId);
        if (owner?.topics?.some(topic => topic.id === local.topicId)) return reject();
        const file = path.join(path.dirname(queue.getHistoryPath(local.itemId, local.topicId)), 'sidechat-child.json');
        const side = await ownedJson(root, file, { optional: true });
        if (!/^sidechat_\d+_[0-9a-f]+$/.test(local.topicId) || side?.ephemeral !== true || side?.schemaVersion !== 1 ||
            side?.agentId !== local.itemId || side?.topicId !== local.topicId || side?.historyDeleting) return reject();
    };
    queue.coreClient = runtime.coreSingle;
    queue.configureSync({
        isEnabled: () => false,
        beforeMutation: beforeHistoryWrite,
        beforeWrite: beforeHistoryWrite,
        beforeInitialize: (_descriptor, { history }) => { if (history.length) reject(); },
        diagnostics: () => ({ enabled: true, core: true })
    });
    let queries, unregisterRuleProvider;
    try {
        queries = ipcMain && registerNativeSyncQueries({ ipcMain, getRuntime: () => runtime, getMainWindow });
        unregisterRuleProvider = await registerRuleProvider?.(runtime);
        onStartupStage('core-runtime');
        if (remote) await persistConnection(pendingDevice);
        assertActive();
        status?.activate(permissions);
    } catch (error) {
        unregisterRuleProvider?.();
        await queries?.close();
        await runtime.coreSingle.close();
        delete queue.coreClient;
        queue.configureSync(previousPolicy);
        throw error;
    }
    renewal?.arm();
    watchDirectory();
    runtime.beginShutdown = () => {
        runtime.closed = true;
        renewal?.stop();
        clearTimeout(directoryTimer);
        stopDirectory.abort();
        status?.close();
    };
    runtime.close = async () => {
        unregisterRuleProvider?.();
        runtime.beginShutdown();
        await renewal?.stop()?.catch(() => {});
        await directoryTask?.catch(() => {});
        await rulePublication?.catch(() => {});
        await runtime.coreSingle.close();
        await queries?.close();
    };
    return runtime;
}

function validateRuleAuthoringSnapshot(snapshot) {
    const invalid = () => { throw fail('CORE_RULE_AUTHORING_RECEIPT_INVALID'); };
    if (!snapshot || typeof snapshot.initialized !== 'boolean' || typeof snapshot.canConfigure !== 'boolean') invalid();
    if (!snapshot.canConfigure) {
        if (Object.hasOwn(snapshot,'store') || Object.hasOwn(snapshot,'overrides') || Object.hasOwn(snapshot,'base')) invalid();
        return snapshot;
    }
    const base = snapshot.base;
    if (!base || !Number.isSafeInteger(base.revision) || base.revision < 0 ||
        snapshot.initialized !== (base.revision > 0) || Object.keys(base).some(key => key !== 'revision')) invalid();
    if (snapshot.initialized && (snapshot.store?.version !== 3 || !Array.isArray(snapshot.store.rules) ||
        !Array.isArray(snapshot.overrides))) invalid();
    return snapshot;
}

module.exports = { openLocalCore, mapTopic };
