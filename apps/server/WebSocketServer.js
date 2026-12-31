const { BROWSER_NOTIFICATION_PATH, verifyBrowserNotificationTicket } = require('./modules/browserNotificationTicket');
﻿// WebSocketServer.js
const WebSocket = require('ws');
const url = require('url');
const path = require('path');
const { asyncResultsRoot, resultPath, writeJson } = require('./modules/asyncResultStore');
const { syncDistributedMusicDiary } = require('./modules/distributedMusicDiarySync');
const vcpLogReplayManager = require('./modules/vcpLogReplayManager');
const { createHash } = require('node:crypto');

let wssInstance;
let pluginManager = null; // 为 PluginManager 实例占位
let attachedHttpServer = null;
let upgradeHandler = null;
let heartbeatInterval = null;
let ordinaryHeartbeatInterval = null;
let coreAuthorityInterval = null;
let isDraining = false;
let shutdownPromise = null;

// Presence is process-local. A pairing is never itself evidence of a live socket.
const lastDesktopClose = new Map();
let desktopHeartbeatMs = null;
const WEBSOCKET_HEARTBEAT_INTERVAL_MS = 20 * 1000;
const NATIVE_WEBSOCKET_HEARTBEAT_INTERVAL_MS = 60 * 1000;
const CORE_AUTHORITY_INTERVAL_MS = 10 * 1000;
const cleanedClients = new WeakSet();

let serverConfig = {
    debugMode: false,
    vcpKey: null,
    distributedMusicPlaylistSyncEnabled: false,
    heartbeatEnabled: false
};

// 用于存储不同类型的客户端
const clients = new Map(); // VCPLog 等普通客户端
const distributedServers = new Map(); // 分布式服务器客户端
const chromeControlClients = new Map(); // ChromeControl 客户端
const chromeObserverClients = new Map(); // 新增：ChromeObserver 客户端
const adminPanelClients = new Map(); // 新增：管理面板客户端
const pendingToolRequests = new Map(); // 跨服务器工具调用的待处理请求
const distributedServerIPs = new Map(); // 新增：存储分布式服务器的IP信息
const waitingControlClients = new Map(); // 新增：存储等待页面更新的ChromeControl客户端 (clientId -> requestId)
const VCP_ASYNC_RESULTS_DIR = asyncResultsRoot(__dirname);
const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Asia/Shanghai';
const MANIFEST_RESPONSE_LOG_SUMMARY = 'Sent vcp_manifest_response; payload logging suppressed.';
const UNCLASSIFIED_FRAME_LOG_SUMMARY = 'Sent outbound frame; payload logging suppressed because classification was unavailable.';

function serializeOutboundFrame(data) {
    const frame = JSON.stringify(data);
    try {
        const serializedMessage = JSON.parse(frame);
        return {
            frame,
            serializedMessageType:
                serializedMessage !== null && typeof serializedMessage === 'object'
                    ? serializedMessage.type
                    : null,
            classificationAvailable: true
        };
    } catch (error) {
        return {
            frame,
            serializedMessageType: null,
            classificationAvailable: false
        };
    }
}

function writeSerializedFrameLog(serializedFrame, formatNonManifestLog) {
    if (serializedFrame.serializedMessageType === 'vcp_manifest_response') {
        writeLog(MANIFEST_RESPONSE_LOG_SUMMARY);
    } else if (!serializedFrame.classificationAvailable) {
        writeLog(UNCLASSIFIED_FRAME_LOG_SUMMARY);
    } else {
        writeLog(formatNonManifestLog(serializedFrame.frame));
    }
}

function formatDateTimeForConfiguredTimezone(date = new Date()) {
    try {
        const parts = new Intl.DateTimeFormat('zh-CN', {
            timeZone: DEFAULT_TIMEZONE,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hour12: false,
            timeZoneName: 'longOffset'
        }).formatToParts(date);

        const getPart = (type) => parts.find(part => part.type === type)?.value;
        const offset = (getPart('timeZoneName') || '').replace('GMT', '') || DEFAULT_TIMEZONE;
        return `${getPart('year')}-${getPart('month')}-${getPart('day')}T${getPart('hour')}:${getPart('minute')}:${getPart('second')}${offset}`;
    } catch (error) {
        console.error(`[WebSocketServer] Failed to format date with timezone ${DEFAULT_TIMEZONE}:`, error.message);
        return date.toISOString();
    }
}

function generateClientId() {
    // 用于生成客户端ID和请求ID
    return `${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 9)}`;
}

function normalizeDeviceName(value) {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;

    // deviceName 会进入 VCPLog 离线补发 deviceKey,限制字符集避免日志污染和异常 key。
    const normalized = trimmed
        .replace(/[^\w.\-:@()[\]\u4e00-\u9fa5]/g, '_')
        .substring(0, 80);

    return normalized || null;
}

// Log sensitivity is broader than the exact native execution type.
function isSensitiveNativeMessage(message) {
    return message !== null && typeof message === 'object' && (
        Object.prototype.hasOwnProperty.call(message, 'authorization') ||
        message.type === 'bridgeReceipt' || message.type === 'bridgeReadResult' ||
        message.type === 'tool_approval_response' ||
        (message.type === 'tool_result' && pendingToolRequests.get(message.data?.requestId)?.privateResult === true) ||
        (message.type === 'register_tools' && (Object.hasOwn(message.data || {}, 'toolRouteId') || Object.hasOwn(message.data || {}, 'nativeSyncRouteId'))) ||
        (typeof message.type === 'string' && /^native/i.test(message.type))
    );
}

async function writeLog(message) {
    // 实际项目中，这里可以对接更完善的日志系统
    // 为了简化，暂时只在 debugMode 开启时打印到控制台
    if (serverConfig.debugMode) {
        console.log(`[WebSocketServer] ${new Date().toISOString()} - ${message}`);
    }
}

async function handleDistributedPluginCallback(serverId, message) {
    const callbackData = message?.data?.callbackData;
    if (!callbackData || typeof callbackData !== 'object' || Array.isArray(callbackData)) return;
    const pluginName = callbackData.pluginName || callbackData.PLUGIN_NAME_FOR_CALLBACK;
    const taskId = callbackData.taskId || callbackData.task_id || callbackData.TaskId;
    const sender = distributedServers.get(serverId);
    if (!sender || !checkCoreSocket(sender.ws)) return;
    try {
        const destination = resultPath(VCP_ASYNC_RESULTS_DIR, pluginName, taskId);
        const manifest = pluginManager.getPlugin(pluginName);
        if (!manifest || (sender.ws.coreWsBinding &&
            (manifest.isDistributed !== true || manifest.serverId !== serverId))) {
            writeLog('WS_CALLBACK_OWNER_REJECTED');
            return;
        }
        // Atomic publication is shared with the HTTP callback path. Do not
        // broadcast a failed write or a result from a subsequently retired node.
        const outcome = await writeJson(VCP_ASYNC_RESULTS_DIR, destination, callbackData, { publishOnce: true });
        if (outcome !== 'published') return;
        if (distributedServers.get(serverId) !== sender || !checkCoreSocket(sender.ws) ||
            (sender.ws.coreWsBinding && pluginManager.getPlugin(pluginName) !== manifest)) return;
        if (manifest.webSocketPush?.enabled) {
            broadcast({ type: manifest.webSocketPush.messageType || 'plugin_callback_notification',
                data: callbackData }, manifest.webSocketPush.targetClientType || null, null,
                isSensitiveNativeMessage(message));
        }
    } catch {
        writeLog('WS_CALLBACK_REJECTED');
    }
}

function cleanupClient(ws) {
    if (cleanedClients.has(ws)) return;
    cleanedClients.add(ws);
    if (ws.clientType === 'DistributedServer') {
        if (ws.coreWsBinding?.channel === 'distributed' && ws.desktopSeen) {
            const key = coreBindingKey(ws.coreWsBinding);
            lastDesktopClose.delete(key);
            lastDesktopClose.set(key, ws.desktopSeen);
            if (lastDesktopClose.size > 1024) lastDesktopClose.delete(lastDesktopClose.keys().next().value);
        }
        distributedServers.delete(ws.serverId);
        distributedServerIPs.delete(ws.serverId);
        try {
            pluginManager?.unregisterAllDistributedTools(ws.serverId);
        } catch (error) {
            if (ws.coreWsBinding) console.error('[WebSocketServer]', { code: 'CORE_WS_UNREGISTER_FAILED' });
            else console.error(`[WebSocketServer] Failed to unregister distributed tools for ${ws.serverId}:`, error);
        }
        rejectPendingToolRequestsForServer(ws.serverId);
        writeLog(`Distributed Server ${ws.serverId} disconnected. Its tools and IP info have been unregistered.`);
    } else if (ws.clientType === 'ChromeObserver') {
      chromeObserverClients.delete(ws.clientId);
      writeLog(`ChromeObserver client ${ws.clientId} disconnected and removed.`);
   } else if (ws.clientType === 'ChromeControl') {
      chromeControlClients.delete(ws.clientId);
      waitingControlClients.delete(ws.clientId); // 新增：确保客户端断开连接时被清理
      writeLog(`ChromeControl client ${ws.clientId} disconnected and removed.`);
   } else if (ws.clientType === 'AdminPanel') {
      adminPanelClients.delete(ws.clientId);
      writeLog(`Admin Panel client ${ws.clientId} disconnected and removed.`);
   } else {
       clients.delete(ws.clientId);
       // VCPLog 设备离线通知给 replay 管理器
       if (ws.clientType === 'VCPLog' && ws.vcpLogDeviceKey) {
           try {
               vcpLogReplayManager.handleOffline({
                   deviceKey: ws.vcpLogDeviceKey,
                   clientId: ws.clientId
               });
           } catch (e) {
               console.error(`[WebSocketServer] VcpLogReplayManager.handleOffline failed for ${ws.clientId}:`, e.message);
           }
       }
   }
    if (serverConfig.debugMode) {
        console.log(`[WebSocketServer] Client ${ws.clientId} (${ws.clientType}) disconnected.`);
    }
}

function coreWsError(error) {
    const known = {
        PAIR_REQUIRED: 401, CORE_WORKSPACE_FORBIDDEN: 403,
        CORE_DATABASE_IDENTITY_MISMATCH: 409, WS_ORIGIN_REJECTED: 403,
        WS_PATH_INVALID: 404, WS_TICKET_UNSUPPORTED: 404,
        WS_TICKET_INVALID: 410, WS_TICKET_EXPIRED: 410, HOST_DRAINING: 503
    };
    return Object.hasOwn(known, error?.code)
        ? { code: error.code, status: known[error.code] }
        : { code: 'CORE_WS_UNAVAILABLE', status: 503 };
}

function rejectCoreUpgrade(socket, error) {
    const { code, status } = coreWsError(error);
    const body = JSON.stringify({ error: { code } });
    const response = 'HTTP/1.1 ' + status + ' ' + require('node:http').STATUS_CODES[status] +
        '\r\nConnection: close\r\nCache-Control: no-store\r\nContent-Type: application/json\r\nContent-Length: ' +
        Buffer.byteLength(body) + '\r\n\r\n' + body;
    try { socket.end(response); } catch { socket.destroy(); }
}

function coreBindingKey(binding) {
    return JSON.stringify([binding.storageId, binding.workspace, binding.deviceId, binding.channel]);
}

function retireCoreSocket(ws, code, reason) {
    if (ws.coreWsRetired) return;
    ws.coreWsRetired = true;
    // Remove dispatch and replay eligibility before asking the peer to close.
    cleanupClient(ws);
    const timer = setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    }, 1000);
    timer.unref();
    ws.once('close', () => clearTimeout(timer));
    try { ws.close(code, reason); } catch { ws.terminate(); }
}

function retireCoreAuthorityFailure(ws, error) {
    const { code, status } = coreWsError(error);
    retireCoreSocket(ws, status === 401 ? 4401 : status === 403 ? 4403 : status === 409 ? 4409 : 1013, code);
}

function checkCoreSocket(ws) {
    if (ws.panelAuthority) {
        if (ws.coreWsRetired) return false;
        try { ws.panelAuthority(); return true; }
        catch { retireCoreSocket(ws, 4403, 'ADMIN_SESSION_ENDED'); return false; }
    }
    if (!ws.coreWsBinding) return true;
    if (ws.coreWsRetired) return false;
    try {
        if (!serverConfig.coreWsAccess) throw Error('CORE_WS_UNAVAILABLE');
        serverConfig.coreWsAccess.nativeWsAuthority(ws.coreWsBinding);
        return true;
    } catch (error) {
        retireCoreAuthorityFailure(ws, error);
        return false;
    }
}

function approvalVisible(ws, payload) {
    if (ws.panelAuthority && !checkCoreSocket(ws)) return false;
    if (ws.browserNotifications && payload?.type === 'tool_approval_request' &&
        (payload.data?.requiresTrustedHumanAuthorization || payload.data?.workId)) return false;
    return !ws.coreWsBinding || payload?.type !== 'tool_approval_request' ||
        (ws.coreWsBinding.channel === 'vcplog' && payload.data?.workspace === ws.coreWsBinding.workspace);
}

function initialize(httpServer, config) {
    if (!httpServer) {
        console.error('[WebSocketServer] Cannot initialize without an HTTP server instance.');
        return;
    }

    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
    if (ordinaryHeartbeatInterval) {
        clearInterval(ordinaryHeartbeatInterval);
        ordinaryHeartbeatInterval = null;
    }

    if (coreAuthorityInterval) {
        clearInterval(coreAuthorityInterval);
        coreAuthorityInterval = null;
    }
    desktopHeartbeatMs = null;
    lastDesktopClose.clear();
    serverConfig = { ...serverConfig, ...config, coreWsAccess: config?.coreWsAccess || null };
    attachedHttpServer = httpServer;
    isDraining = false;
    shutdownPromise = null;

    if (!serverConfig.vcpKey && serverConfig.debugMode) {
        console.warn('[WebSocketServer] VCP_Key not set. WebSocket connections will not be authenticated if default path is used.');
    }

    const configuredMaxPayloadMB = Number(process.env.WEBSOCKET_MAX_PAYLOAD_MB);
    const maxPayloadBytes = (Number.isFinite(configuredMaxPayloadMB) && configuredMaxPayloadMB > 0
        ? configuredMaxPayloadMB
        : 256) * 1024 * 1024;
    wssInstance = new WebSocket.Server({ noServer: true, maxPayload: maxPayloadBytes });

    upgradeHandler = (request, socket, head) => {
        if (isDraining) {
            if (request.url?.startsWith('/core/ws/')) {
                rejectCoreUpgrade(socket, { code: 'HOST_DRAINING' });
                return;
            }
            writeLog('WS_UPGRADE_DRAINING');
            try {
                socket.destroy();
            } catch (e) {
                // ignore
            }
            return;
        }

        if (serverConfig.handleMobileVoiceUpgrade?.(request, socket, head)) return;

        const parsedUrl = url.parse(request.url, true);
        const pathname = parsedUrl.pathname;
        const browserNotifications = pathname === BROWSER_NOTIFICATION_PATH;

        const vcpLogPathRegex = /^\/VCPlog\/VCP_Key=(.+)$/;
        const vcpInfoPathRegex = /^\/vcpinfo\/VCP_Key=(.+)$/; // 新增：VCPInfo 通道
        const distServerPathRegex = /^\/vcp-distributed-server\/VCP_Key=(.+)$/;
        const chromeControlPathRegex = /^\/vcp-chrome-control\/VCP_Key=(.+)$/;
        const chromeObserverPathRegex = /^\/vcp-chrome-observer\/VCP_Key=(.+)$/;
        const adminPanelPathRegex = /^\/vcp-admin-panel\/VCP_Key=(.+)$/; // 新增

        const vcpMatch = pathname.match(vcpLogPathRegex);
        const vcpInfoMatch = pathname.match(vcpInfoPathRegex); // 新增匹配
        const distMatch = pathname.match(distServerPathRegex);
        const chromeControlMatch = pathname.match(chromeControlPathRegex);
        const chromeObserverMatch = pathname.match(chromeObserverPathRegex);
        const adminPanelMatch = pathname.match(adminPanelPathRegex); // 新增

        let isAuthenticated = false;
        let clientType = null;
        let connectionKey = null;
        let coreBinding = null, panelAuthority = null;

        if (pathname === '/core/ws/vcplog' || pathname === '/core/ws/distributed' || pathname === '/core/ws/browser') {
            const channel = pathname.slice('/core/ws/'.length);
            try {
                if (!serverConfig.coreWsAccess) throw Object.assign(Error('WS_TICKET_UNSUPPORTED'), { code: 'WS_TICKET_UNSUPPORTED' });
                coreBinding = serverConfig.coreWsAccess.consumeNativeWsTicket(request, channel);
            } catch (error) {
                rejectCoreUpgrade(socket, error);
                return;
            }
            clientType = channel === 'browser' ? 'DesktopBrowserRead' : channel === 'vcplog' ? 'VCPLog' : 'DistributedServer';
            isAuthenticated = true;
        } else if (pathname?.startsWith('/core/ws/')) {
            rejectCoreUpgrade(socket, { code: 'WS_PATH_INVALID' });
            return;
        } else if (browserNotifications) {
            // Keep the native browser ticket. A paired panel additionally
            // needs its original live Owner session for this socket's life.
            const ingress = require('./modules/modelConnections/adminIngress.cjs');
            if (request.headers[ingress.HEADER] || ingress.hasOwnerCookie(request.headers)) {
                try {
                    panelAuthority = serverConfig.coreWsAccess.pairedAdmin.notificationAuthority(request);
                } catch { socket.destroy(); return; }
            }
            // The optional observer feed requires the live, signed Owner session above.
            clientType = panelAuthority && parsedUrl.query.feed==='info' ? 'VCPInfo' : 'VCPLog';
            if (!verifyBrowserNotificationTicket(serverConfig.vcpKey, parsedUrl.query.ticket)) {
                socket.destroy();
                return;
            }
            isAuthenticated = true;
        } else if (vcpMatch && vcpMatch[1]) {
            clientType = 'VCPLog';
            connectionKey = vcpMatch[1];
            writeLog(`VCPLog client attempting to connect.`);
        } else if (vcpInfoMatch && vcpInfoMatch[1]) { // 新增 VCPInfo 客户端处理
            clientType = 'VCPInfo';
            connectionKey = vcpInfoMatch[1];
            writeLog(`VCPInfo client attempting to connect.`);
        } else if (distMatch && distMatch[1]) {
            clientType = 'DistributedServer';
            connectionKey = distMatch[1];
            writeLog(`Distributed Server attempting to connect.`);
        } else if (chromeObserverMatch && chromeObserverMatch[1]) {
           clientType = 'ChromeObserver';
           connectionKey = chromeObserverMatch[1];
           writeLog(`ChromeObserver client attempting to connect.`);
        } else if (chromeControlMatch && chromeControlMatch[1]) {
           clientType = 'ChromeControl';
           connectionKey = chromeControlMatch[1];
           writeLog(`Temporary ChromeControl client attempting to connect.`);
        } else if (adminPanelMatch && adminPanelMatch[1]) {
            clientType = 'AdminPanel';
            connectionKey = adminPanelMatch[1];
            writeLog(`Admin Panel client attempting to connect.`);
        } else {
            writeLog('WS_UPGRADE_PATH_REJECTED');
            socket.destroy();
            return;
        }

        // Legacy clients send a raw path key. Prefer exact matching so a
        // literal percent escape remains valid; decode at most once otherwise.
        if (!coreBinding && !browserNotifications) {
            let keyMatches = connectionKey === serverConfig.vcpKey;
            if (!keyMatches && connectionKey) {
                try { keyMatches = decodeURIComponent(connectionKey) === serverConfig.vcpKey; } catch {}
            }
            if (serverConfig.vcpKey && keyMatches) {
                isAuthenticated = true;
            } else {
                writeLog(`${clientType} connection denied. Invalid or missing VCP_Key.`);
                socket.destroy();
                return;
            }
        }

        // 提前提取一次 clientIp,供 VCPLog 类型在 handleUpgrade 内部使用(此处仍能拿到 socket)
        const rawRemoteAddress =
            (request.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
            socket.remoteAddress ||
            '';
        const clientIp = rawRemoteAddress.startsWith('::ffff:')
            ? rawRemoteAddress.substring(7)
            : rawRemoteAddress;

        // 通用设备名识别:前端可通过 ?deviceName=xxx 上报稳定设备名,用于 VCPLog 离线补发区分设备。
        // 兼容 device_name / devicename,便于不同前端渐进接入。
        const deviceName = normalizeDeviceName(coreBinding ? coreBinding.deviceName :
            parsedUrl.query.deviceName ||
            parsedUrl.query.device_name ||
            parsedUrl.query.devicename
        );

        if (isAuthenticated) {
            wssInstance.handleUpgrade(request, socket, head, (ws) => {
                require('./modules/nativeConversationWebSocket').recordNativeTransport(ws, socket);
                const clientId = generateClientId();
                ws.clientId = clientId;
                ws.clientType = clientType;
                ws.browserNotifications = browserNotifications;
                if (panelAuthority) ws.panelAuthority = panelAuthority;
                ws.clientIp = clientIp || null;
                ws.deviceName = deviceName;
                if (coreBinding) {
                    ws.coreWsBinding = coreBinding;
                    const key = coreBindingKey(coreBinding);
                    for (const previous of wssInstance.clients) {
                        if (previous !== ws && previous.coreWsBinding && !previous.coreWsRetired &&
                            coreBindingKey(previous.coreWsBinding) === key) {
                            retireCoreSocket(previous, 4408, 'CORE_WS_CONNECTION_REPLACED');
                        }
                    }
                }

                // Never join the generic broadcast, approvals or legacy Chrome pools.
                if (clientType === 'DesktopBrowserRead') {
                    require('./modules/desktopBrowserRead').attach(ws, serverConfig.coreWsAccess.core, () => checkCoreSocket(ws));
                    return;
                }
                if (clientType === 'DistributedServer') {
                    const serverId = `dist-${clientId}`;
                    ws.serverId = serverId;
                    if (ws.coreWsBinding?.channel === 'distributed')
                        ws.desktopSeen = { connectedAt: Date.now(), lastHeartbeat: null };
                    distributedServers.set(serverId, {
                        ws,
                        tools: [],
                        capabilities: {},
                        ips: {},
                        connectedAt: formatDateTimeForConfiguredTimezone(),
                        lastSeenAt: formatDateTimeForConfiguredTimezone()
                    }); // 初始化ips字段
                    writeLog(`Distributed Server ${serverId} authenticated and connected.`);
                } else if (clientType === 'ChromeObserver') {
                    console.log(`[WebSocketServer FORCE LOG] A client with type 'ChromeObserver' (ID: ${clientId}) has connected.`); // 强制日志
                   chromeObserverClients.set(clientId, ws); // 将客户端存入Map
                   writeLog(`ChromeObserver client ${clientId} connected and stored.`);
                   
                   // 优先尝试 ChromeBridge，回退到 ChromeObserver
                   const chromeBridgeModule = pluginManager.getServiceModule('ChromeBridge');
                   const chromeObserverModule = pluginManager.getServiceModule('ChromeObserver');
                   
                   if (chromeBridgeModule && typeof chromeBridgeModule.handleNewClient === 'function') {
                       console.log(`[WebSocketServer] ✅ Found ChromeBridge module. Calling handleNewClient...`);
                       chromeBridgeModule.handleNewClient(ws);
                   } else if (chromeObserverModule && typeof chromeObserverModule.handleNewClient === 'function') {
                       console.log(`[WebSocketServer] Found ChromeObserver module. Calling handleNewClient...`);
                       chromeObserverModule.handleNewClient(ws);
                   } else {
                        writeLog(`Warning: ChromeObserver client connected, but neither ChromeBridge nor ChromeObserver module found.`);
                        console.log(`[WebSocketServer FORCE LOG] Neither ChromeBridge nor ChromeObserver module found or handleNewClient is missing.`);
                   }
                } else if (clientType === 'ChromeControl') {
                   chromeControlClients.set(clientId, ws);
                   writeLog(`Temporary ChromeControl client ${clientId} connected.`);
                } else if (clientType === 'AdminPanel') {
                   adminPanelClients.set(clientId, ws);
                   writeLog(`Admin Panel client ${clientId} connected.`);
                } else {
                    clients.set(clientId, ws);
                    writeLog(`Client ${clientId} (Type: ${clientType}) authenticated and connected.`);

                    // VCPLog 类型客户端接入设备识别 + 离线补发管理器
                    if (clientType === 'VCPLog' && !browserNotifications) {
                        const deviceKey = coreBinding ? 'core:' + coreBindingKey(coreBinding) : ws.deviceName
                            ? `deviceName:${ws.deviceName}`
                            : (ws.clientIp || `noip-${clientId}`);
                        ws.vcpLogDeviceKey = deviceKey;
                        ws.vcpLogDeviceName = ws.deviceName || null;
                        console.log(`[WebSocketServer] VCPLog replay device resolved: deviceKey=${deviceKey}, deviceName=${ws.vcpLogDeviceName || 'N/A'}, ip=${ws.clientIp || 'N/A'}, clientId=${clientId}`);
                        try {
                            vcpLogReplayManager.registerOnline({
                                deviceKey,
                                clientIp: ws.clientIp,
                                clientId,
                                sendFn: (payload) => {
                                    if (!approvalVisible(ws, payload)) return;
                                    if (ws.readyState === WebSocket.OPEN && checkCoreSocket(ws)) {
                                        ws.send(JSON.stringify(payload));
                                    } else {
                                        throw new Error('VCPLog ws not open during replay.');
                                    }
                                }
                            });
                        } catch (e) {
                            console.error(`[WebSocketServer] VcpLogReplayManager.registerOnline failed for ${clientId}:`, e.message);
                        }
                    }
                }
                
                wssInstance.emit('connection', ws, request);
            });
        }
    };

    httpServer.on('upgrade', upgradeHandler);

    wssInstance.on('connection', (ws, request) => {
        ws.isAlive = true;
        ws.on('pong', () => {
            if (ws.desktopSeen) ws.desktopSeen.lastHeartbeat = Date.now();
            ws.isAlive = true;
        });

        if (serverConfig.debugMode) {
            console.log(`[WebSocketServer] Client ${ws.clientId} connected.`);
        }

        // 发送连接确认消息给特定类型的客户端
        if (ws.clientType === 'VCPLog') {
            ws.send(JSON.stringify({ type: 'connection_ack', message: 'WebSocket connection successful for VCPLog.' }));
            if (ws.coreWsBinding?.channel === 'vcplog' && checkCoreSocket(ws)) {
                serverConfig.coreWsAccess.core?.runner?.advice?.resume('desktop:' + ws.coreWsBinding.deviceId);
            }
            for (const request of pluginManager?.pendingWorkApprovals?.(ws.coreWsBinding?.workspace) || []) {
                if (approvalVisible(ws, request)) ws.send(JSON.stringify(request));
            }
        } else if (ws.clientType === 'VCPInfo') { // 新增 VCPInfo 确认消息
            ws.send(JSON.stringify({ type: 'connection_ack', message: 'WebSocket connection successful for VCPInfo.' }));
        } else if (ws.clientType === 'DistributedServer') {
            // 分布式服务器连接确认，告知分配的 serverId
            ws.send(JSON.stringify({
                type: 'connection_ack',
                message: 'WebSocket connection successful for DistributedServer.',
                data: {
                    serverId: ws.serverId,
                    clientId: ws.clientId
                }
            }));
        }
        // 可以根据 ws.clientType 或其他标识符发送不同的欢迎消息

        ws.on('message', async (message) => {
            if (!checkCoreSocket(ws)) return;
            ws.isAlive = true;
            const messageString = message.toString();
            let failureCode = 'WS_JSON_PARSE_FAILED';
            
            try {
                const parsedMessage = JSON.parse(message);
                if (ws.browserNotifications) {
                    if (parsedMessage?.type === 'tool_approval_response') {
                        const { requestId, approved, reason } = parsedMessage.data || {};
                        await pluginManager?.handleApprovalResponse(requestId, approved, reason, { browserNotifications: true });
                    }
                    return;
                }
                if (ws.coreWsBinding?.channel === 'vcplog' && parsedMessage?.type !== 'tool_approval_response') return;
                failureCode = 'WS_NATIVE_HANDLER_FAILED';
                // Exact native execution routing is separate from broader log sensitivity.
                if (await require('./modules/nativeConversationWebSocket').handleNativeConversationMessage(ws, parsedMessage, pluginManager, Buffer.byteLength(message))) return;
                if (ws.coreWsRetired) return;
                failureCode = 'WS_MESSAGE_HANDLER_FAILED';
                const sensitive = isSensitiveNativeMessage(parsedMessage);
                
                // ChromeObserver 的消息日志降级到 debugMode
                if (ws.clientType === 'ChromeObserver' && serverConfig.debugMode && !sensitive) {
                    console.log(`[WebSocketServer] 📨 收到 ChromeObserver 消息，类型: ${parsedMessage.type}`);
                }
                
                if (serverConfig.debugMode) {
                    if (sensitive) console.log('[WebSocketServer]', { code: 'WS_SENSITIVE_MESSAGE' });
                    else console.log(`[WebSocketServer] Received message from ${ws.clientId} (${ws.clientType}): ${messageString.substring(0, 300)}...`);
                }
                if (ws.clientType === 'DistributedServer') {
                    await module.exports.handleDistributedServerMessage(ws.serverId, parsedMessage);
                } else if (ws.clientType === 'ChromeObserver') {
                    if (parsedMessage.type === 'heartbeat') {
                        // 收到心跳包，发送确认
                        ws.send(JSON.stringify({ type: 'heartbeat_ack', timestamp: Date.now() }));
                        if (serverConfig.debugMode) {
                            console.log(`[WebSocketServer] Received heartbeat from ChromeObserver client ${ws.clientId}, sent ack.`);
                        }
                    } else if (parsedMessage.type === 'command_result' && parsedMessage.data && parsedMessage.data.sourceClientId) {
                        // 如果是命令结果，则将其路由回原始的ChromeControl客户端
                        const sourceClientId = parsedMessage.data.sourceClientId;
                        
                        // 为ChromeControl客户端重新构建消息
                        const resultForClient = {
                            type: 'command_result',
                            data: {
                                requestId: parsedMessage.data.requestId,
                                status: parsedMessage.data.status,
                            }
                        };
                        if (parsedMessage.data.status === 'success') {
                            // 直接透传 message 字段，保持与 content_script 的一致性
                            resultForClient.data.message = parsedMessage.data.message;
                        } else {
                            resultForClient.data.error = parsedMessage.data.error;
                        }

                        const sent = sendMessageToClient(sourceClientId, resultForClient);
                        if (!sent) {
                            writeLog(`Warning: Could not find original ChromeControl client ${sourceClientId} to send command result.`);
                        }
                    }

                    // 无论如何，都让Chrome服务插件处理消息（优先ChromeBridge，回退ChromeObserver）
                    const chromeBridgeModule = pluginManager.getServiceModule('ChromeBridge');
                    const chromeObserverModule = pluginManager.getServiceModule('ChromeObserver');
                    const activeModule = chromeBridgeModule || chromeObserverModule;
                    
                    if (activeModule && typeof activeModule.handleClientMessage === 'function') {
                        // 避免将命令结果再次传递给状态处理器
                        if (parsedMessage.type !== 'command_result' && parsedMessage.type !== 'heartbeat') {
                            activeModule.handleClientMessage(ws.clientId, parsedMessage);

                            // 新增：检查是否有等待的Control客户端，并转发页面信息
                            if (parsedMessage.type === 'pageInfoUpdate') {
                                if (serverConfig.debugMode) {
                                    console.log(`[WebSocketServer] 🔔 收到 pageInfoUpdate, 当前等待客户端数: ${waitingControlClients.size}`);
                                }
                                
                                if (waitingControlClients.size > 0) {
                                    const pageInfoMarkdown = parsedMessage.data.markdown;
                                    if (serverConfig.debugMode) {
                                        console.log(`[WebSocketServer] 📤 准备转发页面信息，markdown 长度: ${pageInfoMarkdown?.length || 0}`);
                                    }
                                    
                                    // 遍历所有等待的客户端
                                    waitingControlClients.forEach((requestId, clientId) => {
                                        if (serverConfig.debugMode) {
                                            console.log(`[WebSocketServer] 🎯 尝试转发给客户端 ${clientId}, requestId: ${requestId}`);
                                        }
                                        const messageForControl = {
                                            type: 'page_info_update',
                                            data: {
                                                requestId: requestId, // 关联到原始请求
                                                markdown: pageInfoMarkdown
                                            }
                                        };
                                        const sent = sendMessageToClient(clientId, messageForControl);
                                        if (sent) {
                                            if (serverConfig.debugMode) {
                                                console.log(`[WebSocketServer] ✅ 成功转发页面信息给客户端 ${clientId}`);
                                            }
                                            // 发送后即从等待列表移除
                                            waitingControlClients.delete(clientId);
                                        } else {
                                            if (serverConfig.debugMode) {
                                                console.log(`[WebSocketServer] ❌ 转发失败，客户端 ${clientId} 可能已断开`);
                                            }
                                        }
                                    });
                                } else {
                                    if (serverConfig.debugMode) {
                                        console.log(`[WebSocketServer] ⚠️ 收到 pageInfoUpdate 但没有等待的客户端`);
                                    }
                                }
                            }
                        }
                    }
                } else if (ws.clientType === 'ChromeControl') {
                    // ChromeControl客户端只应该发送'command'类型的消息
                    if (parsedMessage.type === 'command') {
                        const observerClient = Array.from(chromeObserverClients.values())[0]; // 假设只有一个Observer
                        if (observerClient) {
                            // 附加源客户端ID以便结果可以被路由回来
                            parsedMessage.data.sourceClientId = ws.clientId;

                            // 新增：如果命令请求等待页面信息，则注册该客户端
                            if (parsedMessage.data.wait_for_page_info) {
                                waitingControlClients.set(ws.clientId, parsedMessage.data.requestId);
                                console.log(`[WebSocketServer] 📝 客户端 ${ws.clientId} 注册等待页面信息，requestId: ${parsedMessage.data.requestId}`);
                                console.log(`[WebSocketServer] 📋 当前等待列表大小: ${waitingControlClients.size}`);
                            }

                            observerClient.send(JSON.stringify(parsedMessage));
                        } else {
                            // 如果没有找到浏览器插件，立即返回错误
                            ws.send(JSON.stringify({ type: 'command_result', data: { requestId: parsedMessage.data.requestId, status: 'error', error: 'No active Chrome browser extension found.' }}));
                        }
                    }
                } else if (parsedMessage.type === 'tool_approval_response' &&
                    (ws.clientType === 'VCPLog' || ws.clientType === 'AdminPanel')) {
                    const { requestId, approved, reason } = parsedMessage.data || {};
                    if (pluginManager) {
                        let success;
                        if (ws.coreWsBinding) {
                            const responseId = parsedMessage.data?.responseId;
                            if (responseId !== undefined && (typeof responseId !== 'string' ||
                                !/^[0-9a-f-]{36}$/.test(responseId))) return;
                            const correlation = {
                                ...(typeof requestId === 'string' && requestId.length <= 128 && { requestId }),
                                ...(responseId !== undefined && { responseId })
                            };
                            try {
                                serverConfig.coreWsAccess.nativeWsAuthority(ws.coreWsBinding, 'approve-tools');
                            } catch (error) {
                                // Missing approval scope must not disconnect the receive-only channel.
                                if (error?.status === 403 && checkCoreSocket(ws)) {
                                    ws.send(JSON.stringify({ type: 'tool_approval_response_result', data: { ...correlation, accepted: false, code: 'WS_APPROVAL_FORBIDDEN' } }));
                                } else if (!ws.coreWsRetired) retireCoreAuthorityFailure(ws, error);
                                return;
                            }
                            success = pluginManager.handleCoreDeviceApprovalResponse?.(
                                ws.coreWsBinding.workspace, requestId, approved, reason) === true;
                            ws.send(JSON.stringify({ type: 'tool_approval_response_result', data: {
                                ...correlation,
                                accepted: success, ...(success ? {} : { code: 'WS_APPROVAL_NOT_ACCEPTED' })
                            } }));
                        } else {
                            success = await pluginManager.handleApprovalResponse(requestId, approved, reason);
                        }
                        if (serverConfig.debugMode && !sensitive) {
                            // Rejection reasons may be private even in DebugMode.
                            console.log(`[WebSocketServer] Approval response for ${requestId}: ${approved ? 'APPROVED' : 'REJECTED'}. Handled: ${success}.`);
                        }
                    }
                } else if (ws.clientType === 'AdminPanel') {
                    // 保持原有的 AdminPanel 逻辑，如果将来有其他 AdminPanel 专用消息
                } else {
                    // 未来处理其他客户端类型的消息
                }
            } catch (e) {
                console.error('[WebSocketServer]', { code: failureCode });
            }
        });

        ws.on('close', () => cleanupClient(ws));

        ws.on('error', (error) => {
            console.error('[WebSocketServer]', { code: 'WS_SOCKET_ERROR' });
            // 确保在出错时也从 clients Map 中移除
            if (ws.coreWsBinding) retireCoreSocket(ws, 1011, 'CORE_WS_SOCKET_ERROR');
            else if(ws.clientId) clients.delete(ws.clientId);
        });
    });

    // Authorization liveness is independent of both native and optional
    // ordinary protocol heartbeat. It also reclaims idle unspent tickets.
    if (serverConfig.coreWsAccess) {
        coreAuthorityInterval = setInterval(() => {
            serverConfig.coreWsAccess.wsTickets.sweep();
            if (wssInstance) for (const client of wssInstance.clients) {
                if ((client.coreWsBinding || client.panelAuthority) && !client.coreWsRetired && client.readyState === WebSocket.OPEN) checkCoreSocket(client);
            }
        }, CORE_AUTHORITY_INTERVAL_MS);
        coreAuthorityInterval.unref();
    }

    // Native session liveness retains its existing single 60s timer.
    heartbeatInterval = setInterval(() => {
        if (!wssInstance || isDraining) return;
        wssInstance.clients.forEach(client => {
            if (client.readyState !== WebSocket.OPEN) return;
            require('./modules/nativeConversationWebSocket').heartbeatNativeConversation(client);
        });
    }, NATIVE_WEBSOCKET_HEARTBEAT_INTERVAL_MS);
    heartbeatInterval.unref();

    // Ordinary clients need traffic comfortably before a possible 60s idle limit.
    // Never ping an admitted native session here: its pong deadline belongs above.
    if (serverConfig.heartbeatEnabled) {
        const { heartbeatIntervalMs } = config ?? {};
        const intervalMs = typeof heartbeatIntervalMs === 'string' ? Number(heartbeatIntervalMs) : heartbeatIntervalMs;
        // Node uses a 1 ms delay for values outside the timer's supported range.
        const effectiveHeartbeatIntervalMs = Number.isInteger(intervalMs) && intervalMs >= 1 && intervalMs <= 2_147_483_647
            ? intervalMs
            : WEBSOCKET_HEARTBEAT_INTERVAL_MS;

        desktopHeartbeatMs = effectiveHeartbeatIntervalMs;
        ordinaryHeartbeatInterval = setInterval(() => {
            if (!wssInstance || isDraining) return;
            let pingedClientCount = 0;
            let terminatedClientCount = 0;
            wssInstance.clients.forEach(client => {
                if (client.readyState !== WebSocket.OPEN) return;
                if (require('./modules/nativeConversationWebSocket').isNativeConversationConnection(client)) return;

                if (client.isAlive !== false) {
                    client.isAlive = false;
                    try {
                        client.ping();
                        pingedClientCount++;
                        return;
                    } catch (error) {
                        console.warn(`[WebSocketServer] Heartbeat ping failed for client ${client.clientId || 'unknown'}: ${error.message}`);
                    }
                } else {
                    writeLog(`Client ${client.clientId || 'unknown'} (${client.clientType || 'unknown'}) missed heartbeat response; terminating stale connection.`);
                }

                if (client.isAlive !== false) {
                    client.isAlive = false;
                    try {
                        client.ping();
                        pingedClientCount++;
                        return;
                    } catch (error) {
                        console.warn(`[WebSocketServer] Heartbeat ping failed for client ${client.clientId || 'unknown'}: ${error.message}`);
                    }
                } else {
                    writeLog(`Client ${client.clientId || 'unknown'} (${client.clientType || 'unknown'}) missed heartbeat response; terminating stale connection.`);
                }

                try {
                    client.terminate();
                    terminatedClientCount++;
                } catch (error) {
                    console.warn(`[WebSocketServer] Failed to terminate stale client ${client.clientId || 'unknown'}: ${error.message}`);
                }
            });

            if (serverConfig.debugMode && (pingedClientCount > 0 || terminatedClientCount > 0)) {
                console.log(`[WebSocketServer] Heartbeat sweep: pinged=${pingedClientCount}, terminated=${terminatedClientCount}.`);
            }
        }, effectiveHeartbeatIntervalMs);
        ordinaryHeartbeatInterval.unref();

        console.log(`[WebSocketServer] Protocol heartbeat enabled (interval: ${effectiveHeartbeatIntervalMs / 1000}s).`);
    }

    if (serverConfig.debugMode) {
        console.log(`[WebSocketServer] Initialized. Waiting for HTTP server upgrades.`);
    }
}

// 广播给所有已连接且认证的客户端，或者根据 clientType 筛选
function broadcast(data, targetClientType = null, abortController = null, sensitive = false) {
    // 新增：检查中止信号，如果请求已被中止，则跳过广播
    if (abortController && abortController.signal && abortController.signal.aborted) {
        if (serverConfig.debugMode) {
            writeLog(`[Abort Check] Broadcast skipped due to aborted request.`);
        }
        return;
    }
    
    if (!wssInstance) return;

    // VCPLog 通道:进入离线补发缓存(只对 targetClientType === 'VCPLog' 的广播缓存,
    //              其它通道维持原行为不变,避免影响 VCPInfo / 通用广播)
    let cacheEntryId = null;
    // Live Work approvals are restored from PluginManager's pending promises.
    // Cached notifications can outlive cancellation or be evicted while a Work waits.
    const workApproval = data?.type === 'tool_approval_request' && data.data?.workId;
    if (targetClientType === 'VCPLog' && data && typeof data === 'object' && !workApproval) {
        try {
            const entry = vcpLogReplayManager.enqueue(data);
            cacheEntryId = entry ? entry.id : null;
        } catch (e) {
            if (sensitive) console.error('[WebSocketServer]', { code: 'WS_BROADCAST_FAILED' });
            else console.error('[WebSocketServer] vcpLogReplayManager.enqueue failed:', e.message);
        }
    }

    const serializedFrame = serializeOutboundFrame(data);
    const messageString = serializedFrame.frame;
    
    const clientsToBroadcast = new Map([
       ...clients,
       ...Array.from(distributedServers.values()).map(ds => [ds.ws.clientId, ds.ws])
   ]);

    clientsToBroadcast.forEach(clientWs => {
        if (clientWs.readyState === WebSocket.OPEN && !clientWs.coreWsRetired && approvalVisible(clientWs, data)) {
            if (targetClientType === null || clientWs.clientType === targetClientType) {
                try {
                    clientWs.send(messageString);
                    // 投递成功 → 记入对应设备的 deliveredIds
                    if (cacheEntryId && clientWs.clientType === 'VCPLog' && clientWs.vcpLogDeviceKey) {
                        vcpLogReplayManager.recordDelivered(clientWs.vcpLogDeviceKey, cacheEntryId);
                    }
                } catch (sendErr) {
                    if (serverConfig.debugMode) {
                        if (sensitive) console.warn('[WebSocketServer]', { code: 'WS_BROADCAST_FAILED' });
                        else console.warn(`[WebSocketServer] broadcast send failed to ${clientWs.clientId}: ${sendErr.message}`);
                    }
                }
            }
        }
    });
    if (sensitive) writeLog('WS_SENSITIVE_MESSAGE');
    else writeSerializedFrameLog(
        serializedFrame,
        frame => `Broadcasted (Target: ${targetClientType || 'All'}): ${frame.substring(0, 200)}...`
    );
}

// User notifications from a formal Work belong to its originating desktop.
function sendCoreUserNotification(target, toolName, message, beforeSend) {
    if (!target?.deviceId) return false;
    const key = coreBindingKey({ ...target, channel: 'vcplog' });
    const recipient = [...clients.values()].find(ws => ws.coreWsBinding?.channel === 'vcplog' &&
        coreBindingKey(ws.coreWsBinding) === key && ws.readyState === WebSocket.OPEN && checkCoreSocket(ws));
    if (!recipient) return false;

    // Keep both the upstream notifier envelope and the desktop's existing VCPLog card format.
    const { frame } = serializeOutboundFrame({ type: 'vcp_log', data: {
        type: 'agent_message',
        message,
        tool_name: toolName,
        status: 'success',
        content: JSON.stringify({ original_plugin_output: { message } })
    } });
    try {
        if (beforeSend && !beforeSend()) return false;
        recipient.send(frame);
        return true;
    } catch {
        return false;
    }
}


// 新增：专门广播给 VCPInfo 客户端
function broadcastVCPInfo(data) {
    broadcast(data, 'VCPInfo');
}

// 发送给特定客户端
function sendMessageToClient(clientId, data) {
   // Check all client maps
   const clientWs = clients.get(clientId) ||
                    (Array.from(distributedServers.values()).find(ds => ds.ws.clientId === clientId) || {}).ws ||
                    chromeObserverClients.get(clientId) ||
                    chromeControlClients.get(clientId);

    if (clientWs && clientWs.readyState === WebSocket.OPEN && !clientWs.coreWsRetired && approvalVisible(clientWs, data)) {
        const serializedFrame = serializeOutboundFrame(data);
        clientWs.send(serializedFrame.frame);
        writeSerializedFrameLog(
            serializedFrame,
            frame => `Sent message to client ${clientId}: ${frame}`
        );
        return true;
    }
    writeLog(`Failed to send message to client ${clientId}: Not found or not open.`);
    return false;
}

async function beginDrain() {
    if (isDraining) {
        return;
    }

    isDraining = true;

    if (heartbeatInterval) {
        clearInterval(heartbeatInterval);
        heartbeatInterval = null;
    }
    if (ordinaryHeartbeatInterval) {
        clearInterval(ordinaryHeartbeatInterval);
        ordinaryHeartbeatInterval = null;
    }

    writeLog('WebSocketServer entered draining mode.');

    if (attachedHttpServer && upgradeHandler) {
        attachedHttpServer.off('upgrade', upgradeHandler);
        writeLog('WebSocket upgrade handler detached from HTTP server.');
    }
}

function shutdown() {
    if (shutdownPromise) {
        return shutdownPromise;
    }

    shutdownPromise = (async () => {
        if (serverConfig.debugMode) {
            console.log('[WebSocketServer] Shutting down...');
        }

        await beginDrain();
        if (coreAuthorityInterval) {
            clearInterval(coreAuthorityInterval);
            coreAuthorityInterval = null;
        }
        serverConfig.coreWsAccess?.wsTickets.clear();

        if (wssInstance) {
            await new Promise((resolve) => {
                try {
                    wssInstance.clients.forEach(client => {
                        try {
                            client.close();
                        } catch (e) {
                            // ignore
                        }
                    });

                    wssInstance.close(() => {
                        if (serverConfig.debugMode) {
                            console.log('[WebSocketServer] Server closed.');
                        }
                        resolve();
                    });
                } catch (error) {
                    console.error('[WebSocketServer] Error during shutdown:', error);
                    resolve();
                }
            });
        }

        writeLog('WebSocketServer shutdown.');
    })();

    return shutdownPromise;
}

// --- 新增分布式服务器相关函数 ---

function setPluginManager(pm) {
    pluginManager = pm;
    if (serverConfig.debugMode) console.log('[WebSocketServer] PluginManager instance has been set.');
}

async function handleDistributedServerMessage(serverId, message) {
    if (!pluginManager) {
        console.error('[WebSocketServer] PluginManager not set, cannot handle distributed server message.');
        return;
    }
    const sensitive = isSensitiveNativeMessage(message);
    writeLog(sensitive ? 'WS_SENSITIVE_MESSAGE' : `Received message from Distributed Server ${serverId}: ${JSON.stringify(message).substring(0, 200)}...`);
    switch (message.type) {
        case 'register_tools':
            const serverEntry = distributedServers.get(serverId);
            if (serverEntry && message.data && Array.isArray(message.data.tools)) {
                // 过滤掉内部工具，不让它们显示在插件列表中
                const externalTools = message.data.tools.filter(t => !['internal_request_file', 'internal_core_context'].includes(t.name));
                serverEntry.coreContext = message.data.tools.some(tool => tool.name === 'internal_core_context');
                const { platform, fileScope } = message.data.capabilities || {};
                const verifiedChannel = serverEntry.ws.coreWsBinding?.channel === 'distributed';
                serverEntry.toolManifests = pluginManager.registerDistributedTools(serverId, externalTools, {
                    platform, ...(verifiedChannel && fileScope?.version === 1 &&
                        /^[a-f0-9]{64}$/.test(fileScope.revision) &&
                        ['ready', 'unconfigured', 'empty', 'invalid'].includes(fileScope.state) &&
                        { fileScope: { revision: fileScope.revision, state: fileScope.state } })
                });
                serverEntry.tools = externalTools.map(t => t.name);
                serverEntry.toolRouteHash = toolRegistrationHash(message.data);
                if (message.data.serverName) {
                    serverEntry.serverName = message.data.serverName;
                }
                serverEntry.capabilities = message.data.capabilities && typeof message.data.capabilities === 'object'
                    ? { ...message.data.capabilities }
                    : {};
                serverEntry.lastSeenAt = formatDateTimeForConfiguredTimezone();
                distributedServers.set(serverId, serverEntry);
                if (!sensitive) writeLog(`Registered ${externalTools.length} external tools from server ${serverId}${serverEntry.serverName ? ` (${serverEntry.serverName})` : ''}.`);
            }
            break;
       case 'report_ip':
           const serverInfo = distributedServers.get(serverId);
           if (serverInfo && message.data) {
               const ipData = {
                   localIPs: message.data.localIPs || [],
                   publicIP: message.data.publicIP || null,
                   serverName: message.data.serverName || serverInfo.serverName || serverId
               };
               distributedServerIPs.set(serverId, ipData);
               
               // 将 serverName 和 IP 信息也存储在主连接对象中，以便通过名字查找和提示词快照读取
               serverInfo.serverName = ipData.serverName;
               serverInfo.ips = {
                   localIPs: ipData.localIPs,
                   publicIP: ipData.publicIP
               };
               serverInfo.lastSeenAt = formatDateTimeForConfiguredTimezone();
               distributedServers.set(serverId, serverInfo);

               // 强制日志记录，无论debug模式如何
               if (!sensitive) console.log(`[IP Tracker] Received IP report from Distributed Server '${ipData.serverName}': Local IPs: [${ipData.localIPs.join(', ')}], Public IP: [${ipData.publicIP || 'N/A'}]`);
           }
           break;
        case 'update_static_placeholders':
            // 新增：处理分布式服务器发送的静态占位符更新
            if (message.data && message.data.placeholders) {
                const serverName = message.data.serverName || serverId;
                const placeholders = message.data.placeholders;
                
                if (serverConfig.debugMode && !sensitive) {
                    console.log(`[WebSocketServer] Received static placeholder update from ${serverName} with ${Object.keys(placeholders).length} placeholders.`);
                }
                
                // 将分布式服务器的静态占位符更新推送到主服务器的插件管理器
                // Keep the sample on its authenticated registration. Global placeholders
                // are last-writer-wins across desktops and cannot identify this caller.
                const viewer = distributedServers.get(serverId)?.toolManifests?.get('ChatRoomViewer');
                if (viewer && pluginManager.scopedChatRoomViewer) {
                    const field = name => {
                        const value = placeholders['{{VCPChat' + name + '}}'];
                        return typeof value === 'string' && value.length <= 2048 ? value : undefined;
                    };
                    viewer.desktopSample = {status:field('Status'), theme:field('Theme')};
                }
                pluginManager.updateDistributedStaticPlaceholders(serverId, serverName, placeholders);
            }
            break;
        case 'music_playlist_update':
            try {
                const serverInfo = distributedServers.get(serverId);
                const data = {
                    ...(message.data || {}),
                    serverName: message.data?.serverName || serverInfo?.serverName || serverId
                };

                if (!serverConfig.distributedMusicPlaylistSyncEnabled) {
                    if (serverInfo) {
                        serverInfo.serverName = data.serverName;
                        serverInfo.lastSeenAt = formatDateTimeForConfiguredTimezone();
                        serverInfo.musicPlaylist = {
                            exists: data.exists === true,
                            count: Array.isArray(data.tracks) ? data.tracks.length : 0,
                            playlistPath: data.playlistPath || '',
                            updatedAt: data.updatedAt || null,
                            lastSyncedAt: null,
                            syncResult: {
                                skipped: true,
                                reason: 'disabled_by_config',
                                added: 0,
                                removed: 0,
                                kept: 0,
                                desiredCount: 0
                            }
                        };
                        distributedServers.set(serverId, serverInfo);
                    }

                    if (serverConfig.debugMode && !sensitive) {
                        console.log(`[WebSocketServer] Distributed music playlist sync disabled by config. Received ${Array.isArray(data.tracks) ? data.tracks.length : 0} tracks from ${data.serverName}.`);
                    }
                    break;
                }

                const result = await syncDistributedMusicDiary(data, { logger: sensitive ? {
                    log: () => writeLog('WS_SENSITIVE_MESSAGE'),
                    warn: () => console.warn('[WebSocketServer]', { code: 'WS_SENSITIVE_MESSAGE' })
                } : console });
                if (serverInfo && distributedServers.get(serverId) === serverInfo) {
                    serverInfo.serverName = data.serverName;
                    serverInfo.lastSeenAt = formatDateTimeForConfiguredTimezone();
                    serverInfo.musicPlaylist = {
                        exists: data.exists === true,
                        count: Array.isArray(data.tracks) ? data.tracks.length : 0,
                        playlistPath: data.playlistPath || '',
                        updatedAt: data.updatedAt || null,
                        lastSyncedAt: formatDateTimeForConfiguredTimezone(),
                        syncResult: {
                            skipped: result.skipped,
                            reason: result.reason || null,
                            added: result.added?.length || 0,
                            removed: result.removed?.length || 0,
                            kept: result.kept?.length || 0,
                            desiredCount: result.desiredCount || 0
                        }
                    };
                    distributedServers.set(serverId, serverInfo);
                }

                if (serverConfig.debugMode && !sensitive) {
                    console.log(`[WebSocketServer] Music playlist sync from ${data.serverName}:`, result);
                }
            } catch (error) {
                if (sensitive) console.error('[WebSocketServer]', { code: 'WS_MESSAGE_HANDLER_FAILED' });
                else console.error(`[WebSocketServer] Failed to sync distributed music playlist from ${serverId}:`, error);
            }
            break;
        case 'tool_result': {
            const pending = pendingToolRequests.get(message.data.requestId);
            if (!pending) break;

            // requestId 虽然随机生成，仍不能作为跨节点信任边界；只接受目标
            // serverId 返回的结果，其他节点的同 ID 消息不得完成该 Promise。
            if (pending.serverId !== serverId) {
                if (!sensitive) console.warn(`[WebSocketServer] Ignoring tool_result for ${message.data.requestId} from non-target server ${serverId}; expected ${pending.serverId}.`);
                break;
            }

            if (pending.server !== distributedServers.get(serverId) || !checkCoreSocket(pending.server.ws)) break;
            const binding = pending.binding;
            if (binding?.plugin && pending.server.toolManifests &&
                pending.server.toolManifests.get(binding.plugin.name) !== binding.plugin) {
                clearTimeout(pending.timeout);
                pendingToolRequests.delete(message.data.requestId);
                pending.reject(new Error('DISTRIBUTED_REGISTRATION_CHANGED_AFTER_DISPATCH'));
                break;
            }
            if (binding?.scope) {
                const receipt = message.data.fileReceipt;
                if (receipt?.invocationId !== binding.invocationId || receipt.revision !== binding.scope.revision ||
                    (!pending.server.toolManifests && pluginManager.getPlugin(binding.plugin.name) !== binding.plugin)) break;
                try { binding.report('desktop', receipt.items, message.data.status); }
                catch { break; } // Invalid or stale frames cannot consume the pending call.
            }
            clearTimeout(pending.timeout);
            if (message.data.status === 'success') {
                binding?.confirmDevice?.(pending.server.ws.coreWsBinding.deviceId);
                pending.resolve(message.data.result);
            } else {
                pending.reject(new Error(message.data.error || 'Distributed tool execution failed.'));
            }
            pendingToolRequests.delete(message.data.requestId);
            break;
        }
        case 'plugin_callback_forward':
            await handleDistributedPluginCallback(serverId, message);
            break;
        default:
            writeLog('WS_UNKNOWN_MESSAGE_TYPE');
    }
}

function sendCancelToolIfSupported(pending) {
    const ws = pending.server?.ws;
    const supportsCancelTool = pending.server?.capabilities?.cancelTool === true;
    if (!supportsCancelTool || !ws || ws.readyState !== WebSocket.OPEN || pending.cancelSent) {
        return false;
    }

    try {
        ws.send(JSON.stringify({
            type: 'cancel_tool',
            data: { requestId: pending.requestId }
        }));
        pending.cancelSent = true;
        writeLog(`Sent cancel_tool for request ${pending.requestId} to server ${pending.serverId}.`);
        return true;
    } catch (error) {
        console.warn(`[WebSocketServer] Failed to send cancel_tool for ${pending.requestId}:`, error.message);
        return false;
    }
}

function rejectPendingToolRequestsForServer(serverId) {
    for (const [requestId, pending] of pendingToolRequests.entries()) {
        if (pending.serverId !== serverId) continue;

        clearTimeout(pending.timeout);
        pendingToolRequests.delete(requestId);
        pending.reject(new Error(`Distributed server ${serverId} disconnected while executing request ${requestId}.`));
    }
}

// Older desktops use nativeSyncRouteId for the same private registration value.
function toolRegistrationHash({ toolRouteId, nativeSyncRouteId }) {
    if (toolRouteId !== undefined && nativeSyncRouteId !== undefined && toolRouteId !== nativeSyncRouteId) return null;
    const id = toolRouteId === undefined ? nativeSyncRouteId : toolRouteId;
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) return null;
    return createHash('sha256').update(id).digest('hex');
}

function bindDistributedTool(toolName, routeHash, target) {
    if (typeof toolName !== 'string' || !toolName || typeof routeHash !== 'string' || !/^[a-f0-9]{64}$/.test(routeHash)) return null;
    function currentRecipient() {
        const matches = [...distributedServers].filter(([, server]) =>
            server.ws.readyState === WebSocket.OPEN && server.toolRouteHash === routeHash &&
            (!target || !serverConfig.coreWsAccess || matchesCoreDesktop(server.ws.serverId,target)));
        return matches.length === 1 && (toolName === 'internal_core_context' ? matches[0][1].coreContext : matches[0][1].tools?.includes(toolName)) ? matches[0] : null;
    }
    const recipient = currentRecipient();
    if (!recipient) return null;
    const [id, registered] = recipient;
    const socket = registered.ws, manifests = registered.toolManifests;
    return (args, timeout) => executeDistributedTool(id, toolName, args, timeout, server =>
        server === registered && server.ws === socket && server.toolManifests === manifests && currentRecipient()?.[0] === id);
}

async function executeDistributedTool(serverIdOrName, toolName, toolArgs, timeout, acceptsServer, signal, binding) {
    signal?.throwIfAborted();
    // 优先从插件 manifest 获取超时设置
    const plugin = pluginManager.getPlugin(binding?.routeName || toolName);
    const defaultTimeout = plugin?.communication?.timeout || 180000;
    const effectiveTimeout = timeout ?? defaultTimeout;

    let targetServerId = serverIdOrName;
    let server = distributedServers.get(serverIdOrName); // 优先尝试通过 ID 查找

    // 如果通过 ID 找不到，则遍历并尝试通过 name 查找
    if ((acceptsServer && !acceptsServer(server)) || (binding && binding.plugin !== plugin) ||
        (binding?.requestedDeviceId && (server?.ws.coreWsBinding?.deviceId !== binding.requestedDeviceId ||
            coreDesktopStatus(server.ws.coreWsBinding,binding.requestedDeviceId)?.state !== 'online'))) {
        binding?.report('not_sent');
        throw Object.assign(new Error('Distributed tool recipient is no longer available.'), {code: 'DISTRIBUTED_TOOL_RECIPIENT_UNAVAILABLE'});
    }
    if (!server) {
        for (const [candidateServerId, srv] of distributedServers.entries()) {
            if (srv.serverName === serverIdOrName) {
                targetServerId = candidateServerId;
                server = srv;
                break;
            }
        }
    }

    if (!server || server.ws.readyState !== WebSocket.OPEN || !checkCoreSocket(server.ws)) {
        binding?.report('not_sent');
        throw new Error(`Distributed server ${serverIdOrName} is not connected or ready.`);
    }

    const requestId = require('node:crypto').randomUUID();
    const payload = {
        type: 'execute_tool',
        data: {
            requestId,
            toolName,
            ...(binding?.scope && { fileRequest: { invocationId: binding.invocationId, revision: binding.scope.revision } }),
            toolArgs
        }
    };

    return new Promise((resolve, reject) => {
        const cleanup = () => signal?.removeEventListener('abort', abort);
        const abort = () => {
            clearTimeout(pending.timeout);
            pendingToolRequests.delete(requestId);
            sendCancelToolIfSupported(pending);
            pending.reject(signal.reason);
        };
        const pending = {
            requestId,
            binding,
            serverId: targetServerId,
            server,
            resolve(value) { cleanup(); resolve(value); },
            reject(error) { cleanup(); reject(error); },
            timeout: null,
            cancelSent: false,
            privateResult: toolName === 'internal_core_context'
        };
        pending.timeout = setTimeout(() => {
            pendingToolRequests.delete(requestId);
            sendCancelToolIfSupported(pending);
            pending.reject(new Error(`Request to distributed tool ${toolName} on server ${serverIdOrName} timed out after ${effectiveTimeout / 1000}s.`));
        }, effectiveTimeout);

        pendingToolRequests.set(requestId, pending);
        signal?.addEventListener('abort', abort, { once: true });

        try {
            server.ws.send(JSON.stringify(payload));
            writeLog(`Sent tool execution request ${requestId} for ${toolName} to server ${serverIdOrName}.`);
        } catch (error) {
            clearTimeout(pending.timeout);
            pendingToolRequests.delete(requestId);
            pending.reject(error);
        }
    });
}

function normalizeIpForLookup(ip) {
    if (typeof ip !== 'string') return ip;
    const trimmed = ip.trim();
    const v4 = trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
    return v4 === '::1' ? '127.0.0.1' : v4;
}

// 按节点 report_ip 自报的 publicIP / localIPs 查找所有当前处于 OPEN 状态的节点 serverId（最新连接排最前）
function findServersByReportedIp(ip) {
    const normalizedIp = normalizeIpForLookup(ip);
    if (!normalizedIp) return [];
    const list = [];
    for (const [serverId, ipInfo] of distributedServerIPs.entries()) {
        const serverEntry = distributedServers.get(serverId);
        if (!serverEntry || !serverEntry.ws || serverEntry.ws.readyState !== WebSocket.OPEN) {
            continue;
        }
        const publicMatched = ipInfo.publicIP && (
            ipInfo.publicIP === ip ||
            normalizeIpForLookup(ipInfo.publicIP) === normalizedIp
        );
        const localMatched = Array.isArray(ipInfo.localIPs) && ipInfo.localIPs.some(
            candidate => candidate === ip || normalizeIpForLookup(candidate) === normalizedIp
        );
        if (publicMatched || localMatched) {
            list.push(serverId);
        }
    }
    return list.reverse();
}

function hasDuplicateOpenServerName(targetName) {
    if (!targetName) return false;
    let count = 0;
    for (const [, info] of distributedServers.entries()) {
        if (info.ws && info.ws.readyState === WebSocket.OPEN && info.serverName === targetName) {
            count++;
            if (count > 1) return true;
        }
    }
    return false;
}

function findServerByIp(ip) {
    const byReported = findServersByReportedIp(ip);
    if (byReported.length === 1) {
        const matchedServerId = byReported[0];
        const ipInfo = distributedServerIPs.get(matchedServerId) || {};
        const candidateName = ipInfo.serverName || distributedServers.get(matchedServerId)?.serverName;
        // 若存在多台在线客户端共用同一默认 serverName，返回唯一 serverId 以防 executeDistributedTool 按名错打到第一台节点
        if (candidateName && !hasDuplicateOpenServerName(candidateName)) {
            return candidateName;
        }
        return matchedServerId;
    }
    // 多台在线节点自报同一公网/局域网 IP，或请求经隧道/反代（如 127.0.0.1）未命中自报地址时，
    // 绝不将传输跳连接 IP 直接视作机器身份，统一返回 null 交由超栈层对 SHA-256 附件做零信任验真。
    return null;
}

// 按节点 WebSocket 连接的真实来源 IP 找已连接的节点（最近连接排最前，减少重连半开旧连接带来的超时等待）
function findServersByConnectionIp(ip) {
    const normalizedIp = normalizeIpForLookup(ip);
    if (!normalizedIp) return [];
    const list = [];
    for (const [serverId, info] of distributedServers.entries()) {
        if (
            info.ws &&
            info.ws.readyState === WebSocket.OPEN &&
            normalizeIpForLookup(info.ws.clientIp) === normalizedIp
        ) {
            list.push(serverId);
        }
    }
    return list.reverse();
}

// Use the authenticated Core binding, never a device id from the model.
// A snapshot of live native registrations, scoped to this Core. Never
// choose between overlapping connections of one device during reconnect.
// The caller supplies one device from its current grant, never a server name.
function coreDesktopStatus(target, deviceId) {
    const binding = { workspace: target.workspace, storageId: target.storageId, deviceId, channel: 'distributed' };
    if (!serverConfig.coreWsAccess) return null;
    try { serverConfig.coreWsAccess.nativeWsAuthority(binding); }
    catch { return null; }
    const now = Date.now();
    const matches = [...distributedServers.values()].filter(s =>
        s.ws.coreWsBinding?.channel === 'distributed' && coreBindingKey(s.ws.coreWsBinding) === coreBindingKey(binding)
        && s.ws.readyState === WebSocket.OPEN && !s.ws.coreWsRetired);
    const server = matches.length === 1 ? matches[0] : null;
    const seen = server?.ws.desktopSeen || (!matches.length && lastDesktopClose.get(coreBindingKey(binding)));
    const validUntil = desktopHeartbeatMs && seen ? (seen.lastHeartbeat ?? seen.connectedAt) + 2 * desktopHeartbeatMs : null;
    const state = server ? (validUntil && now >= validUntil ? 'expired' : 'online')
        : seen ? 'disconnected' : 'unknown';
    return { deviceId, observedAt: now, state,
        heartbeat: !desktopHeartbeatMs ? 'disabled' : !server ? 'unknown' :
            state === 'expired' ? 'expired' : seen.lastHeartbeat ? 'fresh' : 'awaiting',
        basis: matches.length > 1 ? 'ambiguous' : server ? 'authenticated_socket' : seen ? 'closed' : 'unobserved',
        connectedAt: seen?.connectedAt ?? null, lastHeartbeat: seen?.lastHeartbeat ?? null,
        validUntil: server ? validUntil : null,
        platform: ['darwin','linux','win32'].includes(server?.capabilities?.platform) ? server.capabilities.platform : null,
        displayName: typeof server?.serverName === 'string' ? server.serverName.slice(0,80) : null,
        buildId: typeof server?.capabilities?.buildId === 'string' && /^[a-f0-9]{7,64}$/.test(server.capabilities.buildId) ? server.capabilities.buildId : null,
        registered: !!server?.toolManifests };
}

function getCoreDesktopCatalogs(target) {
    const catalogs = new Map();
    for (const [id, server] of distributedServers) {
        const deviceId = server.ws.coreWsBinding?.deviceId;
        if (deviceId && matchesCoreDesktop(id,{...target,deviceId}))
            catalogs.set(deviceId,catalogs.has(deviceId) ? null : server.toolManifests);
    }
    return catalogs;
}

function getCoreDesktopManifests(target) {
    const connected = [...distributedServers].filter(([id]) => matchesCoreDesktop(id, target));
    return connected.length === 1 ? connected[0][1].toolManifests : undefined;
}

function matchesCoreDesktop(serverId, target) {
    const socket = distributedServers.get(serverId)?.ws;
    const binding = socket?.coreWsBinding;
    return Boolean(target?.deviceId && binding?.channel === 'distributed' &&
        binding.deviceId === target.deviceId && binding.storageId === target.storageId &&
        binding.workspace === target.workspace && socket.readyState === WebSocket.OPEN && checkCoreSocket(socket));
}

function getDistributedServerSnapshot() {
    return Array.from(distributedServers.entries()).map(([serverId, serverInfo]) => {
        const ipInfo = distributedServerIPs.get(serverId) || {};
        const localIPs = Array.isArray(ipInfo.localIPs)
            ? ipInfo.localIPs
            : (Array.isArray(serverInfo.ips?.localIPs) ? serverInfo.ips.localIPs : []);

        return {
            serverId,
            clientId: serverInfo.ws?.clientId || null,
            serverName: serverInfo.serverName || ipInfo.serverName || serverId,
            localIPs,
            publicIP: ipInfo.publicIP ?? serverInfo.ips?.publicIP ?? null,
            tools: Array.isArray(serverInfo.tools) ? [...serverInfo.tools] : [],
            capabilities: { ...(serverInfo.capabilities || {}) },
            connected: serverInfo.ws?.readyState === WebSocket.OPEN,
            connectedAt: serverInfo.connectedAt || null,
            lastSeenAt: serverInfo.lastSeenAt || null
        };
    });
}

function formatDistributedServerListForPrompt() {
    const servers = getDistributedServerSnapshot()
        .filter(server => server.connected)
        .sort((a, b) => String(a.serverName).localeCompare(String(b.serverName), 'zh-CN'));

    if (servers.length === 0) {
        return [
            '[VCP Distributed Server List]',
            '当前没有已连接的 VCP 分布式服务器。'
        ].join('\n');
    }

    const lines = [
        '[VCP Distributed Server List]',
        `当前已连接 ${servers.length} 个 VCP 分布式服务器。`,
        '说明：serverId 可用于精确定位分布式节点；serverName、platform 和 arch 由节点上报，IP 来自最近一次上报。终端命令必须与目标平台和工具实际使用的 Shell 匹配。'
    ];

    for (const server of servers) {
        lines.push(
            [
                `- serverName: ${server.serverName}`,
                `  serverId: ${server.serverId}`,
                `  clientId: ${server.clientId || 'unknown'}`,
                `  publicIP: ${server.publicIP || 'N/A'}`,
                `  localIPs: ${server.localIPs.length > 0 ? server.localIPs.join(', ') : 'N/A'}`,
                `  connectedAt: ${server.connectedAt || 'unknown'}`,
                `  platform: ${['darwin', 'linux', 'win32'].includes(server.capabilities.platform) ? server.capabilities.platform : 'unknown'}`,
                `  arch: ${['arm64', 'x64', 'ia32', 'arm'].includes(server.capabilities.arch) ? server.capabilities.arch : 'unknown'}`,
                `  lastSeenAt: ${server.lastSeenAt || 'unknown'}`
            ].join('\n')
        );
    }

    return lines.join('\n');
}

// 新增：专门广播给管理面板
function broadcastToAdminPanel(data) {
    if (!wssInstance) return;
    const serializedFrame = serializeOutboundFrame(data);
    const messageString = serializedFrame.frame;
    
    adminPanelClients.forEach(clientWs => {
        if (clientWs.readyState === WebSocket.OPEN) {
            clientWs.send(messageString);
        }
    });
    console.log(`[WebSocketServer] Broadcasted to ${adminPanelClients.size} Admin Panel clients.`);
    if (serverConfig.debugMode) {
        writeSerializedFrameLog(
            serializedFrame,
            frame => `Broadcasted to Admin Panel: ${frame.substring(0, 200)}...`
        );
    }
}

module.exports = {
    initialize,
    beginDrain,
    setPluginManager,
    broadcast,
    broadcastVCPInfo, // 导出新的广播函数
    broadcastToAdminPanel, // 导出给管理面板的广播函数
    sendCoreUserNotification,
    sendMessageToClient,
    executeDistributedTool,
    bindDistributedTool,
    handleDistributedServerMessage,
    findServerByIp,
    findServersByReportedIp,
    findServersByConnectionIp,
    getDistributedServerSnapshot,
    coreDesktopStatus,
    getCoreDesktopCatalogs,
    getCoreDesktopManifests,
    matchesCoreDesktop,
    formatDistributedServerListForPrompt,
    shutdown,
    // 暴露给 PluginManager,在审核响应到达时清除对应缓存
    cancelVcpLogApprovalCache: (requestId) => vcpLogReplayManager.cancelApprovalCache(requestId),
    getVcpLogReplayStats: () => vcpLogReplayManager.getStats(),
    // Narrow test hooks for deterministic lifecycle tests; not used by production callers.
    __testing: {
        distributedServers,
        adminPanelClients,
        pendingToolRequests,
        sendCancelToolIfSupported,
        rejectPendingToolRequestsForServer
    }
};
