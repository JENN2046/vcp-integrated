'use strict';
const { encodeNativeWebSocketKey } = require('./nativeWebSocketKey.cjs');
const { paused, normalizeError } = require('./coreWsClient.cjs');

function connectionConfig(settings = {}, core = null) {
    // Remote profiles default to the Core transport, but only an explicit
    // saved opt-in enables either channel. Old default toggles are not consent.
    if (settings.nativeWsAuthMode === 'core' || (core?.origin && settings.nativeWsAuthMode !== 'legacy')) {
        const selected = settings.nativeWsAuthMode === 'core';
        const origin = core?.origin ? 'wss://' + new URL(core.origin).host : '';
        return { mode: 'core', origin, url: origin, key: '', invalid: false, core,
            legacyKeyConfigured: typeof settings.vcpLogKey === 'string' && Boolean(settings.vcpLogKey),
            configured: core?.version === 1 && typeof core.openSocket === 'function',
            notification: selected && settings.enableVcpNotifications === true,
            notificationRequested: selected && settings.enableVcpNotifications === true,
            distributed: selected && settings.enableDistributedServer === true };
    }
    const raw = String(settings.vcpLogUrl || '').trim();
    let url = '', origin = '', invalid = false;
    if (raw) {
        try {
            const parsed = new URL(raw);
            if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)
                || parsed.username || parsed.password || parsed.search || parsed.hash
                || /VCP_Key=/i.test(parsed.pathname)) throw new Error('invalid');
            parsed.protocol = parsed.protocol === 'http:' ? 'ws:'
                : parsed.protocol === 'https:' ? 'wss:' : parsed.protocol;
            origin = parsed.origin;
            url = parsed.href.replace(/\/+$/, '');
        } catch { invalid = true; }
    }
    const key = typeof settings.vcpLogKey === 'string' ? settings.vcpLogKey : '';
    return {
        mode: 'legacy', url, origin, key, invalid, core,
        configured: !!url && !!key && !invalid,
        notification: settings.enableVcpNotifications !== false,
        notificationRequested: settings.enableVcpNotifications === true
            || (!!key && settings.enableVcpNotifications !== false),
        distributed: settings.enableDistributedServer === true
    };
}

function channelBlock(config, kind) {
    if (config.mode !== 'core' || !config[kind]) return null;
    if (['PAIR_REQUIRED', 'CORE_REMOTE_PAIR_REQUIRED', 'CORE_DATABASE_IDENTITY_MISMATCH'].includes(config.core?.error)) return config.core.error;
    if (!config.core?.openSocket) return config.core?.error || 'CORE_REMOTE_PAIR_REQUIRED';
    if (config.core.version !== 1) return 'WS_TICKET_UNSUPPORTED';
    if (!config.core[kind === 'notification' ? 'notifications' : 'distributed']) return 'CORE_WS_FORBIDDEN';
    return null;
}

function canRun(config, kind) {
    return config[kind] && config.configured && !channelBlock(config, kind);
}

function sameConnection(a, b, kind, includeGrant = true) {
    return !!a && a[kind] === b[kind] && a.url === b.url && a.key === b.key
        && a.mode === b.mode && (b.mode !== 'core' || a.core?.deviceId === b.core?.deviceId)
        && (!includeGrant || channelBlock(a, kind) === channelBlock(b, kind));
}

function waitForOpen(socket, timeoutMs) {
    if (socket?.readyState === 1) return Promise.resolve(null);
    if (!socket || socket.readyState > 1) return Promise.resolve(socket?.coreWsError || 'NATIVE_CONNECTION_CLOSED');
    return new Promise(resolve => {
        const finish = code => {
            clearTimeout(timer);
            socket.off('open', opened);
            socket.off('error', failed);
            socket.off('close', closed);
            resolve(code);
        };
        const opened = () => finish(null);
        const failed = () => finish(socket.coreWsError || 'NATIVE_CONNECTION_FAILED');
        const closed = () => finish(socket.coreWsError || 'NATIVE_CONNECTION_CLOSED');
        const timer = setTimeout(() => finish('NATIVE_CONNECTION_TIMEOUT'), timeoutMs);
        socket.once('open', opened);
        socket.once('error', failed);
        socket.once('close', closed);
    });
}

// Owns the existing notification socket and calls the native distributed
// server's initialize()/stop(). It does not store settings or run tools.
function createNativeConnections({
    readSettings, WebSocket, createDistributedServer, getCoreAccess = async () => null,
    onDistributedServer = () => {}, onNotificationSocket = () => {},
    onNotificationStatus = () => {}, onNotificationMessage = () => {},
    onStatusChanged = () => {},
    isStopping = () => false, handshakeTimeoutMs = 8000, reconnectDelayMs = 5000
}) {
    let notificationSocket = null, notificationTimer = null, notificationConfig = null;
    let notificationGeneration = 0, notificationError = null, notificationConnecting = false;
    let distributedServer = null, distributedConfig = null, distributedError = null;
    let restartRequired = false, tail = Promise.resolve();
    let savedConfig = null, settingsError = false, readSequence = 0, acceptedRead = 0;
    let statusRevision = 0, statusSignature = '', lastStatus = null;

    function publishStatus(value = settingsError
        ? { success: false, code: 'NATIVE_SETTINGS_READ_FAILED', restartRequired, needsApply: true }
        : savedConfig && snapshot(savedConfig)) {
        if (!value) return null;
        const signature = JSON.stringify(value);
        if (signature !== statusSignature) {
            statusSignature = signature;
            lastStatus = { ...value, revision: ++statusRevision };
            // A read-only UI projection cannot interrupt native lifecycle work.
            try { onStatusChanged(structuredClone(lastStatus)); } catch {}
        }
        return structuredClone(lastStatus);
    }

    function acceptConfig(settings, sequence, core) {
        const config = connectionConfig(settings, core);
        if (sequence >= acceptedRead) {
            acceptedRead = sequence;
            savedConfig = config;
            settingsError = false;
        }
        return config;
    }

    function notificationStatus(state) {
        onNotificationStatus({ state, connected: state === 'open', error: notificationError });
        publishStatus();
    }

    function disconnectNotifications() {
        notificationGeneration++;
        notificationConnecting = false;
        if (notificationTimer) clearTimeout(notificationTimer);
        notificationTimer = null;
        const oldSocket = notificationSocket;
        notificationSocket = null;
        onNotificationSocket(null);
        // Old listeners retain an error handler but cannot reconnect or publish.
        if (oldSocket && oldSocket.readyState < 2) oldSocket.close();
        notificationStatus('stopped');
    }

    function retryNotification(generation, code) {
        if (generation !== notificationGeneration || isStopping() || !notificationConfig?.notification) return;
        notificationError = code;
        if (paused(code)) { notificationStatus('error'); return; }
        if (notificationTimer) clearTimeout(notificationTimer);
        notificationTimer = setTimeout(() => {
            notificationTimer = null;
            if (generation === notificationGeneration && !isStopping()) void connectNotifications();
        }, reconnectDelayMs);
        notificationTimer.unref?.();
        notificationStatus('reconnecting');
    }

    async function connectNotifications() {
        if (isStopping() || !notificationConfig || !canRun(notificationConfig, 'notification') || notificationConnecting) return;
        const generation = notificationGeneration;
        const config = notificationConfig;
        let boundSocket = null;
        const alive = () => generation === notificationGeneration && !isStopping()
            && (!boundSocket || boundSocket === notificationSocket);
        notificationConnecting = true;
        notificationError = null;
        notificationStatus('connecting');
        let socket;
        try {
            socket = config.mode === 'core'
                ? await config.core.openSocket('vcplog', { isCurrent: alive })
                : new WebSocket(config.url + '/VCPlog/VCP_Key='
                    + encodeNativeWebSocketKey(config.key) + '?deviceName=VCPChat-Desktop');
        } catch (error) {
            if (alive()) {
                notificationConnecting = false;
                retryNotification(generation, normalizeError(error));
            }
            return;
        }
        if (!alive()) {
            socket.on('error', () => {});
            socket.close();
            return;
        }
        notificationConnecting = false;
        notificationSocket = socket;
        boundSocket = socket;
        onNotificationSocket(socket);
        notificationStatus('connecting');
        const current = () => alive() && socket === notificationSocket;
        socket.on('open', () => {
            if (!current()) return;
            notificationError = null;
            notificationStatus('open');
            onNotificationMessage({ type: 'connection_ack', message: 'VCPLog 连接成功！' });
        });
        socket.on('message', message => {
            if (!current()) return;
            try {
                const data = JSON.parse(message.toString());
                if (socket.coreWs && data.type === 'tool_approval_response_result') return;
                if (socket.coreWs && data.type === 'tool_approval_request') {
                    data.data = { ...data.data, coreDeviceApproval: true,
                        coreApprovalAllowed: savedConfig?.core?.approveTools === true && !data.data?.requiresTrustedHumanAuthorization };
                }
                onNotificationMessage(data);
            } catch { onNotificationMessage({ type: 'error', data: '收到无法解析的 VCPLog 消息。' }); }
        });
        socket.on('error', () => {
            if (!current()) return;
            notificationError = socket.coreWsError || 'NATIVE_CONNECTION_FAILED';
            notificationStatus('error');
        });
        socket.on('close', () => {
            if (!current()) return;
            notificationSocket = null;
            onNotificationSocket(null);
            if (isStopping() || !notificationConfig.notification) {
                notificationStatus('stopped');
                return;
            }
            retryNotification(generation, socket.coreWsError || 'NATIVE_CONNECTION_CLOSED');
        });
    }

    function snapshot(config) {
        function channel(kind, activeConfig, socket, resource, error) {
            const enabled = config[kind];
            const blocked = channelBlock(config, kind);
            const shouldRun = canRun(config, kind);
            const matches = sameConnection(activeConfig, config, kind, false)
                || (!shouldRun && !resource);
            const activeConnected = socket?.readyState === 1;
            const invalid = config.invalid && (config.notification || config.distributed);
            const needsApply = !matches || invalid || Boolean(blocked && activeConnected);
            let state = 'stopped';
            if (needsApply) state = invalid ? 'error' : 'pending_apply';
            else if (!enabled) state = 'disabled';
            else if (blocked || paused(error)) state = 'error';
            else if (!config.configured) state = 'unconfigured';
            else if (activeConnected) state = 'open';
            else if (error) state = 'error';
            else if (socket?.readyState === 0 || (kind === 'notification' ? notificationConnecting : distributedServer?.coreConnectPending)) state = 'connecting';
            else if (kind === 'notification' ? notificationTimer : distributedServer?.reconnectTimeoutId) state = 'reconnecting';
            return {
                enabled, requested: kind === 'notification' ? config.notificationRequested : enabled,
                configured: config.configured,
                connected: !!(matches && shouldRun && activeConnected),
                state, needsApply, activeConnected,
                activeWsOrigin: activeConfig?.origin || '',
                error: invalid ? 'NATIVE_WS_URL_INVALID' : (blocked || (activeConnected ? null : error))
            };
        }
        const notification = channel('notification', notificationConfig, notificationSocket,
            notificationSocket || notificationTimer || notificationConnecting, notificationError);
        const distributed = channel('distributed', distributedConfig, distributedServer?.ws,
            distributedServer && (!distributedServer.stopped || distributedServer.ws?.readyState < 2), distributedError);
        return {
            success: !config.invalid || (!config.notification && !config.distributed), restartRequired,
            needsApply: notification.needsApply || distributed.needsApply,
            wsOrigin: config.origin, keyConfigured: !!config.key || !!config.legacyKeyConfigured, authMode: config.mode,
            ...((config.mode === 'core' || config.core?.origin) && { coreTicketSupported: config.core?.version === 1,
                coreAuthenticated: config.core?.authenticated === true,
                permissions: { notifications: config.core?.notifications === true,
                    distributed: config.core?.distributed === true, approveTools: config.core?.approveTools === true } }),
            notification, distributed
        };
    }

    async function getStatus() {
        const sequence = ++readSequence;
        try {
            acceptConfig(await readSettings(), sequence, await getCoreAccess());
            return publishStatus();
        } catch {
            if (sequence < acceptedRead) return publishStatus();
            acceptedRead = sequence;
            settingsError = true;
            return publishStatus();
        }
    }

    async function applySaved() {
        if (isStopping()) return { ...(await getStatus()), success: false, applied: false, code: 'APPLICATION_SHUTTING_DOWN' };
        let settings;
        const sequence = ++readSequence;
        let core;
        try {
            settings = await readSettings();
            core = await getCoreAccess();
            if (settings.nativeWsAuthMode !== 'legacy' && core?.refresh) {
                try { await core.refresh(); } catch {}
                core = await getCoreAccess();
            }
        }
        catch {
            if (sequence >= acceptedRead) { acceptedRead = sequence; settingsError = true; }
            return { ...publishStatus(), success: false, applied: false, code: 'NATIVE_SETTINGS_READ_FAILED' };
        }
        const config = acceptConfig(settings, sequence, core);
        publishStatus();
        if (config.invalid && (config.notification || config.distributed)) return { ...publishStatus(), success: false, applied: false, code: 'NATIVE_WS_URL_INVALID' };
        const replaceDistributed = !sameConnection(distributedConfig, config, 'distributed')
            || distributedServer?.stopped;
        // Native stop refuses busy tools before teardown. Do it before touching
        // notifications so a refused apply leaves both existing connections intact.
        if (distributedServer && replaceDistributed) {
            try { await distributedServer.stop(); }
            catch (error) {
                restartRequired = !error.shutdownUnchanged;
                return {
                    ...publishStatus(), success: false, applied: false,
                    code: error.shutdownUnchanged ? 'NATIVE_CONNECTIONS_BUSY' : 'NATIVE_CONNECTION_STOP_FAILED'
                };
            }
            distributedServer = null;
            onDistributedServer(null);
        }
        if (isStopping()) return { ...publishStatus(), success: false, applied: false, code: 'APPLICATION_SHUTTING_DOWN' };

        if (!sameConnection(notificationConfig, config, 'notification')
            || (!notificationSocket && !notificationTimer && !notificationConnecting)) {
            disconnectNotifications();
            notificationConfig = config;
            notificationError = null;
            notificationError = channelBlock(config, 'notification');
            if (canRun(config, 'notification')) await connectNotifications();
        }

        distributedConfig = config;
        distributedError = channelBlock(config, 'distributed');
        restartRequired = false;
        if (config.distributed && !distributedServer && (config.mode === 'legacy' || canRun(config, 'distributed'))) {
            // Keep native local services available when enabled, even before
            // the remote WS address/key is configured.
            try {
                // Explicit saved values replace constructor inputs only. Native
                // plugin manifests, permissions and lifecycle remain unchanged.
                const server = createDistributedServer({
                    ...settings, vcpLogUrl: config.url, vcpLogKey: config.key
                }, status => {
                    if (distributedServer !== server || isStopping()) return;
                    if (status.error || status.state === 'error') distributedError = status.error || 'NATIVE_CONNECTION_FAILED';
                    else if (['open', 'connecting', 'stopped'].includes(status.state)) distributedError = null;
                    publishStatus();
                }, config.mode === 'core' ? config.core : null);
                distributedServer = server;
                onDistributedServer(server);
                await distributedServer.initialize();
            } catch {
                distributedError = 'NATIVE_DISTRIBUTED_START_FAILED';
                if (distributedServer) {
                    try {
                        await distributedServer.stop();
                        distributedServer = null;
                        onDistributedServer(null);
                    } catch { restartRequired = true; }
                }
            }
        }

        if (config.mode === 'core' && distributedServer && canRun(config, 'distributed') &&
            !distributedServer.coreConnectPending && !distributedServer.reconnectTimeoutId &&
            (!distributedServer.ws || distributedServer.ws.readyState > 1) && !distributedError) {
            await distributedServer.connect();
        }
        const results = await Promise.all([
            canRun(config, 'notification') && notificationSocket
                ? waitForOpen(notificationSocket, handshakeTimeoutMs) : null,
            canRun(config, 'distributed') && !distributedError && distributedServer?.ws
                ? waitForOpen(distributedServer.ws, handshakeTimeoutMs) : null
        ]);
        if (results[0]) notificationError ||= results[0];
        if (results[1]) distributedError ||= results[1];
        const status = await getStatus();
        if (!status?.notification || !status?.distributed) return { ...status, success: false, applied: false, code: 'NATIVE_SETTINGS_READ_FAILED' };
        const missing = !config.configured && (config.notification || config.distributed);
        const success = !missing && !notificationError && !distributedError && !restartRequired
            && (!config.notification || status.notification.connected) && (!config.distributed || status.distributed.connected)
            && !status.needsApply && !isStopping();
        return {
            ...status, success, applied: !status.needsApply,
            ...(!success ? { code: notificationError || distributedError || (missing ? 'NATIVE_CONNECTION_NOT_CONFIGURED' : 'NATIVE_CONNECTION_NOT_APPLIED') } : {})
        };
    }

    return {
        getStatus,
        refreshStatus: getStatus,
        apply() {
            const operation = tail.catch(() => {}).then(async () => {
                try { return await applySaved(); }
                finally { await getStatus(); }
            });
            tail = operation;
            return operation;
        },
        // Serialize pairing with apply; retire old sockets before a new device
        // identity is accepted. Native stop preserves the busy refusal contract.
        withCorePairing(configure) {
            const operation = tail.catch(() => {}).then(async () => {
                if (distributedServer) {
                    try { await distributedServer.stop(); }
                    catch (error) {
                        restartRequired = !error.shutdownUnchanged;
                        throw Object.assign(Error('NATIVE_CONNECTIONS_BUSY'), {
                            code: error.shutdownUnchanged ? 'NATIVE_CONNECTIONS_BUSY' : 'NATIVE_CONNECTION_STOP_FAILED'
                        });
                    }
                    distributedServer = null;
                    onDistributedServer(null);
                }
                disconnectNotifications();
                notificationConfig = distributedConfig = null;
                // Pairing is not authorization to enable or reapply either channel.
                return configure();
            }).finally(() => getStatus());
            tail = operation;
            return operation;
        },
        disconnectNotifications
    };
}

module.exports = { connectionConfig, createNativeConnections };
