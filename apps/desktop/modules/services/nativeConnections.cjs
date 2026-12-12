'use strict';
const { randomBytes } = require('node:crypto');
const { encodeNativeWebSocketKey } = require('./nativeWebSocketKey.cjs');
const { paused, normalizeError, hasPendingApproval } = require('./coreWsClient.cjs');
const CHANNELS = ['notification', 'distributed'];
const SUPERSEDED = 'NATIVE_CONNECTION_APPLY_SUPERSEDED';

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

// A TCP socket can still report OPEN after losing the interface. A matching
// pong proves this particular socket is alive, unlike an unrelated HTTP GET.
function probeSocket(socket, signal, timeoutMs) {
    return new Promise(resolve => {
        const challenge = randomBytes(8);
        const finish = alive => {
            clearTimeout(timer);
            socket.off('pong', pong);
            socket.off('close', retired);
            signal.removeEventListener('abort', retired);
            resolve(alive);
        };
        const pong = data => { if (challenge.equals(data)) finish(true); };
        const retired = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        timer.unref?.();
        signal.addEventListener('abort', retired, { once: true });
        socket.on('pong', pong);
        socket.once('close', retired);
        try { socket.ping(challenge, error => { if (error) finish(false); }); }
        catch { finish(false); }
    });
}

// Owns the existing notification socket and calls the native distributed
// server's initialize()/stop(). It does not store settings or run tools.
function createNativeConnections({
    readSettings, WebSocket, createDistributedServer, getCoreAccess = async () => null,
    onDistributedServer = () => {}, onNotificationSocket = () => {},
    onNotificationStatus = () => {}, onNotificationMessage = () => {},
    onStatusChanged = () => {},
    isStopping = () => false, handshakeTimeoutMs = 8000, reconnectDelayMs = 5000,
    notificationHeartbeatMs = 20000, powerMonitor = null, wakeProbeMs = 2000
}) {
    let notificationSocket = null, notificationTimer = null, notificationConfig = null;
    let stopNotificationHeartbeat = null;
    let notificationGeneration = 0, notificationError = null, notificationConnecting = false;
    let distributedServer = null, distributedConfig = null, distributedError = null;
    let restartRequired = false, drainRetry = null, pairing = Promise.resolve();
    const channelTails = new Map();
    let lastDistributedOff = 0, pendingDistributedCore = null;
    let savedConfig = null, settingsError = false, readSequence = 0, acceptedRead = 0;
    let statusRevision = 0, statusSignature = '', lastStatus = null;

    // Resume/unlock/online usually arrive as a burst. Only refresh a bound
    // Core session and probe transports already applied by the native owner.
    // Do not take the apply path: it can activate pending edits or stop tools.
    let recovery = null;
    function cancelRecovery() {
        recovery?.abort();
        recovery = null;
    }
    async function recoverChannel(kind, config, current, signal) {
        const notification = kind === 'notification';
        const server = distributedServer;
        const socket = notification ? notificationSocket : server?.ws;
        const valid = () => current() && sameConnection(savedConfig, config, kind) &&
            sameConnection(notification ? notificationConfig : distributedConfig, config, kind) &&
            canRun(config, kind) && !paused(notification ? notificationError : distributedError) &&
            (notification ? notificationSocket === socket :
                server && server === distributedServer && server.ws === socket && !restartRequired);
        if (!valid()) return;
        if (socket?.readyState === 1) {
            if (await probeSocket(socket, signal, wakeProbeMs) || !valid()) return;
            if (notification) {
                if (!hasPendingApproval(socket)) socket.terminate();
            } else server.recoverTransport(socket);
        } else if (notification && notificationTimer) {
            clearTimeout(notificationTimer);
            notificationTimer = null;
            await connectNotifications();
        } else if (!notification && server.reconnectTimeoutId) {
            await server.recoverTransport(socket);
        }
    }

    function recover() {
        if (!powerMonitor || isStopping() || !savedConfig || settingsError) return;
        if (recovery) return;
        const controller = new AbortController();
        recovery = controller;
        const { signal } = controller;
        const current = () => !signal.aborted && !isStopping();
        const { setTimeout: delay } = require('node:timers/promises');
        async function run() {
            await Promise.allSettled([pairing, ...channelTails.values()]);
            // An interface may still be obtaining an address at wake time.
            for (const ms of [250, 1500, 4000]) {
                await delay(ms, null, { signal, ref: false });
                if (!current()) return;
                const core = await getCoreAccess();
                if (!current() || !core?.refresh || !core.deviceId || paused(core.error)) return;
                try { await core.refresh(); }
                catch (error) {
                    if (error?.code === 'NETWORK_UNAVAILABLE') continue;
                    return;
                }
                if (!current()) return;
                const verified = await getCoreAccess();
                if (!current() || !verified?.authenticated || verified.deviceId !== core.deviceId ||
                    verified.origin !== core.origin || paused(verified.error)) return;
                verified.resumeObservation?.();
                const sequence = ++readSequence;
                const settings = await readSettings();
                if (!current() || sequence < acceptedRead) return;
                const config = acceptConfig(settings, sequence, verified);
                publishStatus();
                if (config.mode !== 'core') return;
                await Promise.all(CHANNELS.map(kind => recoverChannel(kind, config, current, signal)));
                return;
            }
        }
        run().catch(() => {}).finally(() => { if (recovery === controller) recovery = null; });
    }
    powerMonitor?.on('resume', recover);
    powerMonitor?.on('unlock-screen', recover);
    powerMonitor?.on('suspend', cancelRecovery);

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
        cancelRecovery();
        notificationGeneration++;
        notificationConnecting = false;
        if (notificationTimer) clearTimeout(notificationTimer);
        notificationTimer = null;
        stopNotificationHeartbeat?.();
        stopNotificationHeartbeat = null;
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
        let heartbeatExpired = false;
        socket.on('open', () => {
            if (!current()) return;
            if (config.mode === 'core') {
                // readyState can stay OPEN after the Core process has lost its
                // registration. Probe this transport before trusting it again.
                let pending;
                const pong = data => { if (pending?.equals(data)) pending = null; };
                socket.on('pong', pong);
                const timer = setInterval(() => {
                    if (!current() || socket.readyState !== 1) return;
                    if (pending) {
                        heartbeatExpired = true;
                        socket.terminate();
                        return;
                    }
                    pending = randomBytes(8);
                    socket.ping(pending, error => {
                        if (error && current()) socket.terminate();
                    });
                }, notificationHeartbeatMs);
                timer.unref?.();
                stopNotificationHeartbeat = () => {
                    clearInterval(timer);
                    socket.off('pong', pong);
                };
            }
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
            stopNotificationHeartbeat?.();
            stopNotificationHeartbeat = null;
            notificationSocket = null;
            onNotificationSocket(null);
            if (isStopping() || !notificationConfig.notification) {
                notificationStatus('stopped');
                return;
            }
            retryNotification(generation, socket.coreWsError ||
                (heartbeatExpired ? 'NATIVE_CONNECTION_TIMEOUT' : 'NATIVE_CONNECTION_CLOSED'));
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
            const invalid = config.invalid && (kind === 'notification' ? config.notificationRequested : enabled);
            const draining = kind === 'distributed' && distributedServer?.draining && !restartRequired;
            const needsApply = draining || !matches || invalid || Boolean(blocked && activeConnected);
            let state = 'stopped';
            if (draining) state = 'draining';
            else if (needsApply) state = invalid ? 'error' : 'pending_apply';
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
                connected: !!(!draining && matches && shouldRun && activeConnected),
                ...(kind === 'distributed' && { running: distributedServer?.server?.listening === true }),
                state, needsApply, activeConnected,
                activeWsOrigin: activeConfig?.origin || '',
                error: invalid ? 'NATIVE_WS_URL_INVALID' : (blocked || (activeConnected && (kind !== 'distributed' || !restartRequired) ? null : error))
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

    async function applyNotification(config) {
        if (config.invalid && config.notificationRequested) return 'NATIVE_WS_URL_INVALID';
        if (!sameConnection(notificationConfig, config, 'notification')
            || (!notificationSocket && !notificationTimer && !notificationConnecting)) {
            disconnectNotifications();
            notificationConfig = config;
            notificationError = channelBlock(config, 'notification');
            if (canRun(config, 'notification')) await connectNotifications();
        }
        const socket = notificationSocket;
        if (canRun(config, 'notification') && socket) {
            const error = await waitForOpen(socket, handshakeTimeoutMs);
            if (socket === notificationSocket) notificationError ||= error;
        }
        return notificationError;
    }

    async function applyDistributed(config, settings, superseded) {
        if (distributedServer && !config.distributed) {
            distributedServer.beginDrain();
            publishStatus();
        }
        if (config.invalid && config.distributed && !distributedServer?.draining) return 'NATIVE_WS_URL_INVALID';
        const replace = !sameConnection(distributedConfig, config, 'distributed')
            || distributedServer?.stopped || distributedServer?.draining;
        if (distributedServer && replace) {
            try { await distributedServer.stop(); }
            catch (error) {
                restartRequired = !error.shutdownUnchanged;
                if (error.shutdownUnchanged && distributedServer.draining && !drainRetry) {
                    const server = distributedServer;
                    const retry = () => {
                        drainRetry = null;
                        if (distributedServer === server && !isStopping()) void apply(['distributed']);
                    };
                    if (error.code === 'APPLICATION_BUSY') {
                        drainRetry = server.whenIdle();
                        drainRetry.then(retry);
                    } else {
                        // A plugin may refuse independently of the host admission count.
                        drainRetry = setTimeout(retry, 1000);
                        drainRetry.unref?.();
                    }
                }
                distributedError = error.shutdownUnchanged ? 'NATIVE_CONNECTIONS_BUSY' : 'NATIVE_CONNECTION_STOP_FAILED';
                return distributedError;
            }
            distributedServer = null;
            onDistributedServer(null);
            publishStatus();
        }
        if (isStopping()) return 'APPLICATION_SHUTTING_DOWN';
        if (config.distributed && superseded()) return SUPERSEDED;
        if (config.invalid && config.distributed) return 'NATIVE_WS_URL_INVALID';
        distributedConfig = config;
        distributedError = channelBlock(config, 'distributed');
        restartRequired = false;
        if (config.distributed && !distributedServer && (config.mode === 'legacy' || canRun(config, 'distributed'))) {
            try {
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
                await server.initialize();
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

        if (config.distributed && superseded()) return SUPERSEDED;
        if (config.mode === 'core' && distributedServer && canRun(config, 'distributed') &&
            !distributedServer.coreConnectPending && !distributedServer.reconnectTimeoutId &&
            (!distributedServer.ws || distributedServer.ws.readyState > 1) && !distributedError) {
            await distributedServer.connect();
        }
        if (config.distributed && superseded()) return SUPERSEDED;
        if (canRun(config, 'distributed') && !distributedError && distributedServer?.ws) {
            const error = await waitForOpen(distributedServer.ws, handshakeTimeoutMs);
            if (superseded()) return SUPERSEDED;
            distributedError ||= error;
        }
        return distributedError;
    }

    function fenceDistributedOff(settings, sequence) {
        if (sequence <= lastDistributedOff) return;
        lastDistributedOff = sequence;
        acceptConfig(settings, sequence, savedConfig?.core);
        // Release only the old Core lookup; native startup and cleanup still own their lane.
        if (pendingDistributedCore?.sequence < sequence) pendingDistributedCore.cancel();
        distributedServer?.beginDrain();
        publishStatus();
    }

    async function readCoreForApply(settings, local, channels) {
        if (settings.nativeWsAuthMode === 'legacy') return local.core;
        let core;
        try { core = await getCoreAccess(); }
        catch (error) {
            // A discovery failure must never select legacy credentials.
            if (local.mode !== 'core') throw error;
            return { ...local.core, openSocket: undefined, error: 'NETWORK_UNAVAILABLE' };
        }
        const config = connectionConfig(settings, core);
        if (config.mode === 'core' && core?.refresh && channels.some(kind => config[kind])) {
            try {
                await core.refresh();
                core = await getCoreAccess();
            } catch {}
        }
        return core;
    }

    async function applySaved(kind, sequence, settingsRead, readCore) {
        const failed = code => ({ success: false, applied: false, code });
        if (isStopping()) return failed('APPLICATION_SHUTTING_DOWN');
        const settings = await settingsRead;
        if (!settings) return failed('NATIVE_SETTINGS_READ_FAILED');
        if (isStopping()) return failed('APPLICATION_SHUTTING_DOWN');

        const distributed = kind === 'distributed';
        const superseded = () => distributed && sequence < lastDistributedOff;

        const disabled = settings[distributed ? 'enableDistributedServer' : 'enableVcpNotifications'] === false;
        if (!disabled && superseded()) return failed(SUPERSEDED);
        let config = acceptConfig(settings, sequence, savedConfig?.core);
        if (!disabled) {
            let core;
            try {
                if (distributed) {
                    const cancelled = Promise.withResolvers();
                    pendingDistributedCore = { sequence, cancel: cancelled.resolve };
                    try { core = await Promise.race([readCore(settings, config), cancelled.promise]); }
                    finally { pendingDistributedCore = null; }
                    if (superseded()) return failed(SUPERSEDED);
                } else {
                    core = await readCore(settings, config);
                }
            } catch {
                return failed(superseded() ? SUPERSEDED : 'NETWORK_UNAVAILABLE');
            }
            if (isStopping()) return failed('APPLICATION_SHUTTING_DOWN');
            config = acceptConfig(settings, sequence, core);
        }
        publishStatus();
        const code = distributed
            ? await applyDistributed(config, settings, superseded)
            : await applyNotification(config);
        if (code === SUPERSEDED) return failed(code);
        const current = snapshot(config)[kind];
        const applied = !current.needsApply;
        const failure = code || (!current.configured && current.requested ? 'NATIVE_CONNECTION_NOT_CONFIGURED'
            : !applied || (current.requested && !current.connected) ? 'NATIVE_CONNECTION_NOT_APPLIED' : null);
        publishStatus();
        return { success: !failure, applied, ...(failure && { code: failure }) };
    }

    async function apply(channels = CHANNELS) {
        cancelRecovery();
        const sequence = ++readSequence;
        const settingsRead = (async () => {
            try {
                const settings = await readSettings();
                if (channels.includes('distributed') && settings.enableDistributedServer === false && !isStopping()) {
                    fenceDistributedOff(settings, sequence);
                }
                return settings;
            } catch {
                if (sequence >= acceptedRead) {
                    acceptedRead = sequence;
                    settingsError = true;
                }
                return null;
            }
        })();
        let coreRead;
        const readCore = (settings, local) => coreRead ||= readCoreForApply(settings, local, channels);
        const operations = channels.map(kind => {
            const prior = [pairing, channelTails.get(kind)];
            const operation = Promise.allSettled(prior).then(() => applySaved(kind, sequence, settingsRead, readCore));
            // Pairing waits for both tails; each channel only waits for its own work.
            channelTails.set(kind, operation);
            return operation.then(result => [kind, result]);
        });
        const results = Object.fromEntries(await Promise.all(operations));
        const code = channels.map(kind => results[kind].code).find(Boolean);
        return { ...publishStatus(), success: !code, applied: channels.every(kind => results[kind].applied),
            results, ...(code && { code }) };
    }

    return {
        getStatus,
        refreshStatus: getStatus,
        recover,
        disposeRecovery() {
            cancelRecovery();
            powerMonitor?.off('resume', recover);
            powerMonitor?.off('unlock-screen', recover);
            powerMonitor?.off('suspend', cancelRecovery);
            powerMonitor = null;
        },
        noteSettingsSaved(settings) {
            cancelRecovery();
            if (settings?.enableDistributedServer === false && !isStopping()) fenceDistributedOff(settings, ++readSequence);
        },
        apply,
        // Serialize pairing with apply; retire old sockets before a new device
        // identity is accepted. Native stop preserves the busy refusal contract.
        withCorePairing(configure) {
            cancelRecovery();
            const operation = Promise.allSettled([pairing, ...channelTails.values()]).then(async () => {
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
            pairing = operation;
            return operation;
        },
        disconnectNotifications
    };
}

module.exports = { connectionConfig, createNativeConnections };
