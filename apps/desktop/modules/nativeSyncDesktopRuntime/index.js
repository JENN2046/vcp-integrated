'use strict';

const { createDesktopRuntimeLifecycle } = require('./lifecycle');
const { createCoreConnectionStatus } = require('./coreConnectionStatus');
const { ownedJson } = require('../services/nativeSync/sharedLocal');
const { fail } = require('../services/nativeSync/protocol');
const path = require('node:path');

async function readCoreBinding(appDataRoot) {
    return ownedJson(appDataRoot, path.join(appDataRoot, '.vcp-core/profile.json'), { optional: true });
}
async function readConnectionMetadata(appDataRoot) {
    const marker = await readCoreBinding(appDataRoot);
    if (marker && !marker.remote) return undefined; // Preserve the local Core status contract.
    const origin = (marker?.remote && marker.origin) || process.env.VCPCHAT_CORE_REMOTE_ORIGIN || null;
    if (!origin && process.env.VCPCHAT_LOCAL_CORE_WORKSPACE) return undefined;
    if (origin) {
        let url;
        try { url = new URL(origin); } catch { throw fail('CORE_REMOTE_HTTPS_ORIGIN_REQUIRED'); }
        if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw fail('CORE_REMOTE_HTTPS_ORIGIN_REQUIRED');
    }
    return {
        configured: Boolean(marker?.remote && marker.storageId), origin,
        workspace: marker?.workspace || (origin && (process.env.VCPCHAT_LOCAL_CORE_WORKSPACE || 'personal')) || null,
        authenticated: false, read: false, config: false, error: null
    };
}

function registerIntegrated({ historyQueue, appDataRoot, readSettings, mainWindow }, dependencies) {
    const {
        ipcMain, getMainWindow = () => mainWindow, BrowserWindow, agentConfigManager,
        groupChat, fileManager, waitForHistory, tavernHandlers,
        isolated, invalidateAgentCaches, connectionStatus, notifyTrustedApproval, reviewCommitment, recordStartupFailure,
    } = dependencies;
    function broadcast(channel, change) {
        let sent = false;
        for (const window of BrowserWindow.getAllWindows()) {
            if (window.isDestroyed()) continue;
            window.webContents.send(channel, change);
            sent = true;
        }
        return sent;
    }
    let stage = 'profile-binding';
    return createDesktopRuntimeLifecycle({
        waitForHistory,
        onShutdown: () => connectionStatus?.close(),
        onStartupError: error => {
            const code = typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code) ? error.code : 'SYNC_STARTUP_FAILED';
            connectionStatus?.startupFailed({ code, status: error.status });
            recordStartupFailure?.({ stage, code });
            if (['CORE_DATABASE_IDENTITY_REQUIRED','CORE_DATABASE_IDENTITY_MISMATCH'].includes(error.code)) {
                historyQueue().coreIdentityError = error.code;
            }
            console.error('[NativeSync] Desktop runtime startup failed:', code);
        },
        onRuntimeRecovered: () => {
            delete historyQueue().coreIdentityError;
            broadcast('native-sync:executions-changed', { sharedRuntimeRecovered: true });
        },
        start: async startup => {
            stage = 'profile-binding';
            const marker = await readCoreBinding(appDataRoot);
            const remoteOrigin = startup.connection?.origin || process.env.VCPCHAT_CORE_REMOTE_ORIGIN || (marker?.remote && marker.origin) || undefined;
            const localWorkspace = process.env.VCPCHAT_LOCAL_CORE_WORKSPACE || marker?.workspace || (remoteOrigin && 'personal');
            if (localWorkspace) {
                if (!isolated) throw Object.assign(new Error('CORE_LOCAL_REQUIRES_SEPARATE_PROFILE'), { code: 'CORE_LOCAL_REQUIRES_SEPARATE_PROFILE' });
                // Remote directory projection writes through native History authority.
                stage = 'history-authority';
                await startup.waitForHistoryAuthority();
                stage = 'core-binding';
                return require('../services/localCoreRuntime').openLocalCore({
                    queue: historyQueue(), appDataRoot, workspace: localWorkspace, readSettings, ipcMain, getMainWindow,
                    remoteOrigin, pairedAdminEnabled: process.env.VCPCHAT_R3_ISOLATED === "1" || Boolean(require("../bootstrap/mac-cloud.cjs").active),
                    remoteToken: startup.connection ? undefined : process.env.VCPCHAT_CORE_DEVICE_TOKEN,
                    remotePairCode: startup.connection ? startup.connection.pairCode : process.env.VCPCHAT_CORE_PAIR_CODE,
                    assertActive: startup.assertActive, connectionStatus, onStartupStage: value => { stage = value; },
                    writeOwner: (kind, id, value, exists) => kind === 'agent'
                        ? exists ? agentConfigManager.updateAgentConfig(id, () => value) : agentConfigManager.writeAgentConfig(id, value)
                        : exists ? groupChat.mutateGroupConfig(id, () => value) : groupChat.initializeAgentGroupConfig(id, value),
                    updateOwnerTopics: (kind, id, merge) => kind === 'agent'
                        ? agentConfigManager.updateAgentConfig(id, merge) : groupChat.mutateGroupConfig(id, merge),
                    notifyDirectory: change => {
                        invalidateAgentCaches();
                        broadcast('native-sync:directory-changed', { core: true, ...change });
                    },
                    readAgent: id => agentConfigManager.readAgentConfig(id),
                    readGroup: id => groupChat.getAgentGroupConfig(id),
                    storeAttachment: (...args) => fileManager.storeFile(...args),
                    notify: change => broadcast('history-file-updated', change),
                    notifyExecutionStatus: change => broadcast('native-sync:executions-changed', change),
                    notifyTrustedApproval, reviewCommitment,
                    notifyGroupEvent: event => broadcast('vcp-stream-event', event),
                    registerRuleProvider: tavernHandlers && (async instance => {
                        stage = 'tavern-rule-provider';
                        const provider = require('../services/nativeSync/coreRuleAuthoringProvider')
                            .createCoreRuleAuthoringProvider(instance, require('../services/conversationContext'));
                        startup.assertActive();
                        const sourceProfile = process.env.VCPCHAT_IMPORT_NATIVE_TAVERN_ROOT;
                        if (sourceProfile) {
                            try {
                                const mode = process.env.VCPCHAT_IMPORT_NATIVE_TAVERN_SCOPE;
                                if (mode && mode !== 'global' && mode !== 'all') throw Error('NATIVE_RULE_IMPORT_SCOPE_INVALID');
                                const { snapshot, retainedLocally } = await provider.initializeFromNativeProfile(sourceProfile, {
                                    globalOnly: mode === 'global',
                                    importAgentIds: process.env.VCPCHAT_IMPORT_NATIVE_TAVERN_AGENTS?.split(',').filter(Boolean) || [],
                                    agentAliases: JSON.parse(process.env.VCPCHAT_IMPORT_NATIVE_TAVERN_AGENT_ALIASES || '{}'),
                                });
                                console.info('[NativeSync] Native rule profile imported', {
                                    revision: snapshot.base.revision, rules: snapshot.store.rules.length,
                                    overrideOwners: snapshot.overrides.length, retainedLocally
                                });
                            } catch (error) {
                                const code = error.code || error.message;
                                console.warn('[NativeSync] Native rule import', /^[A-Z0-9_]+$/.test(code) ? code : 'NATIVE_RULE_IMPORT_UNCONFIRMED');
                            }
                        }
                        startup.assertActive();
                        tavernHandlers.setRuleProvider(appDataRoot, provider);
                        return () => tavernHandlers.clearRuleProvider(appDataRoot, provider);
                    })
                });
            }
            return null;
        },
    });
}
function register(host, dependencies) {
    const ipc = dependencies?.ipcMain || require('electron').ipcMain;
    let lifecycle;
    const connectionStatus = dependencies && createCoreConnectionStatus({ notify: connection => {
        const window = dependencies.getMainWindow?.() || host.mainWindow;
        if (!window || window.isDestroyed() || window.webContents?.isDestroyed()) return;
        window.webContents.send?.('native-sync:core-connection-status', connection);
    } });
    const removeStatus = require('./profileStatus').registerDesktopStatus(host, ipc, {
        integrated: Boolean(dependencies), getWindow: dependencies?.getMainWindow,
        getSessionStatus: async () => {
            await lifecycle?.ready;
            return lifecycle?.getRuntime()?.getSessionStatus?.();
        },
        getConnectionMetadata: dependencies ? () => readConnectionMetadata(host.appDataRoot) : undefined,
        getConnectionSnapshot: connectionStatus ? () => connectionStatus.snapshot() : undefined,
        configureCoreConnection: dependencies ? async connection => {
            const marker = await readCoreBinding(host.appDataRoot);
            const configuredOrigin = process.env.VCPCHAT_CORE_REMOTE_ORIGIN;
            if (marker && (!marker.remote || marker.origin !== connection.origin) ||
                configuredOrigin && configuredOrigin !== connection.origin) {
                throw fail('CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED');
            }
            if (!dependencies.isolated) throw fail('CORE_LOCAL_REQUIRES_SEPARATE_PROFILE');
            if (connection.pairCode && dependencies.withCorePairing) {
                return dependencies.withCorePairing(() => lifecycle.configureConnection(connection));
            }
            return lifecycle.configureConnection(connection);
        } : undefined,
    });
    if (!dependencies) {
        try {
            const unregister = host.agentSettingsSaveOwner?.register(
                require('./agentNameOwner.cjs').createAgentNameOwner(host));
            return { dispose() { unregister?.(); removeStatus(); } };
        } catch (error) {
            removeStatus();
            throw error;
        }
    }
    try {
        lifecycle = registerIntegrated(host, { ...dependencies, connectionStatus });
        let closed;
        return { ...lifecycle, get ready() { return lifecycle.ready; },
            async getNativeWsAccess() {
                await lifecycle.ready.catch(() => {});
                const instance = lifecycle.getRuntime();
                const access = instance?.getNativeWsAccess?.();
                if (access) return access;
                const metadata = await readConnectionMetadata(host.appDataRoot);
                if (!metadata?.origin) return null;
                return { origin: metadata.origin, version: 0, authenticated: false,
                    error: connectionStatus.snapshot().error || 'CORE_REMOTE_PAIR_REQUIRED' };
            },
            close() {
            if (!closed) {
                removeStatus();
                closed = lifecycle.close();
            }
            return closed;
        } };
    } catch (error) {
        removeStatus();
        throw error;
    }
}
module.exports = { register, readConnectionMetadata };
