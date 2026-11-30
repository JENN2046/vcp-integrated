'use strict';
const { encodeNativeWebSocketKey } = require('./nativeWebSocketKey.cjs');

function connectionConfig(settings = {}) {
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
        url, origin, key, invalid,
        configured: !!url && !!key && !invalid,
        notification: settings.enableVcpNotifications !== false,
        notificationRequested: settings.enableVcpNotifications === true
            || (!!key && settings.enableVcpNotifications !== false),
        distributed: settings.enableDistributedServer === true
    };
}

function sameConnection(a, b, kind) {
    return !!a && a[kind] === b[kind] && a.url === b.url && a.key === b.key;
}

function waitForOpen(socket, timeoutMs) {
    if (socket?.readyState === 1) return Promise.resolve(null);
    if (!socket || socket.readyState > 1) return Promise.resolve('NATIVE_CONNECTION_CLOSED');
    return new Promise(resolve => {
        const finish = code => {
            clearTimeout(timer);
            socket.off('open', opened);
            socket.off('error', failed);
            socket.off('close', closed);
            resolve(code);
        };
        const opened = () => finish(null);
        const failed = () => finish('NATIVE_CONNECTION_FAILED');
        const closed = () => finish('NATIVE_CONNECTION_CLOSED');
        const timer = setTimeout(() => finish('NATIVE_CONNECTION_TIMEOUT'), timeoutMs);
        socket.once('open', opened);
        socket.once('error', failed);
        socket.once('close', closed);
    });
}

// Owns the existing notification socket and calls the native distributed
// server's initialize()/stop(). It does not store settings or run tools.
function createNativeConnections({
    readSettings, WebSocket, createDistributedServer,
    onDistributedServer = () => {}, onNotificationSocket = () => {},
    onNotificationStatus = () => {}, onNotificationMessage = () => {},
    onStatusChanged = () => {},
    isStopping = () => false, handshakeTimeoutMs = 8000, reconnectDelayMs = 5000
}) {
    let notificationSocket = null, notificationTimer = null, notificationConfig = null;
    let notificationGeneration = 0, notificationError = null;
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

    function acceptConfig(settings, sequence) {
        const config = connectionConfig(settings);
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
        if (notificationTimer) clearTimeout(notificationTimer);
        notificationTimer = null;
        const oldSocket = notificationSocket;
        notificationSocket = null;
        onNotificationSocket(null);
        // Old listeners retain an error handler but cannot reconnect or publish.
        if (oldSocket && oldSocket.readyState < 2) oldSocket.close();
        notificationStatus('stopped');
    }

    function connectNotifications() {
        if (isStopping() || !notificationConfig?.notification || !notificationConfig.configured) return;
        const generation = notificationGeneration;
        notificationError = null;
        const socket = new WebSocket(notificationConfig.url + '/VCPlog/VCP_Key='
            + encodeNativeWebSocketKey(notificationConfig.key) + '?deviceName=VCPChat-Desktop');
        notificationSocket = socket;
        onNotificationSocket(socket);
        notificationStatus('connecting');
        const current = () => generation === notificationGeneration && socket === notificationSocket;
        socket.on('open', () => {
            if (!current()) return;
            notificationError = null;
            notificationStatus('open');
            onNotificationMessage({ type: 'connection_ack', message: 'VCPLog 连接成功！' });
        });
        socket.on('message', message => {
            if (!current()) return;
            try { onNotificationMessage(JSON.parse(message.toString())); }
            catch { onNotificationMessage({ type: 'error', data: '收到无法解析的 VCPLog 消息。' }); }
        });
        socket.on('error', () => {
            if (!current()) return;
            notificationError = 'NATIVE_CONNECTION_FAILED';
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
            notificationTimer = setTimeout(() => {
                notificationTimer = null;
                if (generation === notificationGeneration && !isStopping()) connectNotifications();
            }, reconnectDelayMs);
            notificationTimer.unref?.();
            notificationStatus('reconnecting');
        });
    }

    function snapshot(config) {
        function channel(kind, activeConfig, socket, resource, error) {
            const enabled = config[kind];
            const shouldRun = enabled && config.configured;
            const matches = sameConnection(activeConfig, config, kind)
                || (!shouldRun && !resource);
            const activeConnected = socket?.readyState === 1;
            const invalid = config.invalid && (config.notification || config.distributed);
            const needsApply = !matches || invalid;
            let state = 'stopped';
            if (needsApply) state = invalid ? 'error' : 'pending_apply';
            else if (!enabled) state = 'disabled';
            else if (!config.configured) state = 'unconfigured';
            else if (activeConnected) state = 'open';
            else if (error) state = 'error';
            else if (socket?.readyState === 0) state = 'connecting';
            else if (kind === 'notification' ? notificationTimer : distributedServer?.reconnectTimeoutId) state = 'reconnecting';
            return {
                enabled, requested: kind === 'notification' ? config.notificationRequested : enabled,
                configured: config.configured,
                connected: !!(matches && shouldRun && activeConnected),
                state, needsApply, activeConnected,
                activeWsOrigin: activeConfig?.origin || '',
                error: invalid ? 'NATIVE_WS_URL_INVALID' : (activeConnected ? null : error)
            };
        }
        const notification = channel('notification', notificationConfig, notificationSocket,
            notificationSocket || notificationTimer, notificationError);
        const distributed = channel('distributed', distributedConfig, distributedServer?.ws,
            distributedServer && (!distributedServer.stopped || distributedServer.ws?.readyState < 2), distributedError);
        return {
            success: !config.invalid || (!config.notification && !config.distributed), restartRequired,
            needsApply: notification.needsApply || distributed.needsApply,
            wsOrigin: config.origin, keyConfigured: !!config.key,
            notification, distributed
        };
    }

    async function getStatus() {
        const sequence = ++readSequence;
        try {
            acceptConfig(await readSettings(), sequence);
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
        try { settings = await readSettings(); }
        catch {
            if (sequence >= acceptedRead) { acceptedRead = sequence; settingsError = true; }
            return { ...publishStatus(), success: false, applied: false, code: 'NATIVE_SETTINGS_READ_FAILED' };
        }
        const config = acceptConfig(settings, sequence);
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
            || (!notificationSocket && !notificationTimer)) {
            disconnectNotifications();
            notificationConfig = config;
            notificationError = null;
            if (config.notification && config.configured) {
                try { connectNotifications(); }
                catch { notificationError = 'NATIVE_CONNECTION_FAILED'; notificationStatus('error'); }
            }
        }

        distributedConfig = config;
        distributedError = null;
        restartRequired = false;
        if (config.distributed && !distributedServer) {
            // Keep native local services available when enabled, even before
            // the remote WS address/key is configured.
            try {
                // Explicit saved values replace constructor inputs only. Native
                // plugin manifests, permissions and lifecycle remain unchanged.
                const server = createDistributedServer({
                    ...settings, vcpLogUrl: config.url, vcpLogKey: config.key
                }, status => {
                    if (distributedServer !== server || isStopping()) return;
                    if (status.state === 'error') distributedError = 'NATIVE_CONNECTION_FAILED';
                    else if (['open', 'connecting', 'stopped'].includes(status.state)) distributedError = null;
                    publishStatus();
                });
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

        const results = await Promise.all([
            config.notification && config.configured
                ? waitForOpen(notificationSocket, handshakeTimeoutMs) : null,
            config.distributed && config.configured && !distributedError
                ? waitForOpen(distributedServer?.ws, handshakeTimeoutMs) : null
        ]);
        if (results[0]) notificationError = results[0];
        if (results[1]) distributedError = results[1];
        const status = await getStatus();
        const missing = !config.configured && (config.notification || config.distributed);
        const success = !missing && !notificationError && !distributedError && !restartRequired
            && !status.needsApply && !isStopping();
        return {
            ...status, success, applied: !status.needsApply,
            ...(!success ? { code: missing ? 'NATIVE_CONNECTION_NOT_CONFIGURED'
                : notificationError || distributedError || 'NATIVE_CONNECTION_NOT_APPLIED' } : {})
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
        disconnectNotifications
    };
}

module.exports = { connectionConfig, createNativeConnections };
