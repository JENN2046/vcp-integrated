'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { filterChatModels } = require('./nativeSync/contracts.generated.cjs');
const { CoreSingleClient } = require('./nativeSync/coreSingleClient');
const { createCoreConnectionStatus } = require('../nativeSyncDesktopRuntime/coreConnectionStatus');
const { openCoreWs, SCOPES } = require('./coreWsClient.cjs');
const { registerNativeSyncQueries } = require('./nativeSync/queries');
const { durableJson } = require('./nativeSync/durableJson');
const { ownedJson } = require('./nativeSync/sharedLocal');
const { fail } = require('./nativeSync/protocol');
const { DesktopAttachments } = require('./nativeSync/attachments');
const { extractAgentDTO } = require('../../VCPDistributedServer/Plugin/VCPMobileSync/dto/agent.dto');
const { extractGroupDTO } = require('../../VCPDistributedServer/Plugin/VCPMobileSync/dto/group.dto');
const { projectRules } = require('./nativeSync/executionConfigs');
const { resolveRuleOverrides } = require('@vcp/core-rules/tavern');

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

async function openLocalCore({ queue, appDataRoot, workspace, readSettings, readAgent, readGroup, readRules,
    ipcMain, getMainWindow, notify, notifyExecutionStatus, notifyGroupEvent, storeAttachment, writeOwner, notifyDirectory,
    remoteOrigin, remoteToken, remotePairCode, expectedStorageId = process.env.VCPCHAT_CORE_EXPECTED_STORAGE_ID,
    assertActive = () => {}, connectionStatus }) {
    assertActive();
    const settings = await readSettings();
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
    if (previous && (previous.workspace !== workspace || previous.origin !== endpoint.origin || Boolean(previous.remote) !== remote)) {
        throw fail('CORE_LOCAL_PROFILE_CHANGED');
    }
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
    const request = async (route, options = {}) => {
        // Explicit candidate credentials are inspected without changing the active binding's status.
        const ticket = options.connectionTicket || (!Object.hasOwn(options, 'credential') ? status?.startRequest() : null);
        try {
            const requestCredential = Object.hasOwn(options, 'credential') ? options.credential : credential;
            const response = await fetch(endpoint.origin + route, {
                method: options.method || (options.body ? 'POST' : 'GET'),
                headers: { ...(storageId && { 'X-VCP-Core-Storage-Id': storageId }), ...(requestCredential && { Authorization: 'Bearer ' + requestCredential }),
                    ...(options.body && { 'Content-Type': 'application/json' }) },
                ...(options.body && { body: JSON.stringify(options.body) }),
                redirect: 'error', cache: 'no-store', signal: options.signal || AbortSignal.timeout(15000)
            });
            if (!response.ok) {
                const data = await response.json().catch(() => null);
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
        if (session.workspace !== workspace || !Array.isArray(session.permissions) || !session.permissions.includes('read')) {
            throw fail('CORE_REMOTE_DEVICE_INVALID');
        }
        if (session.wsTicketVersion === 1 && !/^[0-9a-f-]{36}$/.test(session.deviceId || '')) throw fail('CORE_REMOTE_DEVICE_INVALID');
        return { permissions: new Set(session.permissions), wsTicketVersion: session.wsTicketVersion === 1 ? 1 : 0,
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
    const inspectCredential = async (candidate, connectionTicket = null) => {
        const current = await readRemotePermissions(candidate, connectionTicket);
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
            if (currentMarker?.storageId !== storageId) {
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
        storage = require('electron').safeStorage;
        stored = await ownedJson(root, secretFile, { optional: true });
        if (!credential && remotePairCode) {
            credential = await enroll(remotePairCode);
            pendingDevice = { encrypted: storage.encryptString(credential).toString('base64') };
        } else if (!credential && stored) {
            // A saved device is not revoked simply because the OS keyring is
            // inaccessible. Preserve its ciphertext and report the keyring fault.
            if (!safeStorageAvailable()) throw fail('CORE_REMOTE_KEYRING_REQUIRED');
            try {
                credential = storage.decryptString(Buffer.from(stored.encrypted, 'base64'));
            } catch {
                throw fail('CORE_REMOTE_KEYRING_REQUIRED');
            }
        }
        if (!/^[A-Za-z0-9_-]{43}$/.test(credential || '')) throw fail('CORE_REMOTE_PAIR_REQUIRED');
        const inspection = await inspectCredential(credential);
        permissions = inspection.permissions;
        remoteSession = inspection;
        storageId = inspection.storageId;
    } else {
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
    const acceptedRules = new Map();
    let rulePublication = null;
    const nativeFile = (kind, id) => path.join(root, kind === 'agent' ? 'Agents' : 'AgentGroups', id, 'config.json');
    const coreProjection = (kind, config) => kind === 'agent'
        ? agentConfiguration(config)
        : { ...extractGroupDTO(config), ...(config.modeSettings && { modeSettings: config.modeSettings }),
            ...(config.sequentialSpeakerOrder && { sequentialSpeakerOrder: config.sequentialSpeakerOrder }) };
    const ownerFingerprint = (kind, owner, topic) => JSON.stringify([coreProjection(kind, owner), topic?.name]);
    const baseline = new Map();
    const remoteProjection = path.join(dir, 'catalog.json');
    async function loadRemoteDirectory() {
        const snapshot = await (await request(workspaceRoute + '/desktop-directory')).json();
        const owners = new Map();
        for (const item of snapshot.agents) {
            owners.set('agent:' + item.id, { kind: 'agent', id: item.id, config: item.config, topics: [] });
            ownerVersions.set(item.id, item.version);
        }
        for (const row of snapshot.topics) {
            const { local, sharedId } = mapTopic({ itemType: row.ownerType, itemId: row.ownerId, topicId: row.topicId });
            if (row.key !== sharedId) throw fail('CORE_DIRECTORY_INVALID');
            const identity = row.ownerType + ':' + row.ownerId;
            let owner = owners.get(identity);
            if (!owner) owners.set(identity, owner = { kind: row.ownerType, id: row.ownerId, topics: [], config: row.config.group || row.config });
            owner.topics.push({ id: row.topicId, name: row.name, createdAt: row.createdAt ?? null });
            versions.set(sharedId, row.version);
            if (Array.isArray(row.config.tavernRules)) acceptedRules.set(sharedId, projectRules(row.config.tavernRules));
            runtime.localTopics.set(sharedId, { local, sharedId });
            if (row.config.group) runtime.groupModes.set(sharedId, row.config.group.mode);
        }
        const last = await ownedJson(root, remoteProjection, { optional: true });
        for (const [identity, owner] of owners) {
            const { kind, id, config, topics } = owner;
            const current = await ownedJson(root, nativeFile(kind, id), { optional: true });
            const managedTopics = new Set(last?.[identity] || []);
            const kept = (current?.topics || []).filter(topic => !managedTopics.has(topic.id) && !topics.some(row => row.id === topic.id));
            const projected = {
                ...current, ...coreProjection(kind, kind === 'agent' && config.promptTemplate ? { ...config, systemPrompt: config.promptTemplate } : config), id, _historyDeleting: false, topics: [...topics, ...kept],
                current_topic_id: topics.some(row => row.id === current?.current_topic_id) ? current.current_topic_id : topics[0]?.id || kept[0]?.id
            };
            await writeOwner(kind, id, projected, Boolean(current));
            for (const topic of topics) baseline.set(mapTopic({ itemType: kind, itemId: id, topicId: topic.id }).sharedId, ownerFingerprint(kind, projected, topic));
        }
        for (const [identity, topics] of Object.entries(last || {})) {
            if (owners.has(identity)) continue;
            const [kind, id] = identity.split(':');
            if (!['agent', 'group'].includes(kind) || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) throw fail('CORE_DIRECTORY_INVALID');
            const current = await ownedJson(root, nativeFile(kind, id), { optional: true });
            if (!current) continue;
            const remaining = current.topics.filter(topic => !topics.includes(topic.id));
            await writeOwner(kind, id, { ...current, topics: remaining, _historyDeleting: !remaining.length }, true);
        }
        await durableJson(remoteProjection, Object.fromEntries([...owners].map(([key, row]) => [key, row.topics.map(topic => topic.id)])));
        notifyDirectory?.();
    }
    const runtime = {
        enabled: true, root, dir, workspace, base, queue, notify, notifyExecutionStatus, notifyGroupEvent, storeAttachment, readOnly: false,
        connectionStatus: status,
        groupModes: new Map(), localTopics: new Map(),
        attachments: { localFile: DesktopAttachments.prototype.localFile.bind({ root }) },
        execution: { async run(key, fn) {
            const op = (commands.get(key) || Promise.resolve()).catch(() => {}).then(fn);
            commands.set(key, op);
            try { return await op; }
            finally { if (commands.get(key) === op) commands.delete(key); }
        } },
        close: null,
        assertSharedAccess() { if (runtime.closed) throw fail('HOST_DRAINING'); assertActive(); },
        async getSessionStatus() {
            if (!remote) return null;
            runtime.assertSharedAccess();
            const ticket = status.startRequest();
            try {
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
        async configureConnection({ origin, pairCode }) {
            runtime.assertSharedAccess();
            if (rulePublication) throw fail('CORE_CONFIGURATION_BUSY');
            if (!remote || origin !== endpoint.origin) throw fail('CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED');
            const candidate = pairCode ? await enroll(pairCode) : credential;
            const ticket = pairCode ? null : status.startRequest();
            let inspection;
            try { inspection = await inspectCredential(candidate, ticket); }
            catch (error) { if (ticket) status.sessionFailed(ticket, error); throw error; }
            runtime.assertSharedAccess();
            const device = pairCode ? { encrypted: storage.encryptString(candidate).toString('base64') } : null;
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
                approveTools: permissions.has('approve-tools'),
                refresh: () => runtime.getSessionStatus(),
                async openSocket(channel, options = {}) {
                    runtime.assertSharedAccess();
                    if (!isCurrent()) throw fail('CORE_WS_CONNECTION_CHANGED');
                    if (remoteSession.wsTicketVersion !== 1) throw fail('WS_TICKET_UNSUPPORTED');
                    if (!Object.hasOwn(SCOPES, channel)) throw fail('WS_TICKET_RESPONSE_INVALID');
                    const ticket = status.startRequest();
                    const current = () => isCurrent() && status.current(ticket) && (options.isCurrent?.() ?? true);
                    return openCoreWs({
                        origin: endpoint.origin, channel, isCurrent: current, WebSocket: require('ws'),
                        maxPayload: options.maxPayload,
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
        async readRuleAuthoring() {
            runtime.assertSharedAccess();
            const snapshot = await runtime.send(workspaceRoute + '/rule-authoring');
            runtime.assertSharedAccess();
            return validateRuleAuthoringSnapshot(snapshot);
        },
        async editRuleAuthoring(body) {
            runtime.assertCanConfigure();
            if (rulePublication || pending.size) throw fail('CORE_CONFIGURATION_BUSY');
            const operation = Promise.resolve().then(async () => {
                runtime.assertCanConfigure();
                const snapshot = validateRuleAuthoringSnapshot(await runtime.send(workspaceRoute + '/rule-authoring', { body }));
                runtime.assertSharedAccess();
                if (!snapshot.initialized || !snapshot.canConfigure ||
                    ![body.base.revision, body.base.revision + 1].includes(snapshot.base.revision) ||
                    snapshot.base.topics.length !== body.base.topics.length ||
                    snapshot.base.topics.some((row,index) => row.key !== body.base.topics[index].key ||
                        ![body.base.topics[index].version, body.base.topics[index].version + 1].includes(row.version))) {
                    throw fail('CORE_RULE_AUTHORING_RECEIPT_INVALID');
                }
                for (const [index,row] of snapshot.base.topics.entries()) {
                    // A rule read must not bless a stale owner/config snapshot.
                    // Advance only a topic whose local version was exactly the
                    // same as the version the operator observed before editing.
                    const mapping = runtime.localTopics.get(row.key);
                    if (!mapping || versions.get(row.key) !== body.base.topics[index].version) continue;
                    const { itemType, itemId } = mapping.local;
                    const overrides = snapshot.overrides.find(value => value.type === itemType && value.id === itemId)?.rules || {};
                    acceptedRules.set(row.key, projectRules(resolveRuleOverrides(snapshot.store.rules, overrides)));
                    versions.set(row.key, row.version);
                    written.delete(row.key);
                }
                return snapshot;
            });
            rulePublication = operation;
            try { return await operation; }
            finally { if (rulePublication === operation) rulePublication = null; }
        },
        // Explicit publisher for the native rule authoring adapter. A
        // normal history read or owner save must never publish local defaults
        // over an accepted Core rules snapshot.
        async publishEffectiveRules(updates) {
            runtime.assertCanConfigure();
            if (!remote) throw fail('CORE_REMOTE_RULE_PUBLICATION_REQUIRED');
            if (rulePublication || pending.size) throw fail('CORE_CONFIGURATION_BUSY');
            if (!Array.isArray(updates) || !updates.length) throw fail('INVALID_CORE_RULE_PROJECTION');
            const seen = new Set();
            const payload = updates.map(update => {
                const { sharedId } = mapTopic(update.descriptor);
                if (seen.has(sharedId) || !versions.has(sharedId) || !runtime.localTopics.has(sharedId) ||
                    !acceptedRules.has(sharedId)) throw fail('CORE_RULE_SNAPSHOT_REQUIRED');
                seen.add(sharedId);
                return { key: sharedId, version: versions.get(sharedId), tavernRules: projectRules(update.tavernRules) };
            });
            const operation = Promise.resolve().then(async () => {
                runtime.assertCanConfigure();
                const receipt = await runtime.send(workspaceRoute + '/execution-rules', { body: { updates: payload } });
                runtime.assertSharedAccess();
                if (!Array.isArray(receipt?.topics) || receipt.topics.length !== payload.length ||
                    receipt.topics.some((row, index) => row.key !== payload[index].key ||
                        ![payload[index].version, payload[index].version + 1].includes(row.version))) {
                    throw fail('CORE_RULE_PUBLICATION_RECEIPT_INVALID');
                }
                for (const [index, row] of receipt.topics.entries()) {
                    versions.set(row.key, row.version);
                    acceptedRules.set(row.key, payload[index].tavernRules);
                    written.delete(row.key);
                }
                return receipt;
            });
            rulePublication = operation;
            try { return await operation; }
            finally { if (rulePublication === operation) rulePublication = null; }
        },
        async define(descriptor) {
            runtime.assertSharedAccess();
            while (rulePublication) {
                await rulePublication;
                runtime.assertSharedAccess();
            }
            const mapping = mapTopic(descriptor);
            const { local: { itemType, itemId, topicId }, sharedId } = mapping;
            const prior = pending.get(sharedId) || Promise.resolve();
            const operation = prior.catch(() => {}).then(async () => {
                const owner = await (itemType === 'group' ? readGroup(itemId) : readAgent(itemId));
                const topic = owner?.topics?.find(value => value.id === topicId);
                if (!topic || owner.error || owner._historyDeleting) throw fail('CORE_TOPIC_NOT_FOUND');
                if (remote && versions.has(sharedId) && (!permissions.has('config') ||
                    baseline.get(sharedId) === ownerFingerprint(itemType, owner, topic))) return;
                if (remote && !permissions.has('config')) throw fail('CORE_WORKSPACE_FORBIDDEN');
                const native = await queue.inspect(mapping.local);
                if (native.history?.length) throw fail('CORE_OFFLINE_HISTORY_IMPORT_REQUIRED');
                let tavernRules;
                if (remote && versions.has(sharedId)) {
                    if (!acceptedRules.has(sharedId)) throw fail('CORE_RULE_SNAPSHOT_REQUIRED');
                    tavernRules = acceptedRules.get(sharedId);
                } else {
                    tavernRules = projectRules(await readRules(mapping.local));
                }
                const s = await readSettings();
                const executionPolicy = {
                    userName: s.userName || '用户', enableThoughtChainInjection: s.enableThoughtChainInjection === true,
                    enableContextSanitizer: s.enableContextSanitizer === true,
                    contextSanitizerDepth: Number(s.contextSanitizerDepth ?? 2), enableVcpToolInjection: s.enableVcpToolInjection === true,
                    enableContextCompaction: s.enableContextCompaction === true,
                    ...(typeof s.contextCompactionModel === 'string' && { contextCompactionModel: s.contextCompactionModel }),
                    ...(typeof s.contextCompactionFallbackModel === 'string' && { contextCompactionFallbackModel: s.contextCompactionFallbackModel })
                };
                let config = { ...agentConfiguration(owner), tavernRules, executionPolicy };
                if (itemType === 'group') {
                    const group = { ...extractGroupDTO(owner), ...(owner.modeSettings && { modeSettings: owner.modeSettings }),
                        ...(owner.sequentialSpeakerOrder && { sequentialSpeakerOrder: owner.sequentialSpeakerOrder }) };
                    const agents = await Promise.all(group.members.map(async id => {
                        const member = await readAgent(id);
                        return member && !member.error && member.model ? { id, ...agentConfiguration(member) } : { id, unavailable: true };
                    }));
                    config = { group, agents, tavernRules, executionPolicy };
                    runtime.groupModes.set(sharedId, group.mode);
                }
                const body = { ownerType: itemType, ownerId: itemId, topicId, name: topic.name || topicId,
                    createdAt: topic.createdAt ?? null, config };
                const signature = JSON.stringify(body);
                if (written.get(sharedId) !== signature) {
                    const result = await runtime.send(runtime.coreSingle.route(mapping, 'definition'), { method: 'PUT',
                        body: { ...body, ...(remote && { version: versions.get(sharedId) ?? 0 }) } });
                    versions.set(sharedId, result.version);
                    if (remote) acceptedRules.set(sharedId, tavernRules);
                    baseline.set(sharedId, ownerFingerprint(itemType, owner, topic));
                    written.set(sharedId, signature);
                    runtime.localTopics.set(sharedId, mapping);
                }
            });
            pending.set(sharedId, operation);
            try { await operation; }
            finally { if (pending.get(sharedId) === operation) pending.delete(sharedId); }
        },
        async prepareSharedSend({ descriptor, message, localOnly }) {
            if (localOnly) return { handled: false };
            return runtime.coreSingle.send(descriptor, message);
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
            await runtime.send(workspaceRoute + '/remove-definition', { body: { kind: itemType, id: itemId, topicId, requestId } });
            const remaining = topicId ? current.topics.filter(topic => topic.id !== topicId) : [];
            await writeOwner(itemType, itemId, { ...current, topics: remaining, ...(!topicId && { _historyDeleting: true }),
                current_topic_id: remaining.find(topic => topic.id === current.current_topic_id)?.id || remaining[0]?.id || null }, true);
            notifyDirectory?.();
            return { success: true, remainingTopics: remaining, newTopicId: remaining[0]?.id || null };
        },
        nativeDeletionContext(scope) { return { success: true, kind: 'shared', core: true, ...(scope?.topicId && { sharedId: mapTopic(scope).sharedId }) }; },
        async getExecutionStatus(descriptor) {
            if (!descriptor.itemId || !descriptor.topicId) return { enabled: true, core: true };
            await runtime.define(descriptor);
            return runtime.coreSingle.status(descriptor);
        },
        cancelNativeSession({ descriptor, executionId, operationId }) { return runtime.coreSingle.control(descriptor, executionId, 'cancel', operationId); },
        async submitSharedSteering({ descriptor, message, observedWorkId }) {
            const receipt = await runtime.coreSingle.steer(descriptor, observedWorkId, message.content, message.id);
            return { ...receipt, handled: true, inputAccepted: true, success: true };
        },
        stopNativeTask({ descriptor, workId, nativeTaskId }) { return runtime.coreSingle.stopTask(descriptor, workId, nativeTaskId); },
        getNativeTaskResult(...args) { return runtime.coreSingle.taskResult(...args); },
        abandonSharedSend({ descriptor, requestId, confirmed }) {
            if (confirmed !== true) throw fail('WORK_REVIEW_CONFIRMATION_REQUIRED');
            return runtime.coreSingle.control(descriptor, requestId, 'release');
        }
    };
    runtime.coreSingle = new LocalCoreClient(runtime);
    if (remote) await loadRemoteDirectory();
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
    let queries;
    try {
        queries = ipcMain && registerNativeSyncQueries({ ipcMain, getRuntime: () => runtime, getMainWindow });
        if (remote) await persistConnection(pendingDevice);
        assertActive();
        status?.activate(permissions);
    } catch (error) {
        await queries?.close();
        await runtime.coreSingle.close();
        delete queue.coreClient;
        queue.configureSync(previousPolicy);
        throw error;
    }
    runtime.beginShutdown = () => { runtime.closed = true; status?.close(); };
    runtime.close = async () => {
        runtime.beginShutdown();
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
        snapshot.initialized !== (base.revision > 0) || !Array.isArray(base.topics) ||
        base.topics.some((row,index) => !row || typeof row.key !== 'string' ||
            !/^local_[a-f0-9]{64}$/.test(row.key) || !Number.isSafeInteger(row.version) || row.version < 1 ||
            index > 0 && base.topics[index-1].key >= row.key)) invalid();
    if (snapshot.initialized && (snapshot.store?.version !== 3 || !Array.isArray(snapshot.store.rules) ||
        !Array.isArray(snapshot.overrides))) invalid();
    return snapshot;
}

module.exports = { openLocalCore, mapTopic };
