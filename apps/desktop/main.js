require('./modules/services/trustedConversation/credentialVault.cjs').captureFromEnvironment();
const quitAdmission = require('./modules/services/quitAdmission.cjs');
const { prepareProjectForgeQuit, cancelProjectForgeQuit } = require('./modules/ipc/projectForgeCloseGuard');
// main.js - Electron 主窗口

const { recordFatal, withDeadline, unwindStartup, exitFailedStartup } = require('./modules/bootstrap/startup-failure.cjs');
if (process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID && process.env.VCPCHAT_STATE_DIR) {
    process.on('uncaughtExceptionMonitor', recordFatal);
}
// --- 核心流式守卫：挂载 stdout 与 stderr 的 EPIPE 错误静默吸收守卫 ---
['stdout', 'stderr'].forEach((streamName) => {
    if (process[streamName] && typeof process[streamName].on === 'function') {
        process[streamName].on('error', (err) => {
            if (err.code === 'EPIPE') return;
        });
    }
});

// 启动标记：每个启动阶段相对进程启动的毫秒时刻，不管有没有外部启动器都记；lifecycle:get-main-snapshot.launch 带出
const { createLaunchMarks } = require('./modules/launchMarks');
const launchMarks = createLaunchMarks({ processStartedAt: Date.now() - Math.round(process.uptime() * 1000) });

function reportLauncherProgress(stage, progress, message) {
    launchMarks.mark(stage);
    if (process.env.VCP_LAUNCHER_PROTOCOL !== '1') return;
    const payload = JSON.stringify({ stage, progress, message });
    process.stdout.write(`VCP_STARTUP:${payload}\n`);
}

reportLauncherProgress('process-started', 0.08, 'VChat 进程已启动');

// --- 模块加载性能诊断 ---
const originalRequire = require;
require = function (id) {
    const start = Date.now();
    const result = originalRequire(id);
    const duration = Date.now() - start;
    if (duration > 50) { // 只显示超过 50ms 的模块
        console.log(`⏱️ require('${id}') took ${duration}ms`);
    }
    return result;
};

const { app, BrowserWindow, webContents, ipcMain, nativeTheme, globalShortcut, screen, clipboard, shell, dialog, protocol, Tray, Menu, Notification, powerMonitor, session } = require('electron'); // Added screen, clipboard, and shell
const { registerChartEmbedScheme, installChartEmbedProtocol } = require('./modules/services/chartEmbedProtocol');
registerChartEmbedScheme(protocol);
// 文坊中原位打开的网页（scriptorium-page:// 协议），须在 app ready 之前登记。
const scriptoriumPages = require('./modules/scriptorium/webPages');
protocol.registerSchemesAsPrivileged([scriptoriumPages.PRIVILEGE]);

// 不再对整个应用关闭 Chromium 的后台节流（background-timer-throttling / renderer-backgrounding /
// backgrounding-occluded-windows）和挂起监视器：那组开关让所有窗口、所有 <webview> 和 GPU 进程在后台
// 也全速运转，并且让卡死的渲染进程再也不会被发现。流式回复在隐藏页面里的推进由
// modules/renderer/streamManager.js 自己处理（隐藏时走定时器并整段排空，重新可见时切回 rAF）。
const path = require('path');
const crypto = require('crypto');
const fs = require('fs-extra'); // Using fs-extra for convenience
const os = require('os');
const { stopOwnedChild } = require('./modules/services/stopOwnedChild.cjs');
const { spawn } = require('child_process'); // For executing local python
const { Worker } = require('worker_threads');
const bootstrapLaunchProtocol = require('./modules/bootstrap/launch-protocol');
const fileManager = require('./modules/fileManager'); // Import the new file manager
const groupChat = require('./Groupmodules/groupchat'); // Import the group chat module
const windowHandlers = require('./modules/ipc/windowHandlers'); // Import window IPC handlers
const settingsHandlers = require('./modules/ipc/settingsHandlers'); // Import settings IPC handlers
const suveiHumanAuthorizationHandlers = require('./modules/ipc/suveiHumanAuthorizationHandlers'); // SUVEI Human Owner authority
const fileDialogHandlers = require('./modules/ipc/fileDialogHandlers'); // Import file dialog handlers
const deepWikiHandlers = require('./modules/ipc/deepWikiHandlers'); // Ask Nova DeepWiki MCP handlers
const { getAgentConfigById, ...agentHandlers } = require('./modules/ipc/agentHandlers'); // Import agent handlers
const regexHandlers = require('./modules/ipc/regexHandlers'); // Import regex handlers
const chatHandlers = require('./modules/ipc/chatHandlers'); // Import chat handlers
const { createDiagnosticsExporter } = require('./modules/diagnosticsSnapshot'); // 一次性诊断导出（进程指标 + 窗口状态 + 生命周期快照）
const groupChatHandlers = require('./modules/ipc/groupChatHandlers'); // Import group chat handlers
const sovitsHandlers = require('./modules/ipc/sovitsHandlers'); // Import SovitsTTS IPC handlers
const promptHandlers = require('./modules/ipc/promptHandlers'); // Import prompt handlers
const notesHandlers = require('./modules/ipc/notesHandlers'); // Import notes handlers
const workspaceHandlers = require('./modules/ipc/workspaceHandlers'); // 工作区索引与实时引用
const projectForgeHandlers = require('./modules/ipc/projectForgeHandlers'); // ProjectForge 施工图 GUI（只读 + 署名回退）
const { createSidePaneSenderGuard, guardIpcMain } = require('./modules/ipc/sidePaneIpcPolicy'); // 侧栏相关 IPC 的调用方窗口策略
const gitHandlers = require('./modules/ipc/gitHandlers'); // ProjectForge Git 源代码管理侧栏
const sourceHandlers = require('./modules/ipc/sourceHandlers'); // ProjectForge 源码浏览 / 轻量编辑侧栏
// 侧栏终端、调用轨迹、旁聊的 IPC 由领域激活器按需加载（见下方 domainActivator.register），这里不预先 require
const browserHandlers = require('./modules/ipc/browserHandlers'); // 侧栏浏览器（<webview> 的安全围栏）
const { createApplicationSenderGuard, protectApplicationNavigation } = require('./modules/ipc/applicationSender');
const { createDomainActivator, channelsForDomain } = require('./modules/ipc/domainActivator');
const { describeApis } = require('./preloads/core/registry');
const { configureSharedRecorder } = require('./modules/modelTrajectory');
const { configureAgentMood, getAgentMoodStore } = require('./modules/agentMood');
const domainActivator = createDomainActivator({ ipcMain });
// 主进程推送按窗口订阅：只发给订阅了某个主题的窗口（V工程窗口、主窗口的状态面板和侧栏）
const { createStateSubscriptions } = require('./modules/ipc/stateSubscriptions');
const stateSubscriptions = createStateSubscriptions();
const assistantHandlers = require('./modules/ipc/assistantHandlers'); // Import assistant handlers
const musicHandlers = require('./modules/ipc/musicHandlers'); // Import music handlers
const diceHandlers = require('./modules/ipc/diceHandlers'); // Import dice handlers
const themeHandlers = require('./modules/ipc/themeHandlers'); // Import theme handlers
const emoticonHandlers = require('./modules/ipc/emoticonHandlers'); // Import emoticon handlers
const forumHandlers = require('./modules/ipc/forumHandlers'); // Import forum handlers
const memoHandlers = require('./modules/ipc/memoHandlers'); // Import memo handlers
const ragHandlers = require('./modules/ipc/ragHandlers'); // Import RAG handlers
const translatorHandlers = require('./modules/ipc/translatorHandlers'); // Import translator handlers
const voiceHandlers = require('./modules/ipc/voiceHandlers'); // Import voice chat handlers
const localSttHandlers = require('./modules/ipc/localSttHandlers'); // 本地 SenseVoice 语音识别
const { hostHooks } = require('./modules/hostHooks'); // 可选功能的挂钩点
const { createAppFeatures } = require('./modules/appFeatures'); // 应用功能模块（modules/*/feature.json）
// speechRecognizer is now lazy-loaded
const canvasHandlers = require('./modules/ipc/canvasHandlers'); // Import canvas handlers
const chartHandlers = require('./modules/ipc/chartHandlers'); // Agent 图表工作台与持久化服务
const desktopHandlers = require('./modules/ipc/desktopHandlers'); // Import VCPdesktop handlers
const desktopRemoteHandlers = require('./modules/ipc/desktopRemoteHandlers'); // Import desktop remote control handlers
const tavernHandlers = require('./modules/ipc/tavernHandlers'); // Import VCPChatTarven (advanced reply) handlers
const { ScriptoriumAgentControlService } = require('./modules/services/scriptoriumAgentControlService');
const { GlobalJevService } = require('./modules/services/globalJevService');
// docxHandlers 依赖链较重（mammoth/cheerio/marked/jszip 等），冷启动不加载。
// 仅在首次真正使用文坊时（IPC 打开、V 桌面图标、Agent 调用）按需加载。
const windowService = require('./modules/services/windowService');
const WINDOW_APP_IDS = require('./modules/services/windowAppIds');
let docxHandlersModule = null;
let docxHandlersLoadPromise = null;
let docxHandlersInitializeOptions = null;
let docxOpenBootstrapRegistered = false;

function loadDocxHandlers() {
    if (docxHandlersModule) return Promise.resolve(docxHandlersModule);
    if (docxHandlersLoadPromise) return docxHandlersLoadPromise;
    if (!docxHandlersInitializeOptions) {
        return Promise.reject(new Error('[Main] docxHandlers 尚未配置。'));
    }

    docxHandlersLoadPromise = new Promise((resolve, reject) => {
        // 将同步 CommonJS 模块解析移出当前初始化调用栈，避免阻塞主窗口创建。
        setImmediate(() => {
            try {
                // 初始化真实模块前移除临时打开桥接，避免重复注册同名 IPC。
                if (docxOpenBootstrapRegistered) {
                    ipcMain.removeHandler('open-docx-window');
                    docxOpenBootstrapRegistered = false;
                }
                const handlers = require('./modules/ipc/docxHandlers');
                handlers.initialize(docxHandlersInitializeOptions);
                docxHandlersModule = handlers;
                console.log('[Main] docxHandlers loaded asynchronously.');
                resolve(handlers);
            } catch (error) {
                // 允许后续按需调用重试，同时恢复临时打开入口。
                docxHandlersLoadPromise = null;
                registerDocxOpenBootstrap();
                console.error('[Main] Failed to load docxHandlers:', error);
                reject(error);
            }
        });
    });
    return docxHandlersLoadPromise;
}

function registerDocxOpenBootstrap() {
    if (docxOpenBootstrapRegistered || docxHandlersModule) return;
    ipcMain.handle('open-docx-window', async (_event, options = {}) => {
        const handlers = await loadDocxHandlers();
        const win = await handlers.openDocxWindow(options);
        return { success: true, windowId: win.id };
    });
    docxOpenBootstrapRegistered = true;
}

function configureDocxHandlers(options) {
    docxHandlersInitializeOptions = options;
    registerDocxOpenBootstrap();
    // V 桌面等入口通过 windowService 打开文坊，不经过 open-docx-window IPC。
    // 预先登记轻量占位；真实模块 initialize() 时会以同一 appId 覆盖 open/getWindow。
    windowService.register(WINDOW_APP_IDS.DOCX, {
        owner: 'main:docx-lazy',
        getWindow: () => docxHandlersModule?.getDocxWindow() || null,
        open: async (openOptions = {}) => {
            const handlers = await loadDocxHandlers();
            return handlers.openDocxWindow(openOptions);
        },
        readyTimeoutMs: 20000,
    });
}

// 提供稳定对象给控制服务；异步方法在真实模块就绪前自动等待。
const docxHandlers = {
    openDocxWindow: (...args) =>
        loadDocxHandlers().then((handlers) => handlers.openDocxWindow(...args)),
    requestAgentOperation: (...args) =>
        loadDocxHandlers().then((handlers) => handlers.requestAgentOperation(...args)),
    writeProjectArtifact: (...args) =>
        loadDocxHandlers().then((handlers) => handlers.writeProjectArtifact(...args)),
    getSystemFonts: (...args) =>
        loadDocxHandlers().then((handlers) => handlers.getSystemFonts(...args)),
    getDocxWindow: () => docxHandlersModule?.getDocxWindow() || null,
};
const loomManagerModule = require('./modules/loom/VCPLoomManager');
const { PRELOAD_ROLES, resolveProjectPreload } = require('./modules/services/preloadPaths');
const { createEmbeddedAppSessionManager } = require('./modules/services/embeddedAppSessionManager');
const { SenderTaskRegistry } = require('./modules/services/senderTaskRegistry');
const { ChatDataServiceFacade } = require('./modules/services/chatDataService');
const { createHistoryWatcherLeaseManager } = require('./modules/services/historyWatcherLeaseManager');
const { HistoryMutationQueue } = require('./modules/services/historyMutationQueue');
const { PluginAgentOperationService } = require('./modules/services/pluginAgentOperationService');
// chokidar is now lazy-loaded

// --- Selected History notification owner ---
let embeddedAppSessions = null;
let embeddedAppTasks = null;
const { createHistoryFileWatcher } = require('./modules/services/historyFileWatcher');
const fileWatcher = createHistoryFileWatcher();

const historyWatcherLeases = createHistoryWatcherLeaseManager({
    startWatching: ({ filePath, callback }) => fileWatcher.watchFile(filePath, callback),
    stopWatching: () => fileWatcher.stopWatching()
});
const historyWatcherSenderOwners = new WeakMap();
let historyWatcherSenderSequence = 0;

function getHistoryWatcherOwner(sender) {
    const existing = historyWatcherSenderOwners.get(sender);
    if (existing) return existing;
    // Electron may reuse numeric WebContents IDs. Include a main-process
    // generation so a late destroyed event cannot revoke a newer renderer.
    const ownerId = `${sender.id}:${++historyWatcherSenderSequence}`;
    historyWatcherSenderOwners.set(sender, ownerId);
    sender.once('destroyed', () => {
        void historyWatcherLeases.revoke(ownerId).catch((error) => {
            console.warn('[FileWatcher] Failed to release destroyed renderer lease:', error);
        });
    });
    return ownerId;
}
// --- Configuration Paths ---
const PROJECT_ROOT = __dirname; // __dirname is the directory of main.js
const isolatedAppDataRoot = require('./modules/bootstrap/mac-profile.cjs').resolveDesktopProfile({ app });
const macDailyProfile = Boolean(isolatedAppDataRoot && !process.env.VCPCHAT_APP_DATA_DIR?.trim());
if (macDailyProfile) {
    process.env.VCPCHAT_APP_DATA_DIR = isolatedAppDataRoot;
}
if (isolatedAppDataRoot || app.isPackaged) {
    const profile = isolatedAppDataRoot ? path.resolve(isolatedAppDataRoot) : app.getPath('userData');
    // Chromium may fail to acquire a lock on a file and report a duplicate
    // instance. Check the Profile before handing it to Electron.
    const existingProfile = fs.statSync(profile, { throwIfNoEntry: false });
    if (existingProfile && !existingProfile.isDirectory()) {
        throw Object.assign(Error(`Profile is not a directory: ${profile}`), { code: 'ENOTDIR' });
    }
    fs.mkdirSync(profile, { recursive: true });
    fs.accessSync(profile, fs.constants.W_OK);
    if (isolatedAppDataRoot) app.setPath('userData', profile);
}
// A standalone package can be mounted read-only.
const useUserDataDirectory = isolatedAppDataRoot || app.isPackaged;
const APP_DATA_ROOT_IN_PROJECT = useUserDataDirectory ? app.getPath('userData') : path.join(PROJECT_ROOT, 'AppData');
const nativePlugins = require('./VCPDistributedServer/pluginState.cjs');
const pluginProfile = app.isPackaged || isolatedAppDataRoot ? app.getPath('userData') : undefined;
nativePlugins.bindPackagedProfile(pluginProfile);
const distributedPluginState = nativePlugins.createPluginState({ profileRoot: pluginProfile });
// Keep the native draft scope; attest its profile binding before the bundled preload exposes APIs.
const composerScopeBinding = Object.freeze({
    scope: process.env.VCPCHAT_COMPOSER_SCOPE_ID || 'profile',
    profile: crypto.createHash('sha256').update(APP_DATA_ROOT_IN_PROJECT).digest('hex'),
});
ipcMain.on('native-sync:composer-scope', event => {
    const contents = mainWindow?.webContents;
    event.returnValue = contents && event.sender === contents && event.senderFrame === contents.mainFrame
        ? composerScopeBinding : null;
});
// 应用功能模块：停用的不加载；它们声明的自定义协议必须在 app ready 之前登记
const appFeatures = createAppFeatures({
    projectRoot: PROJECT_ROOT, appDataRoot: APP_DATA_ROOT_IN_PROJECT,
    bundledFeatureFolders: ['nativeSyncDesktopRuntime'],
});
appFeatures.registerSchemes(protocol);
appFeatures.installIpc(ipcMain);
const NATIVE_SPLASH_READY_FILE = app.isPackaged
    ? path.join(APP_DATA_ROOT_IN_PROJECT, '.vcp_ready')
    : path.join(__dirname, '.vcp_ready');

const AGENT_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'Agents');
const USER_DATA_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'UserData'); // For chat histories and attachments
const SETTINGS_FILE = path.join(APP_DATA_ROOT_IN_PROJECT, 'settings.json');
// Which GPU a two-GPU laptop renders with. Chromium picks the integrated one
// by default and the choice is made once, before the app is ready, so it is a
// start-up setting: "gpuPreference" in settings.json ("high-performance",
// "low-power" or absent), or VCPCHAT_GPU_PREFERENCE for one run.
try {
    let gpuPreference = process.env.VCPCHAT_GPU_PREFERENCE?.trim();
    if (!gpuPreference && require('fs').existsSync(SETTINGS_FILE)) {
        gpuPreference = JSON.parse(require('fs').readFileSync(SETTINGS_FILE, 'utf8')).gpuPreference;
    }
    if (gpuPreference === 'high-performance') app.commandLine.appendSwitch('force_high_performance_gpu');
    else if (gpuPreference === 'low-power') app.commandLine.appendSwitch('force_low_power_gpu');
} catch (error) {
    console.warn('[Main] GPU preference not applied:', error.message);
}
const TERMINAL_EXECUTOR_PATHS = ['PowerShellExecutor', 'PTYShellExecutor'].map(name =>
    path.join(PROJECT_ROOT, 'VCPDistributedServer', 'Plugin', name, `${name}.js`));
const USER_AVATAR_FILE = path.join(USER_DATA_DIR, 'user_avatar.png'); // Standardized user avatar file
const MUSIC_PLAYLIST_FILE = path.join(APP_DATA_ROOT_IN_PROJECT, 'songlist.json');
const MUSIC_COVER_CACHE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'MusicCoverCache');
const NETWORK_NOTES_CACHE_FILE = path.join(APP_DATA_ROOT_IN_PROJECT, 'network-notes-cache.json'); // Cache for network notes
const WALLPAPER_THUMBNAIL_CACHE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'WallpaperThumbnailCache');
const RESAMPLE_CACHE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'ResampleCache');
const CANVAS_CACHE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'canvas'); // Canvas cache directory

// Define a specific agent ID for notes attachments
const NOTES_AGENT_ID = 'notes_attachments_agent';

let audioEngineReady = false;
let audioEngineProcess = null; // To hold the python audio engine process
let mainWindow;
const isolatedRepair = (process.platform === 'linux' || (process.platform==='win32' && process.env.VCPCHAT_R3_ISOLATED==='1')) && process.env.VCPCHAT_REPAIR11 === '1';
const cloud = require('./modules/bootstrap/mac-cloud.cjs').active;
const isolatedR3 = Boolean(cloud) || (isolatedRepair && Boolean(isolatedAppDataRoot) && process.env.VCPCHAT_R3_ISOLATED === '1');
const audioEnginePort = isolatedR3 ? '63779' : isolatedRepair ? '63989' : '63789';
let closeChoiceOpen = false;
let keepCore = false;
if (isolatedRepair) {
    // The private launcher never signals a PID or talks to another profile.
    const command = path.join(APP_DATA_ROOT_IN_PROJECT, '.launcher-request');
    const consume = () => {
        try {
            const action = fs.readFileSync(command,'utf8');
            fs.unlinkSync(command);
            if (action === 'quit') { keepCore = false; app.isQuitting = true; app.quit(); }
            if (action === 'focus' && mainWindow && !mainWindow.isDestroyed()) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.show(); mainWindow.focus();
            }
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('[R1.1] Launcher request unavailable', error.code);
        }
    };
    app.whenReady().then(() => {
        const watch = fs.watch(APP_DATA_ROOT_IN_PROJECT, {persistent:false}, (_,name) => {
            if (name === '.launcher-request') consume();
        });
        app.once('will-quit', () => watch.close());
        consume();
    });
}
let tray = null;
let vcpLogWebSocket;
let nativeConnections = null;
let macTrayStatus = null;
let openChildWindows = [];
let scholarAgent = null;
let distributedServer = null; // To hold the distributed server instance
let distributedServerStartPromise = null;
let chatDataService = null; // Optional VCP-CDS shadow service.
let chatDataServiceStartPromise = null;
let historyMutationQueue = null;
let nativeSyncLifecycle = null;
// The profile selects the Core even before its session can authenticate.
async function getCoreAccess() {
    if (nativeSyncLifecycle?.getNativeWsAccess) return nativeSyncLifecycle.getNativeWsAccess();
    const metadata = await require('./modules/nativeSyncDesktopRuntime').readConnectionMetadata(APP_DATA_ROOT_IN_PROJECT);
    return metadata?.origin ? { origin: metadata.origin, version: 0, authenticated: false,
        error: 'CORE_REMOTE_PAIR_REQUIRED' } : null;
}
let startupTeardownStarted = false;
let topicAdmissionHost = null;
let topicConversationResolver = null;
let historyAuthority = null;
let pluginAgentOperationService = null;
let chartService = null;
let gameService = null;
let appSettingsManager = null;
let globalJevService = null;
let loomManager = null;
let scriptoriumAgentControl = null;
let networkNotesTreeCache = null; // In-memory cache for the network notes
let cachedModels = []; // Cache for models fetched from VCP server
const NOTES_MODULE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'Notemodules');
const isRagObserverOnlyMode = process.argv.includes('--rag-observer-only');
const isAutoOpenDesktop = process.argv.includes('--desktop-only');
let audioEngineStopPromise = null;
let isAudioEngineStopping = false;
let appQuitCleanupPromise = null;
let isFinalizingQuit = false;
let quitCleanupSettled = false;
const MAIN_RENDERER_CRASH_WINDOW_MS = 60_000;
const MAIN_RENDERER_STABLE_RESET_MS = 30_000;
const MAIN_RENDERER_MAX_RECOVERIES = 3;
let mainRendererCrashTimes = [];
let mainRendererRecoveryTimer = null;
let mainRendererStableTimer = null;
let mainRendererFailurePromptOpen = false;
const managedBootstrapOperationId = process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID?.trim() || null;
const managedBootstrapStateRoot = process.env.VCPCHAT_STATE_DIR?.trim() || null;
const nativeLauncherProgressEnabled = process.env.VCP_LAUNCHER_PROTOCOL === '1';
let startupFinished = false;
let macUpdateVerified = false;
let startupQuitRequested = false;
let startupFailurePromise = null;
const startupCleanups = [];

function onStartupCleanup(label, stop, timeoutMs = 5000) {
    startupCleanups.push({ label, stop, timeoutMs });
}

function failStartup(error) {
    if (startupFailurePromise) return startupFailurePromise;
    isFinalizingQuit = true;
    app.isQuitting = true;
    startupTeardownStarted = true;
    if (error?.code === 'STARTUP_LIFECYCLE_TIMEOUT') {
        console.warn('[Main] Startup phase timings (ms)', JSON.stringify(launchMarks.summary()));
    }
    console.error('[Main] Desktop startup failed:', error);
    recordFatal(error, 'desktop-startup');
    startupFailurePromise = Promise.resolve().then(async () => {
        // Close admission before any asynchronous stop. Keep the instance
        // lock until every teardown step has been attempted.
        try { quitAdmission.begin(); }
        catch (cleanupError) { console.error('[Main] Could not close startup admission:', cleanupError); }
        await unwindStartup(startupCleanups);
        await exitFailedStartup(app);
    });
    return startupFailurePromise;
}

let splashMarkerTimer = null;
const splashMarkerOwner = crypto.randomUUID();
function publishNativeSplashReady() {
    try { fs.writeFileSync(NATIVE_SPLASH_READY_FILE, splashMarkerOwner, { flag: 'wx' }); }
    catch (error) {
        if (error.code !== 'EEXIST' || !fs.lstatSync(NATIVE_SPLASH_READY_FILE).isFile()) throw error;
        if (fs.readFileSync(NATIVE_SPLASH_READY_FILE, 'utf8') !== splashMarkerOwner) return;
    }
    clearTimeout(splashMarkerTimer);
    splashMarkerTimer = setTimeout(removeNativeSplashReady, 3000);
}

function removeNativeSplashReady() {
    if (!splashMarkerTimer) return;
    clearTimeout(splashMarkerTimer);
    splashMarkerTimer = null;
    try {
        if (fs.readFileSync(NATIVE_SPLASH_READY_FILE, 'utf8') === splashMarkerOwner) {
            fs.unlinkSync(NATIVE_SPLASH_READY_FILE);
        }
    }
    catch (error) {
        if (error.code !== 'ENOENT') console.warn('[Main] Could not remove splash marker:', error);
    }
}

function finishStartup(checks) {
    // A quit request can arrive while the renderer is consuming startup IPC.
    // Keep the ordinary busy/ProjectForge guard and the normal shutdown queue.
    if (startupQuitRequested) {
        startupFinished = true;
        startupCleanups.length = 0;
        console.info('[Main] Startup cancelled by quit request');
        void quitAdmission.whenIdle().then(() => app.quit());
        return false;
    }
    if (managedBootstrapOperationId) {
        bootstrapLaunchProtocol.writeReadyRecord({
            stateRoot: managedBootstrapStateRoot,
            operationId: managedBootstrapOperationId,
            buildId: process.env.VCPCHAT_BUILD_ID?.trim() || null,
            checks: macUpdateVerified ? { ...checks, ...macUpdateVerified, macUpdate: 'ready' } : checks,
        });
    } else if (!isRagObserverOnlyMode && !isAutoOpenDesktop) {
        publishNativeSplashReady();
    }
    // Publication is the last fallible startup operation. Optional connections
    // begin after commit so offline Core/plug-ins cannot strand the desktop.
    startupFinished = true;
    startupCleanups.length = 0;
    if (nativeLauncherProgressEnabled) reportLauncherProgress('renderer-ready', 1, '准备完成');
    return true;
}

async function loadStartupSurface({ window, load, waitForMainRenderer = false }) {
    const { webContents: contents } = window;
    const ready = Promise.withResolvers();
    const failed = Promise.withResolvers();
    const showing = new AbortController();
    const rendererReady = event => {
        if (event.sender === contents && event.senderFrame === contents.mainFrame) ready.resolve();
    };
    const gone = (_event, details) => failed.reject(Error(`Startup renderer exited (${details.reason})`));
    const preloadError = (_event, _preloadPath, error) => failed.reject(error);
    const closed = () => failed.reject(Error('Startup window closed before Ready'));
    contents.on('render-process-gone', gone);
    contents.on('preload-error', preloadError);
    window.once('closed', closed);
    if (waitForMainRenderer) ipcMain.on('lifecycle:renderer-ready', rendererReady);
    async function loadAndShow() {
        await load();
        if (waitForMainRenderer) await ready.promise;
        // Native window visibility can lag a show request, especially when
        // restoring a packaged Windows window. Wait inside the same budget.
        const { setTimeout: delay } = require('node:timers/promises');
        while (!showing.signal.aborted) {
            if (window.isDestroyed()) throw Error('Startup window destroyed before Ready');
            if (window.isMinimized()) window.restore();
            if (!window.isVisible()) window.show();
            window.focus();
            if (window.isVisible() && !window.isMinimized()) return;
            window.moveTop();
            await delay(100, undefined, { signal: showing.signal });
        }
    }
    try {
        await withDeadline(() => Promise.race([failed.promise, loadAndShow()]), 20_000, 'Desktop renderer readiness');
    } finally {
        showing.abort();
        ipcMain.off('lifecycle:renderer-ready', rendererReady);
        contents.off('render-process-gone', gone);
        contents.off('preload-error', preloadError);
        window.off('closed', closed);
    }
}

function clearMainRendererRecoveryTimers() {
    if (mainRendererRecoveryTimer) clearTimeout(mainRendererRecoveryTimer);
    if (mainRendererStableTimer) clearTimeout(mainRendererStableTimer);
    mainRendererRecoveryTimer = null;
    mainRendererStableTimer = null;
}

function markMainRendererStable() {
    if (!startupFinished) return;
    if (mainRendererStableTimer) clearTimeout(mainRendererStableTimer);
    mainRendererStableTimer = setTimeout(() => {
        mainRendererCrashTimes = [];
        mainRendererStableTimer = null;
    }, MAIN_RENDERER_STABLE_RESET_MS);
}

async function showMainRendererFailurePrompt(details) {
    if (mainRendererFailurePromptOpen || isFinalizingQuit || app.isQuitting) return;
    mainRendererFailurePromptOpen = true;
    try {
        const options = {
            type: 'error',
            title: 'VCPChat 界面连续崩溃',
            message: '主界面在短时间内多次异常退出，已停止自动恢复以避免崩溃循环。',
            detail: details?.reason ? `最后一次退出原因：${details.reason}` : '',
            buttons: ['重试一次', '退出应用'],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
        };
        const result = mainWindow && !mainWindow.isDestroyed()
            ? await dialog.showMessageBox(mainWindow, options)
            : await dialog.showMessageBox(options);
        if (result.response === 0 && mainWindow && !mainWindow.isDestroyed()) {
            mainRendererCrashTimes = [];
            scheduleMainRendererRecovery({ reason: 'manual-retry' });
        } else {
            app.quit();
        }
    } finally {
        mainRendererFailurePromptOpen = false;
    }
}

function scheduleMainRendererRecovery(details = {}) {
    if (isFinalizingQuit || app.isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    if (mainRendererRecoveryTimer) return;
    const now = Date.now();
    mainRendererCrashTimes = mainRendererCrashTimes.filter(timestamp => now - timestamp < MAIN_RENDERER_CRASH_WINDOW_MS);
    if (mainRendererCrashTimes.length >= MAIN_RENDERER_MAX_RECOVERIES) {
        void showMainRendererFailurePrompt(details);
        return;
    }
    mainRendererCrashTimes.push(now);
    mainRendererRecoveryTimer = setTimeout(() => {
        mainRendererRecoveryTimer = null;
        if (isFinalizingQuit || app.isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
        console.warn(`[Main] Recovering main renderer (${mainRendererCrashTimes.length}/${MAIN_RENDERER_MAX_RECOVERIES}) after ${details.reason || 'unknown failure'}.`);
        mainWindow.loadFile('main.html').catch(error => {
            console.error('[Main] Failed to recover main renderer:', error);
            scheduleMainRendererRecovery({ reason: 'reload-failed' });
        });
    }, 250);
}

function startDistributedServerAfterRenderer() {
    if (distributedServerStartPromise || isFinalizingQuit || app.isQuitting) return distributedServerStartPromise;
    if (!nativeConnections) return null;
    distributedServerStartPromise = require('./modules/services/restorePairedChannels.cjs')
        .restorePairedChannels(appSettingsManager, () => nativeSyncLifecycle?.getNativeWsAccess())
        .catch(() => console.warn('[Main] Saved connection settings left unchanged'))
        .then(() => nativeConnections.apply()).then(result => {
        if (!result.success) console.warn('[Main] Native connections:', result.code);
        return distributedServer;
    });
    return distributedServerStartPromise;
}

function createNativeDistributedServer(settings, onConnectionStatus, coreWsAccess = null, buildId) {
    const DistributedServer = require('./VCPDistributedServer/VCPDistributedServer.js');
    let nativeConversationWebSocket = false;
    try {
        const binding = require('./modules/ipc/nativeConversationHandlers').bindingFromEnvironment();
        nativeConversationWebSocket = !!binding && require('./modules/services/trustedConversation/transport.cjs').validateNativeBinding({binding}).websocket;
    } catch {
        // Optional native configuration must not block ordinary distributed tools.
        console.warn('[Main] Native conversation configuration unavailable; native WS disabled.');
    }
    const profileRoot = app.isPackaged ? app.getPath('userData') : distributedPluginState.profileRoot;
    return new DistributedServer({
        buildId,
        configPath: profileRoot ? path.join(profileRoot, 'VCPDistributedServer', 'config.env') : undefined,
        appDataRoot: profileRoot,
        pluginState: distributedPluginState,
        ...(coreWsAccess && isolatedR3 && {
            currentTheme: () => ({ mode: nativeTheme.themeSource,
                effectiveMode: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' })
        }),
        mainServerUrl: settings.vcpLogUrl,
        onConnectionStatus: status => {
            onConnectionStatus(status);
            if (coreWsAccess && status.state === 'open') {
                // Chart and other desktop resources must be readable before a new Work is submitted.
                historyMutationQueue?.coreClient?.announceResources?.().catch(() => {
                    console.warn('[Main] CORE_RESOURCE_NODE_ANNOUNCE_FAILED');
                });
            }
        },
        coreWsAccess,
        nativeConversationWebSocket,
        nativeSyncRouteId: require('./modules/services/topicSponsorDelivery').nativeSyncRouteId,
        vcpKey: settings.vcpLogKey,
        serverName: 'VCPChat-Desktop-Client-Distributed-Server',
        debugMode: true,
        rendererProcess: mainWindow.webContents,
        handleMusicControl: musicHandlers.handleMusicControl,
        handleDiceControl: diceHandlers.handleDiceControl,
        handleCanvasControl: desktopRemoteHandlers.handleCanvasControl,
        handleFlowlockControl: desktopRemoteHandlers.handleFlowlockControl,
        handleDesktopRemoteControl: desktopRemoteHandlers.handleDesktopRemoteControl,
        chatDataService,
        loomManager,
        scriptoriumAgentControl,
        scholarAgent,
        pluginAgentOperationService,
        chartService,
        gameService,
        // 工作区只读门面：direct 插件据此动态获取写入白名单
        workspaceService: workspaceHandlers.workspaceService,
        coreMemory: require('./modules/services/nativeSync/coreMemory').createCoreMemory(APP_DATA_ROOT_IN_PROJECT, () => historyMutationQueue?.coreClient),
        readCoreContext: input => require('./modules/services/nativeSync/coreContextNode').readCoreContext(input, {
            chartService,
            workspace: workspaceHandlers.workspaceService,
            selection: () => mainWindow?.webContents.executeJavaScript(
                'window.VCPStateChannels?.get("conversation.current")?.get()'
            ),
            canvas: () => require('./modules/ipc/canvasHandlers').handleGetLatestCanvasContent({ activeOnly: true })
        }),
        // 工具调用成功后通知挂钩的功能（例如播报闹钟、新话题）
        onToolResult: (...args) => hostHooks.emit('tools:result', ...args)
    });
}

function toggleDevToolsForWindow(focusedWindow) {
    if (!focusedWindow || focusedWindow.isDestroyed()) return;
    if (loomManager?.toggleDevToolsForWindow(focusedWindow)) return;
    const contents = focusedWindow.webContents;
    if (contents && !contents.isDestroyed()) contents.toggleDevTools();
}

// --- Audio Engine Management ---
// Now uses the Rust native audio engine instead of Python
function startAudioEngine() {
    return new Promise((resolve, reject) => {
        // --- Uniqueness Check ---
        if (audioEngineProcess && !audioEngineProcess.killed) {
            console.log('[Main] Audio Engine process is already running.');
            resolve(); // Already running, so we can consider it "ready"
            return;
        }

        // Use the Rust audio server binary (moved to audio_engine directory)
        const binaryName = process.platform === 'win32' ? 'audio_server.exe' : 'audio_server';
        const platformDirectory = `${process.platform}-${process.arch}`;
        const audioRoot = app.isPackaged
            ? path.join(process.resourcesPath, 'app.asar.unpacked', 'audio_engine')
            : path.join(__dirname, 'audio_engine');
        const platformBinaryPath = path.join(audioRoot, 'bin', platformDirectory, binaryName);
        const legacyBinaryPath = path.join(audioRoot, binaryName);
        const legacyMatchesPlatform = process.platform === 'win32' || (process.platform === 'linux' && process.arch === 'x64');
        const rustBinaryPath = fs.existsSync(platformBinaryPath)
            ? platformBinaryPath
            : legacyMatchesPlatform ? legacyBinaryPath : platformBinaryPath;
        console.log(`[Main] Starting Rust Audio Engine from: ${rustBinaryPath}`);

        // Check if the binary exists
        if (!fs.existsSync(rustBinaryPath)) {
            const errorMsg = `Rust audio engine binary not found at: ${rustBinaryPath}. Please run 'cargo build --release' in rust_audio_engine directory.`;
            console.error(`[Main] ${errorMsg}`);
            reject(new Error(errorMsg));
            return;
        }

        audioEngineStopPromise = null;
        isAudioEngineStopping = false;

        const args = ['--port', audioEnginePort];
        const options = useUserDataDirectory
            ? { env: {
                ...process.env,
                VCP_APP_DATA: APP_DATA_ROOT_IN_PROJECT,
                // The audio service otherwise creates SQLite beside the executable
                // when launched from Contents/MacOS, invalidating the signed app.
                ...(process.platform === 'darwin' && {
                    LOUDNESS_DB_PATH: path.join(APP_DATA_ROOT_IN_PROJECT, 'loudness_cache.db')
                })
            } }
            : undefined;
        audioEngineProcess = spawn(rustBinaryPath, args, options);
        audioEngineReady = false;

        const readyTimeout = setTimeout(() => {
            console.error('[Main] Audio Engine failed to start within 10 seconds.');
            reject(new Error('Audio Engine timed out.'));
        }, 10000); // 10-second timeout (Rust starts faster)

        audioEngineProcess.stdout.on('data', (data) => {
            const output = data.toString().trim();
            console.log(`[AudioEngine STDOUT]: ${output}`);
            // Check for our ready signal from Rust server
            if (!isAudioEngineStopping && output.includes('RUST_AUDIO_ENGINE_READY')) {
                audioEngineReady = true;
                console.log('[Main] Rust Audio Engine is ready.');
                clearTimeout(readyTimeout);
                resolve();
            }
        });

        audioEngineProcess.stderr.on('data', (data) => {
            const logLine = data.toString().trim();
            if (logLine && !logLine.includes('GET /state HTTP/1.1')) {
                const logMethod = isAudioEngineStopping ? console.warn : console.error;
                logMethod(`[AudioEngine STDERR]: ${logLine}`);
            }
        });

        audioEngineProcess.on('close', (code) => {
            console.log(`[Main] Audio Engine process exited with code ${code}`);
            clearTimeout(readyTimeout);
            reject(Error(`Audio Engine exited before Ready (code=${code})`));
            audioEngineReady = false;
            audioEngineProcess = null;
            isAudioEngineStopping = false;
        });

        audioEngineProcess.on('error', (err) => {
            console.error('[Main] Failed to start Audio Engine process.', err);
            clearTimeout(readyTimeout);
            reject(err);
        });
    });
}

async function stopAudioEngine({ startupFailure = false } = {}) {
    if (audioEngineStopPromise) return audioEngineStopPromise;
    const child = audioEngineProcess;
    if (!child) return;

    isAudioEngineStopping = true;
    audioEngineStopPromise = (async () => {
        // Only the healthy normal path can request the fixed-port HTTP
        // shutdown. A failed bind may have left another instance on this port.
        const graceful = !startupFailure && audioEngineReady && child.exitCode === null;
        if (graceful) {
            try {
                await fetch('http://127.0.0.1:' + audioEnginePort + '/shutdown', {
                    method: 'POST',
                    signal: AbortSignal.timeout(2000)
                });
            } catch (error) {
                console.warn('[Main] Audio Engine shutdown request failed:', error.message);
            }
        }
        await stopOwnedChild(child, { graceMs: graceful ? 2000 : 0 });
    })();
    try { await audioEngineStopPromise; }
    finally { audioEngineStopPromise = null; }
}

async function performQuitCleanup() {
    if (appQuitCleanupPromise) {
        return appQuitCleanupPromise;
    }

    appQuitCleanupPromise = (async () => {
        quitAdmission.begin();
        // Busy PF must refuse before history, voice, sockets or other services stop.
        if (distributedServer) {
            await distributedServer.stop({ beforePluginCleanup: () => projectForgeHandlers.cleanupForQuit() });
            distributedServer = null;
        } else {
            await projectForgeHandlers.cleanupForQuit();
        }
        startupTeardownStarted = true;
        nativeSyncLifecycle?.beginShutdown();
        await historyWatcherLeases.dispose();
        await getAgentMoodStore()?.flush().catch(() => {});
        await appFeatures.disposeAll();

        try {
            localSttHandlers.shutdown();
            await voiceHandlers.shutdownVoiceInputEngine();
        } catch (error) {
            console.warn('[Main] Failed to shut down native voice input engine:', error.message || error);
        }

        // Stop new topic work and drain accepted sync projections while the
        // native History authority and its CDS child can still serve the queue.
        await topicAdmissionHost?.dispose?.();
        topicAdmissionHost = null;
        topicConversationResolver = null;
        await nativeSyncLifecycle?.close();
        await historyAuthority?.close();
        if (chatDataService) {
            console.log('[Main] Stopping VCP-CDS...');
            await chatDataService.stop();
            chatDataService = null;
        }

        if (loomManager) {
            console.log('[Main] Stopping VCP Loom...');
            await loomManager.shutdown();
            loomManager = null;
        }

        workspaceHandlers.dispose();
        await historyMutationQueue?.dispose?.();
        historyMutationQueue = null;
        pluginAgentOperationService = null;
        if (chartService) {
            await chartHandlers.shutdown();
            chartService = null;
        }
        await stopAudioEngine();
    })();

    try { return await appQuitCleanupPromise; }
    catch (error) {
        appQuitCleanupPromise = null;
        if (!error.shutdownUnchanged) {
            startupTeardownStarted = true;
            nativeSyncLifecycle?.beginShutdown();
        }
        throw error;
    }
}


// --- Main Window Creation ---

// 一次性诊断导出。exporter 在生命周期快照通道注册时创建（它复用同一份快照），菜单项和 IPC 都走这里。
let diagnosticsExporter = null;
async function exportDiagnosticsSnapshot() {
    if (!diagnosticsExporter) return { success: false, error: '诊断导出尚未就绪。' };
    try {
        return await diagnosticsExporter.exportToFile();
    } catch (error) {
        console.error('[Main] Diagnostics export failed:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

// 主窗口响应性记录：只记状态与时间，不保存任何聊天内容。
const mainWindowResponsiveness = {
    unresponsive: false,
    unresponsiveCount: 0,
    lastUnresponsiveAt: null,
    lastResponsiveAt: null,
    lastSource: null,
};

// 稳定性日志：无响应 / 恢复（按停滞时长分级）、渲染进程退出、子进程退出，写到 userData/diagnostics/stability.log，
// 最近条目随 lifecycle:get-main-snapshot.stability 与诊断导出带出。目录在第一次写入时才解析，不受 userData 改路径顺序影响。
const { createStabilityLog } = require('./modules/stabilityLog');
const stabilityLog = createStabilityLog({
    resolveDirectory: () => path.join(app.getPath('userData'), 'diagnostics'),
});
stabilityLog.note('session-start', { pid: process.pid, version: app.getVersion(), electron: process.versions.electron });
app.on('child-process-gone', (event, details) => {
    stabilityLog.recordChildProcessGone(details);
    if (details?.reason !== 'clean-exit') console.warn('[Main] child-process-gone', details?.type, details?.serviceName || '', details?.reason, details?.exitCode);
});

function recordMainWindowResponsiveness(responsive, source) {
    const at = Date.now();
    mainWindowResponsiveness.lastSource = source;
    if (responsive) {
        if (mainWindowResponsiveness.unresponsive) {
            const stalledMs = mainWindowResponsiveness.lastUnresponsiveAt ? at - mainWindowResponsiveness.lastUnresponsiveAt : null;
            console.warn('[Main] Main window responsive again after ' + (stalledMs ?? '?') + ' ms (' + source + ').');
            stabilityLog.recordResponsive(source);
        }
        mainWindowResponsiveness.unresponsive = false;
        mainWindowResponsiveness.lastResponsiveAt = at;
        return;
    }
    if (!mainWindowResponsiveness.unresponsive) {
        mainWindowResponsiveness.unresponsiveCount += 1;
        mainWindowResponsiveness.lastUnresponsiveAt = at;
        console.warn('[Main] Main window unresponsive (' + source + '); keeping it alive, see lifecycle:get-main-snapshot.mainWindowResponsiveness.');
        stabilityLog.recordUnresponsive(source);
    }
    mainWindowResponsiveness.unresponsive = true;
}

function createWindow({ deferLoad = false } = {}) {
    mainWindow = new BrowserWindow({
        width: 1300,
        height: 800,
        minWidth: 900,
        minHeight: 600,
        frame: false, // 移除原生窗口框架
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
        webPreferences: {
            preload: path.join(__dirname, 'preloads/bundled/dist/chat.cjs'),
            additionalArguments: ['--nativesync-composer-scope=' + encodeURIComponent(JSON.stringify(composerScopeBinding))],
            sandbox: true,
            contextIsolation: true,    // 恢复: 开启上下文隔离
            nodeIntegration: false,  // 恢复: 关闭Node.js集成在渲染进程
            webviewTag: true, // 仅供侧栏浏览器的 <webview>；其创建参数由 browserHandlers.attachToWindow 强制收紧
            // 主窗口沿用 Chromium 默认的后台节流：ipcRenderer 收流式事件不受节流影响，
            // 渲染端的流式帧循环在隐藏时自行改走定时器（见 streamManager.js）。
            spellcheck: true, // Enable spellcheck for input fields
        },
        icon: path.join(__dirname, 'assets', 'icon.png'), // Add an icon
        title: cloud?.title || 'VCP AI 聊天客户端',
        show: false, // Don't show until ready
    });
    browserHandlers.attachToWindow(mainWindow);

    if (!deferLoad) {
        loadMainWindow().catch(error => console.error('[Main] Main window reload failed:', error));
    }

    // 拦截主窗口内的直接导航（防止在应用内打开外部网页）
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (url !== mainWindow.webContents.getURL() && (url.startsWith('http:') || url.startsWith('https:'))) {
            event.preventDefault();
            shell.openExternal(url);
        }
    });

    // 当主窗口关闭时的处理逻辑：
    // 1. macOS 上始终隐藏而非关闭
    // 2. 当桌面窗口存在时，隐藏到托盘而非退出（偷天换日！）
    // 3. 其他情况正常退出
    mainWindow.on('close', async (event) => {
        if (quitCleanupSettled) return;
        // Keep the Linux main window until the guarded application quit succeeds.
        // Auxiliary windows must not turn a close request into an invisible app.
        if (process.platform === 'linux') {
            event.preventDefault();
            if (isolatedR3 && !app.isQuitting) {
                if (closeChoiceOpen || isFinalizingQuit || humanIdentityPromptOpen) return;
                closeChoiceOpen = true;
                try {
                    const { response } = await dialog.showMessageBox(mainWindow, {
                        type: 'question', title: '诺宝 · 隔离实例', message: '关闭聊天后，是否让隔离服务继续工作？',
                        detail: '保持后台时，Core 按已签授权工作。没有可核实的有效后台授权时将停机。桌面工具随窗口退出，电脑休眠时无法推进。可重新打开查看，或用「停止持久隔离版」停机。记录保留，重启会复核授权。',
                        buttons: ['取消', '关闭窗口并保持后台', '停止整个隔离实例'], defaultId: 0, cancelId: 0, noLink: true
                    });
                    if (app.isQuitting || isFinalizingQuit || ![1,2].includes(response)) return;
                    keepCore = response === 1;
                } catch { return; }
                finally { closeChoiceOpen = false; }
            }
            app.isQuitting = true;
            app.quit();
            return;
        }
        if (app.isQuitting) {
            // 应用正在退出，允许关闭
            return;
        }

        // macOS 始终隐藏
        if (process.platform === 'darwin') {
            event.preventDefault();
            mainWindow.hide();
            return;
        }

        // Windows/Linux：如果桌面窗口存在，隐藏到托盘
        const dw = desktopHandlers.getDesktopWindow();
        if (dw && !dw.isDestroyed()) {
            event.preventDefault();
            mainWindow.hide();
            console.log('[Main] Desktop window active — main window hidden to tray instead of closing.');
        }
        // 否则允许正常关闭（触发 closed 事件）
    });

    // This will be triggered when the app is quitting, after the window is closed.
    mainWindow.on('closed', () => {
        // When the main window is closed, we should only quit on non-macOS
        // when there are no remaining windows (e.g. RAG Observer may still be open).
        clearMainRendererRecoveryTimers();
        mainRendererCrashTimes = [];
        mainWindow = null;
        if (process.platform !== 'darwin' && BrowserWindow.getAllWindows().length === 0) {
            app.quit();
        }
    });

    mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
        console.error('[Main] Main window did-fail-load', errorCode, errorDescription, validatedURL);
    });

    mainWindow.webContents.on('did-start-loading', () => {
        embeddedAppSessions?.suspend?.();
    });

    mainWindow.webContents.on('render-process-gone', (event, details) => {
        embeddedAppSessions?.suspend?.();
        if (mainRendererStableTimer) {
            clearTimeout(mainRendererStableTimer);
            mainRendererStableTimer = null;
        }
        console.error('[Main] Main window render-process-gone', details);
        stabilityLog.recordRenderProcessGone('main-window', details);
        if (startupFinished && details?.reason !== 'clean-exit') scheduleMainRendererRecovery(details);
    });

    mainWindow.webContents.on('did-finish-load', markMainRendererStable);

    // 渲染进程被 Chromium 判定无响应时不弹窗、不杀进程，但要记下来：lifecycle:get-main-snapshot 会带出
    // 这份记录，用户反馈"卡住"时可以对照时间点。以前这里连同挂起监视器一起被静默掉了。
    mainWindow.on('unresponsive', () => recordMainWindowResponsiveness(false, 'window'));
    mainWindow.on('responsive', () => recordMainWindowResponsiveness(true, 'window'));
    mainWindow.webContents.on('unresponsive', () => recordMainWindowResponsiveness(false, 'webContents'));
    mainWindow.webContents.on('responsive', () => recordMainWindowResponsiveness(true, 'webContents'));

    // mainWindow.setMenu(null); // 移除应用程序菜单栏 - 注释掉以启用macOS的标准菜单

    // Set theme source to 'system' by default. The renderer will send the saved preference on launch.
    nativeTheme.themeSource = 'system';

    // Listen for window events to notify renderer
    mainWindow.on('maximize', () => {
        if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('window-maximized');
        }
    });
    mainWindow.on('unmaximize', () => {
        if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('window-unmaximized');
        }
    });

    if (cloud) {
        mainWindow.webContents.on('did-finish-load', () => {
            void mainWindow.webContents.executeJavaScript(
                'document.querySelector("#nextUiHomeTab").style.maxWidth = "none";' +
                'document.title = document.querySelector("#nextUiHomeTab span").textContent = ' + JSON.stringify(cloud.title)
            ).catch(() => console.error('[CloudNext] 无法显示隔离标识'));
        });
    }
    mainWindow.on('focus', () => { void trustedApprovalDelivery.foreground(); });

    // Listen for theme changes and notify all relevant windows
}

async function loadMainWindow() {
    const window = mainWindow;
    await window.loadFile('main.html');
    launchMarks.mark('main-window-loaded');
    if (startupFinished && !window.isDestroyed()) window.show();
}

let humanClientIdentity;
let humanIdentityPromptOpen = false;

const { approvalDetails, createTrustedApprovalDelivery } =
    require('./modules/services/trustedConversation/trustedApprovalDelivery.cjs');

function getHumanClientIdentity() {
    humanClientIdentity ??= require('./modules/services/trustedConversation/humanClientIdentity.cjs')
        .createHumanClientIdentity({ root: APP_DATA_ROOT_IN_PROJECT, safeStorage: require('electron').safeStorage });
    return humanClientIdentity;
}

const localSignerBinding = isolatedR3 && process.platform==='win32' && process.env.VCPCHAT_R3_SIGNER_BINDING==='1';
// Remote Windows uses the same public enrollment handoff as the Mac client.
const signatureCloud = cloud || (localSignerBinding && process.env.VCPCHAT_R3_CLOUD_OWNER ? {
    origin:process.env.VCPCHAT_CORE_REMOTE_ORIGIN, workspace:process.env.VCPCHAT_LOCAL_CORE_WORKSPACE,
    ownerId:process.env.VCPCHAT_R3_CLOUD_OWNER, storageId:process.env.VCPCHAT_CORE_EXPECTED_STORAGE_ID,
    title:'VCPChat · 云端 Core'
} : null);
function cloudSigner(origin) {
    const runtime = nativeSyncLifecycle?.getRuntime();
    if (!runtime || origin !== (cloud?.origin || process.env.VCPCHAT_CORE_REMOTE_ORIGIN)) throw Object.assign(Error(), {code:'CORE_CONNECTION_CHANGED'});
    return runtime.cloudSigner();
}

function humanClientTransport(origin, identity) {
    return require('./modules/services/trustedConversation/humanClientTransport.cjs')
        .createHumanClientTransport(origin, identity, (cloud || localSignerBinding) ? cloudSigner(origin).post : undefined);
}

async function matchesTrustedApprovalConnection({ origin, workspace }) {
    const binding = await require('./modules/nativeSyncDesktopRuntime').readConnectionMetadata(APP_DATA_ROOT_IN_PROJECT);
    return binding?.configured && binding.origin === origin && binding.workspace === workspace;
}

function isApprovalWindowForeground() {
    return !isFinalizingQuit && !app.isQuitting && mainWindow && !mainWindow.isDestroyed() &&
        mainWindow.isVisible() && !mainWindow.isMinimized() && mainWindow.isFocused();
}

function trustedApprovalErrorCode(error) {
    return /^[A-Z][A-Z0-9_]{1,80}$/.test(error.code || '') ? error.code : 'TRUSTED_CLIENT_UNAVAILABLE';
}

async function reviewTrustedApproval(window, connection, transport, sessionId, target, event, isCurrent = () => true, requireForeground = false) {
    if (!await matchesTrustedApprovalConnection(connection) || !isCurrent() || window.isDestroyed()) return;
    const detail = approvalDetails(target, event);
    if (requireForeground && !isApprovalWindowForeground()) return false;
    const decision = await dialog.showMessageBox(window, {
        type: 'warning', title: '可信人类审批',
        message: '核对原 Work、工具和完整参数后作出决定', detail,
        buttons: ['关闭', '批准', '拒绝'], defaultId: 0, cancelId: 0, noLink: true
    });
    if (!decision.response || window.isDestroyed() || isFinalizingQuit || app.isQuitting) return;
    if (!await matchesTrustedApprovalConnection(connection) || !isCurrent()) {
        await dialog.showMessageBox(window, { type: 'info', title: '可信人类审批', message: '该审批已结束或连接已切换。' });
        return;
    }
    if (window.isDestroyed() || isFinalizingQuit || app.isQuitting) return;
    const confirmed = await transport.decideApproval(sessionId, target, decision.response === 1 ? 'approve' : 'deny');
    await dialog.showMessageBox(window, {
        type: 'info', title: '可信审批回执', message: confirmed.decision === 'approve' ? '审批已批准。' : '审批已拒绝。',
        detail: confirmed.requestId + '\n' + confirmed.targetDigest, noLink: true
    });
}

const {showCommitmentReview, ownsReview} = require('./modules/services/trustedConversation/commitmentReviewWindow.cjs');
function makeReview(cloudBinding, identity, transport) {
    return require('./modules/services/trustedConversation/commitments.cjs').createCommitmentReview({
    transportFor: transport, cloud:cloudBinding,
    identityFor: origin => identity().existing(origin),
    async confirm(review) {
        if (humanIdentityPromptOpen || !isApprovalWindowForeground()) return false;
        humanIdentityPromptOpen=true;
        try {
            const window=mainWindow;
            return await showCommitmentReview(window,review) && mainWindow===window &&
                !window.isDestroyed() && !app.isQuitting && !isFinalizingQuit;
        } finally {humanIdentityPromptOpen=false;}
    }
});
}
const reviewCommitment = makeReview(signatureCloud,getHumanClientIdentity,humanClientTransport);

// Only the main process can select a signer. A daily responsibility identity
// never opens the ordinary approval key or inherits its authority.
const dailyRoot = path.join(APP_DATA_ROOT_IN_PROJECT,'.vcp-core');
let dailyClient;
function dailyIdentity() {
    return dailyClient ??= require('./modules/services/trustedConversation/humanClientIdentity.cjs')
        .createHumanClientIdentity({root:dailyRoot,safeStorage:require('electron').safeStorage});
}
function dailyTransport(binding) {
    const runtime=nativeSyncLifecycle?.getRuntime();
    return (origin,identity)=>{
        const current=()=>runtime && runtime===nativeSyncLifecycle?.getRuntime() &&
            require('node:util').isDeepStrictEqual(binding,runtime.dailySigner());
        if(!current() || origin!==binding.origin || !binding.fingerprint || identity.fingerprint!==binding.fingerprint)
            throw Object.assign(Error(),{code:'R3_IDENTITY_REQUIRED'});
        const access=runtime.cloudSigner();
        return require('./modules/services/trustedConversation/humanClientTransport.cjs')
            .createHumanClientTransport(origin,identity,(url,options)=>{
                if (!current()) throw Object.assign(Error(),{code:'CORE_CONNECTION_CHANGED'});
                return access.post(url,options);
            });
    };
}
let dailyBusy=false;
async function dailyReview(context,intent) {
    const binding=nativeSyncLifecycle?.getRuntime()?.dailySigner?.();
    if (dailyBusy || !binding || !context.current() || context.origin!==binding.origin ||
        context.deviceId!==binding.deviceId || context.workspace!==binding.workspace ||
        context.storageId!==binding.storageId || context.owner!==binding.ownerId)
        throw Object.assign(Error(),{code:'R3_IDENTITY_REQUIRED'});
    dailyBusy=true;
    try {
        if(intent?.kind==='identity'){
            if(isApprovalWindowForeground())await prepareHumanClientIdentity(binding);
            return {};
        }
        return await makeReview(binding,dailyIdentity,dailyTransport(binding))(context,intent);
    } finally {dailyBusy=false;}
}
dailyReview.dailyOnly=true;


const trustedApprovalDelivery = createTrustedApprovalDelivery({
    isForeground: isApprovalWindowForeground,
    canOpen: () => !humanIdentityPromptOpen && isApprovalWindowForeground(),
    async prepare(event) {
        if (!await matchesTrustedApprovalConnection(event)) return;
        const identity = await getHumanClientIdentity().existing(event.origin);
        if (!identity) return;
        const transport = humanClientTransport(event.origin, identity);
        const receipt = await transport.authenticate();
        if (receipt.client?.productionAdmission !== 'ADMITTED') return;
        const { sessionId } = receipt.session;
        const pending = await transport.pendingApprovals(sessionId);
        const target = pending.find(item => item.requestId === event.requestId);
        if (!target || !await matchesTrustedApprovalConnection(event)) return;
        approvalDetails(target, event);
        return { transport, sessionId, target };
    },
    notify(activate) {
        if (isFinalizingQuit || app.isQuitting || !Notification.isSupported()) return null;
        const notification = new Notification({
            title: 'VCPChat · 可信审批',
            body: '有操作等待你确认。点击查看 Work 和完整参数。'
        });
        notification.once('click', () => {
            if (!mainWindow || mainWindow.isDestroyed() || !activate()) return;
            if (mainWindow.isMinimized()) mainWindow.restore();
            mainWindow.show();
            mainWindow.focus();
            void trustedApprovalDelivery.foreground();
        });
        notification.show();
        return notification;
    },
    async open(event, { transport, sessionId, target }, isCurrent) {
        if (!isApprovalWindowForeground()) return false;
        humanIdentityPromptOpen = true;
        const window = mainWindow;
        try {
            return await reviewTrustedApproval(window, event, transport, sessionId, target, event, isCurrent, true);
        } catch (error) {
            if (!window.isDestroyed()) await dialog.showMessageBox(window, {
                type: 'error', title: '可信人类审批', message: '未能确认审批回执。', detail: trustedApprovalErrorCode(error)
            });
        } finally {
            humanIdentityPromptOpen = false;
        }
    },
    onError: error => console.warn('[Trusted Approval] Desktop delivery unavailable:', trustedApprovalErrorCode(error))
});

async function prepareHumanClientIdentity(daily=null) {
    const signing=daily || signatureCloud;
    const responsibility=!!daily || isolatedR3;
    if (humanIdentityPromptOpen) return;
    humanIdentityPromptOpen = true;
    try {
        const window = mainWindow;
        if (!window || window.isDestroyed()) return;
        const { readConnectionMetadata } = require('./modules/nativeSyncDesktopRuntime');
        const connection = await readConnectionMetadata(APP_DATA_ROOT_IN_PROJECT);
        if (!connection?.configured || !connection.origin) {
            await dialog.showMessageBox(window, { type: 'info', message: '请先连接正式 Core，再准备可信审批身份。' });
            return;
        }
        if (daily && (daily.origin!==connection.origin || daily.workspace!==connection.workspace)) return;
        if (!daily && responsibility && (connection.origin !== process.env.VCPCHAT_CORE_REMOTE_ORIGIN ||
            connection.workspace !== process.env.VCPCHAT_LOCAL_CORE_WORKSPACE ||
            !(signing ? signing.origin === connection.origin && new URL(connection.origin).protocol==='https:'
                : /^https:\/\/127\.0\.0\.1:\d+$/.test(connection.origin)))) return;
        if (responsibility && process.env.R3_SIGNING_BLOCKED) {
            const reason = require('./modules/services/trustedConversation/isolatedEnrollment.cjs')
                .recoveryMessage(process.env.R3_SIGNING_BLOCKED);
            await dialog.showMessageBox(window, {
                type: 'warning', title: 'R3 持久隔离版', message: '签署与责任派工已暂停',
                detail: reason + '普通聊天仍可用。修复后请完全停止并重开本实例。', noLink: true
            });
            return;
        }
        const confirmation = await dialog.showMessageBox(window, {
            type: 'question', title: daily ? '日用版 · 责任签署' : signing ? '云端版 · 可信签署身份' : responsibility ? '隔离版 · 可信签署身份' : '准备可信审批身份',
            message: '使用系统密钥库为当前 Core 准备独立的签名身份？',
            detail: responsibility ? connection.origin + ' · ' + connection.workspace +
                '\n用于自主活动与长期责任签署。密钥留在本机，此步不会登记或授权。' : connection.origin, buttons: ['取消', '准备或查看指纹'], defaultId: 0, cancelId: 0, noLink: true
        });
        if (confirmation.response !== 1 || window.isDestroyed()) return;
        const current = await readConnectionMetadata(APP_DATA_ROOT_IN_PROJECT);
        if (current?.origin !== connection.origin || !current.configured) return;
        const profile = daily && !daily.revokeOnly && process.platform==='win32'
            ? await require('./modules/services/trustedConversation/isolatedEnrollment.cjs').windowsDailyProfile(dailyRoot)
            : daily ? dailyRoot : APP_DATA_ROOT_IN_PROJECT;
        const identity = daily?.revokeOnly ? await dailyIdentity().existing(connection.origin) : responsibility
            ? await require('./modules/services/trustedConversation/isolatedEnrollment.cjs')
                .desktopIdentity(profile, daily ? dailyIdentity() : getHumanClientIdentity(), connection.origin)
            : await getHumanClientIdentity().prepare(connection.origin);
        if (daily?.revokeOnly && identity?.fingerprint!==daily.fingerprint)
            throw Object.assign(Error(),{code:'R3_ORIGINAL_IDENTITY_REQUIRED'});
        const binding = signing && !daily?.revokeOnly && await require('./modules/services/trustedConversation/isolatedEnrollment.cjs')
            .exportCloudBinding(profile, signing, daily || cloudSigner(connection.origin).target, identity.fingerprint);
        if (daily && !daily.fingerprint) {
            await dialog.showMessageBox(window, {
                type:'info', title:'日用版 · 责任签署', message:'本机签名身份已准备，尚未登记',
                detail:connection.origin+' · '+binding.workspace+' · '+binding.ownerId+'\n'+identity.fingerprint+
                    '\n请在 Core 核对本机公开指纹。绑定后刷新责任工作台，再由你本人登记。此步骤不授予工具审批权。',
                buttons:['关闭'], defaultId:0, cancelId:0, noLink:true
            });
            return;
        }
        const action = await dialog.showMessageBox(window, {
            type: 'info', title: daily ? '日用版 · 责任签署' : signing ? '云端版 · 可信签署身份' : responsibility ? '隔离版 · 可信签署身份' : '可信审批身份指纹', message: '本机签名身份',
            detail: connection.origin + '\n' + identity.fingerprint + (daily?.revokeOnly ? '\n责任库不可用。仅可撤销本机责任签署登记。' : binding ?
                '\n' + signing.title + ' · ' + binding.workspace + ' · ' + binding.ownerId +
                '\n设备 ' + binding.deviceId + '\n存储 ' + binding.storageId +
                '\n已在专属目录生成 enrollment.public.json。首次请先在云端核对并预置公开绑定，再登记。登记不会自动开启自主活动或接纳委托。' : responsibility ?
                '\n首次登记将此指纹绑定到隔离实例。每份责任仍需单独签署。撤销身份后不能自动重新登记。\n重启后请挂载原数据盘和信任锚盘，解锁原密钥环，再启动持久隔离版。身份或卷无法核实时，责任暂停派工。' : ''),
            buttons: daily?.revokeOnly ? ['关闭','撤销本机签署登记'] : ['关闭', '登记或核实准入', '撤销登记'], defaultId: 0, cancelId: 0, noLink: true
        });
        if (!action.response || window.isDestroyed()) return;
        const latest = await readConnectionMetadata(APP_DATA_ROOT_IN_PROJECT);
        if (!latest?.configured || latest.origin !== connection.origin || latest.workspace !== connection.workspace) return;
        const transport = (daily ? dailyTransport(daily) : humanClientTransport)(connection.origin, identity);
        if (daily?.revokeOnly || action.response === 2) {
            const decision = await dialog.showMessageBox(window, {
                type: 'warning', title: daily ? '撤销本机责任签署登记' : '撤销可信审批登记',
                message: daily ? '撤销本机的责任签署资格？依赖本机许可的新派工将暂停，其他设备的独立登记保留。' : '撤销本机的可信审批身份登记？',
                buttons: ['取消', '撤销'], defaultId: 0, cancelId: 0, noLink: true
            });
            if (decision.response !== 1 || window.isDestroyed()) return;
            await transport.revoke((await transport.authenticate()).session.sessionId);
            await dialog.showMessageBox(window, { type: 'info', message: daily ? '已撤销本机责任签署登记。' : responsibility ? '隔离服务已撤销本机签署登记。' : '正式 Core 已确认撤销本机登记。' });
            return;
        }
        if (responsibility && !signing) {
            if(localSignerBinding){
                const {target}=cloudSigner(connection.origin);
                await require('./modules/services/trustedConversation/isolatedEnrollment.cjs')
                    .exportCloudBinding(APP_DATA_ROOT_IN_PROJECT,{...target,ownerId:'nobao'},target,identity.fingerprint);
            }
            await require('./modules/services/trustedConversation/isolatedEnrollment.cjs')
                .prepareEnrollment(APP_DATA_ROOT_IN_PROJECT, identity.fingerprint);
            if (window.isDestroyed() || app.isQuitting || !await matchesTrustedApprovalConnection(connection)) return;
        }
        let receipt;
        try {
            receipt = await transport.authenticate();
        } catch (error) {
            if (error.code !== 'TRUSTED_CLIENT_NOT_ENROLLED') throw error;
            receipt = await transport.enroll();
        }
        if (responsibility) {
            if (receipt.client?.implementationProfileId !== (daily ? 'vcp_chat.r3.daily' : 'vcp_chat.c2.r3') || (daily && (receipt.client.r3DeviceId!==daily.deviceId || receipt.client.publicKeyFingerprint!==daily.fingerprint)) || receipt.client.productionAdmission !== 'DENIED')
                throw Object.assign(Error(), {code:'R3_IDENTITY_REQUIRED'});
            await dialog.showMessageBox(window, {type:'info', title:'可信签署登记回执',
                message:'签署身份已登记。请回到聊天，在「长期责任」中单独确认自主许可或委托。', detail:identity.fingerprint, noLink:true});
            return;
        }
        await dialog.showMessageBox(window, {
            type: 'info', title: '可信审批登记回执',
            message: receipt.client?.productionAdmission === 'ADMITTED'
                ? '正式 Core 已接受可信审批身份。' : '正式 Core 已登记公钥，生产审批尚未准入。',
            detail: identity.fingerprint, noLink: true
        });
        if (receipt.client?.productionAdmission !== 'ADMITTED' || window.isDestroyed()) return;
        const [target] = await transport.pendingApprovals(receipt.session.sessionId);
        if (!target) return;
        const event = trustedApprovalDelivery.takeForManualReview(target.requestId, connection);
        await reviewTrustedApproval(window, connection, transport, receipt.session.sessionId, target, event,
            event ? () => event.expiresAt > Date.now() : undefined);
    } catch (error) {
        await dialog.showMessageBox({
            type: 'error', title: daily ? '日用版 · 责任签署' : signing ? '云端版 · 签署身份' : responsibility ? '隔离版 · 签署身份' : '可信审批身份',
            message: responsibility ? '暂时无法确认签署身份。请核对本机原密钥库、签署登记及对应服务。' : '可信审批身份暂不可用。',
            detail: trustedApprovalErrorCode(error)
        });
    } finally {
        humanIdentityPromptOpen = false;
        void trustedApprovalDelivery.foreground();
    }
}

let browserShare;
function browserShareMenu() {
    if (!app.isPackaged || !ownsProfileLock) return [];
    return [{
        label: 'Chrome 单页分享…',
        click: async () => {
            try {
                if (!browserShare) throw Error('BROWSER_SHARE_UNAVAILABLE');
                await browserShare.manage({ dialog, shell });
            } catch {
                dialog.showErrorBox('Chrome 单页分享', '无法安全启用。请确认 Chrome 已安装、目录和本机注册没有冲突。聊天仍可正常使用。');
            }
        }
    }];
}

function createTray() {
    const iconPath = path.join(__dirname, 'assets', 'icon.png');

    // 修复图标体积问题：在 macOS 上，使用 nativeImage 调整图标大小
    const { nativeImage } = require('electron');
    let icon = nativeImage.createFromPath(iconPath);

    // 假设 macOS 菜单栏图标的理想尺寸是 16x16 或 20x20
    if (process.platform === 'darwin') {
        // 尝试使用模板图像，并调整大小以适应菜单栏
        icon = icon.resize({ width: 16, height: 16 });
        icon.setTemplateImage(true); // 告诉 macOS 这是一个模板图像，用于深色/浅色模式切换
    }

    tray = new Tray(icon);
    if (cloud) tray.setTitle('R3 Next');

    const toggleMainWindowVisibility = () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isVisible()) {
                mainWindow.hide();
            } else {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.show();
                mainWindow.focus();
            }
            return true;
        }
        return false;
    };

    const toggleRagObserverVisibility = async () => {
        const ragObserverWindow = ragHandlers.getRagObserverWindow();
        const ragOverlayWindow = ragHandlers.getRagOverlayWindow();
        if (ragObserverWindow && !ragObserverWindow.isDestroyed()) {
            if (ragObserverWindow.isVisible()) {
                ragObserverWindow.hide();
                if (ragOverlayWindow && !ragOverlayWindow.isDestroyed()) {
                    ragOverlayWindow.hide();
                }
            } else {
                if (ragObserverWindow.isMinimized()) ragObserverWindow.restore();
                ragObserverWindow.show();
                ragObserverWindow.focus();
            }
            return true;
        }

        await ragHandlers.openRagObserverWindow();
        return true;
    };

    const handleTrayPrimaryAction = async () => {
        if (toggleMainWindowVisibility()) return;
        await toggleRagObserverVisibility();
    };

    // 挂钩的菜单项会随功能状态变化：收到 tray:refresh 时刷新（见下面）
    const buildContextMenu = () => Menu.buildFromTemplate([
        ...(process.platform === 'darwin' ? require('./modules/services/macTray.cjs').connectionMenuItems(macTrayStatus) : []),
        {
            label: '显示/隐藏主窗口',
            click: () => {
                toggleMainWindowVisibility();
            }
        },
        {
            label: '显示/隐藏信息流监听器',
            click: () => {
                void toggleRagObserverVisibility();
            }
        },
        {
            label: '打开 VCP 桌面',
            click: () => {
                desktopHandlers.openDesktopWindow();
            }
        },
        ...(!isolatedR3 && nativeSyncLifecycle?.getRuntime()?.dailySigner?.() ? [{
            label:'本机责任签署身份', click:()=>{
                const daily=nativeSyncLifecycle?.getRuntime()?.dailySigner?.();
                if(daily && isApprovalWindowForeground())void prepareHumanClientIdentity(daily);
            }
        }] : []),
        { label: '可信审批身份', click: () => { void prepareHumanClientIdentity(); } },
        ...(process.platform === 'darwin' ? [] : browserShareMenu()),
        ...hostHooks.collect('tray:menu-items'),
        { type: 'separator' },
        {
            label: '退出',
            click: () => {
                app.isQuitting = true;
                app.quit();
            }
        }
    ]);

    tray.setToolTip(cloud?.title || 'VCP AI 聊天客户端');
    // 平台特定行为调整：macOS 左键点击只显示/隐藏，右键点击才显示菜单
    if (process.platform === 'darwin') {
        // macOS: 左键点击 (tray.on('click')) 负责显示/隐藏窗口
        tray.on('click', () => {
            void handleTrayPrimaryAction();
        });

        // macOS: 右键点击 (tray.on('right-click')) 负责显示菜单
        tray.on('right-click', () => {
            tray.popUpContextMenu(buildContextMenu());
        });

        // 注意：在 macOS 上，不调用 tray.setContextMenu()，以确保左键点击不弹出菜单。
    } else {
        // Windows/Linux: 默认行为。
        let trayMenu = buildContextMenu();
        tray.setContextMenu(trayMenu);
        // 换下来的旧菜单 Electron 不释放：挂钩的菜单项只是勾选、显示变了就改现有菜单再设回去（Linux 要重设才刷新），
        // 文字或快捷键变了才建新的
        hostHooks.on('tray:refresh', (structureChanged) => {
            if (!tray || tray.isDestroyed()) return;
            if (structureChanged || !hostHooks.every('tray:update-menu', trayMenu)) trayMenu = buildContextMenu();
            tray.setContextMenu(trayMenu);
        });
        tray.on('click', () => {
            void handleTrayPrimaryAction();
        });
    }
}


// --- App Lifecycle ---
const ownsProfileLock = Boolean(cloud) || macDailyProfile || !process.argv.includes('--allow-multiple-instances');
const gotTheLock = !ownsProfileLock || app.requestSingleInstanceLock();

if (!gotTheLock) {
    // Tell the managed bootstrapper why this child exits before publishing
    // ready. This is an expected single-instance handoff, not a crash.
    if (process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID && process.env.VCPCHAT_STATE_DIR) {
        try {
            const bootstrapFs = require('fs');
            const bootstrapPath = require('path');
            const markerPath = bootstrapPath.join(process.env.VCPCHAT_STATE_DIR, `already-running-${process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID}.json`);
            bootstrapFs.mkdirSync(process.env.VCPCHAT_STATE_DIR, { recursive: true });
            bootstrapFs.writeFileSync(markerPath, JSON.stringify({
                operationId: process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID,
                at: new Date().toISOString(),
            }), { encoding: 'utf8', flag: 'wx' });
        } catch { /* single-instance exit remains authoritative */ }
    }
    // Another primary instance cannot prove that this operation's project
    // window rendered. Let the managed launcher observe this child exit rather
    // than publishing a false ready record and closing the setup UI.
    app.quit();
} else {
    require('./modules/services/chatDataService/lifecycle').prepareProfileStorage(APP_DATA_ROOT_IN_PROJECT, ownsProfileLock);
    app.on('second-instance', (_event, commandLine) => {
        if (!startupFinished || isFinalizingQuit) return;
        focusSecondInstance(commandLine).catch(error => console.warn('[Main] Second instance handoff failed:', error));
    });

    async function focusSecondInstance(commandLine) {
        const wantsRagOnly = commandLine.includes('--rag-observer-only');
        const wantsDesktop = commandLine.includes('--desktop-only');
        if (!wantsRagOnly && !wantsDesktop) publishNativeSplashReady();

        // 如果第二实例请求的是 RAG 独立模式，则直接打开/聚焦 RAG 窗口
        if (wantsRagOnly) {
            await ragHandlers.openRagObserverWindow();
            return;
        }

        // 如果第二实例带 --desktop-only 参数，打开/聚焦桌面窗口
        if (wantsDesktop) {
            await desktopHandlers.openDesktopWindow();
            // 同时确保主窗口也显示出来
            if (mainWindow && !mainWindow.isDestroyed()) {
                if (!mainWindow.isVisible()) mainWindow.show();
                mainWindow.focus();
            }
            return;
        }

        // 默认聚焦主窗口
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            // macOS deliberately hides the main window when it is closed. A
            // managed launcher handoff must make that existing instance
            // visible again, otherwise Recovery exits while the app remains
            // running invisibly in the background.
            if (!mainWindow.isVisible()) mainWindow.show();
            mainWindow.focus();
            return;
        }

        const ragObserverWindow = ragHandlers.getRagObserverWindow();
        if (ragObserverWindow && !ragObserverWindow.isDestroyed()) {
            if (ragObserverWindow.isMinimized()) ragObserverWindow.restore();
            if (!ragObserverWindow.isVisible()) ragObserverWindow.show();
            ragObserverWindow.focus();
        }
    }

    app.whenReady().then(async () => {
        reportLauncherProgress('electron-ready', 0.16, 'Electron 核心已就绪');
        // 全局处理普通 VChat 窗口的新窗口请求。VCP Loom 的远程 WebContentsView
        // 会由 VCPLoomManager 设置自己的隔离导航策略，因此不在这里提前覆盖。
        app.on('web-contents-created', (event, contents) => {
            setImmediate(() => {
                // WebContentsView 不由 BrowserWindow.fromWebContents() 解析，
                // 因此可与普通 VChat 壳窗口可靠区分。
                if (contents.isDestroyed() || ownsReview(contents) || !BrowserWindow.fromWebContents(contents)) return;
                // <webview> guests (side-pane browser) route their popups through modules/ipc/browserHandlers.js
                if (contents.getType() === 'webview' || desktopHandlers.ownsNativeAdminWindow(contents)) return;
                protectApplicationNavigation(contents);
                contents.setWindowOpenHandler(({ url }) => {
                    if (url.startsWith('http:') || url.startsWith('https:')) {
                        shell.openExternal(url);
                        return { action: 'deny' };
                    }
                    return { action: 'deny' };
                });
            });
        });

        // Handle the emergency close request from the splash screen
        ipcMain.on('close-app', () => {
            console.log('[Main] Received close-app request from splash screen. Quitting.');
            app.quit();
        });

        // The native splash screen is started by the batch file, so no action is needed here.

        fs.ensureDirSync(APP_DATA_ROOT_IN_PROJECT); // Ensure the main AppData directory in project exists
        fs.ensureDirSync(AGENT_DIR);
        fs.ensureDirSync(USER_DATA_DIR);
        fs.ensureDirSync(MUSIC_COVER_CACHE_DIR);
        fs.ensureDirSync(WALLPAPER_THUMBNAIL_CACHE_DIR); // Ensure the thumbnail cache directory exists
        fs.ensureDirSync(RESAMPLE_CACHE_DIR); // Ensure the resample cache directory exists
        fs.ensureDirSync(CANVAS_CACHE_DIR); // Ensure the canvas cache directory exists
        onStartupCleanup('Audio', () => stopAudioEngine({ startupFailure: true }), 8500);
        if (process.env.VCPCHAT_E2E_TEST !== '1') {
            void startAudioEngine().catch(error => {
                console.error('[Main] Audio pre-warm failed:', error);
                return stopAudioEngine({ startupFailure: true });
            }).catch(error => console.error('[Main] Audio pre-warm cleanup failed:', error));
        }
        // Any window created by this primary process belongs to this startup.
        // Stop external engines before dropping the windows that use them.
        onStartupCleanup('windows and tray', () => {
            clearMainRendererRecoveryTimers();
            globalShortcut.unregisterAll();
            tray?.destroy();
            BrowserWindow.getAllWindows().reverse().forEach(window => window.destroy());
        });
        onStartupCleanup('stability log', () => { stabilityLog.dispose(); return stabilityLog.flush(); });

        reportLauncherProgress('storage-ready', 0.27, '配置与数据目录已就绪');
        fileManager.initializeFileManager(USER_DATA_DIR, AGENT_DIR); // Initialize FileManager
        groupChat.initializePaths({ APP_DATA_ROOT_IN_PROJECT, AGENT_DIR, USER_DATA_DIR, SETTINGS_FILE }); // Initialize GroupChat paths

        const AppSettingsManager = require('./modules/utils/appSettingsManager');
        const AgentConfigManager = require('./modules/utils/agentConfigManager');
        appSettingsManager = new AppSettingsManager(SETTINGS_FILE);
        if (app.isPackaged) {
            await themeHandlers.preparePackagedTheme({
                projectRoot: PROJECT_ROOT,
                settings: await appSettingsManager.readSettings(),
                session: session.defaultSession
            });
        }
        globalJevService = new GlobalJevService({
            settingsManager: appSettingsManager,
            logger: console
        });
        // 主进程内的升级功能可直接复用此单例；实际配置在每次调用时从
        // settings.json 读取，因此全局设置保存后无需重启应用。
        globalThis.vcpJev = globalJevService;
        const agentConfigManager = new AgentConfigManager(AGENT_DIR);
        historyMutationQueue = new HistoryMutationQueue({
            userDataDir: USER_DATA_DIR,
            agentDir: AGENT_DIR,
            fileWatcher,
            logger: console
        });
        historyMutationQueue.onActivity = activity => {
            if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed())
                mainWindow.webContents.send('topic-activity-changed', activity);
            require('./modules/ipc/topicLibraryHandlers').publishTopicActivity(activity);
        };
        const authorityModule = require('./modules/services/nativeSync/historyAuthority');
        onStartupCleanup('History queue', () => historyMutationQueue.dispose());
        onStartupCleanup('History watcher', () => historyWatcherLeases.dispose());
        await authorityModule.prepareLocalHistoryAuthority({ queue: historyMutationQueue, appDataRoot: APP_DATA_ROOT_IN_PROJECT });
        historyAuthority = new (require('./modules/services/historyAuthority').HistoryAuthority)({
            queue: historyMutationQueue,
            singleInstance: ownsProfileLock,
            deriveProtection: () => authorityModule.deriveHistoryProtection({ appDataRoot: APP_DATA_ROOT_IN_PROJECT })
        });
        historyAuthority.fault(); // No native admission until any old CDS has been fenced or replaced.
        require('./modules/ipc/nativeHistoryHandlers').initialize({ ipcMain, historyMutationQueue });
        const { createTopicConversationResolver } = require('./modules/services/topicConversationResolver');
        const { createTopicMessageAdmissionHost } = require('./modules/services/topicMessageAdmissionHost');
        topicConversationResolver = createTopicConversationResolver({
            agentDir: AGENT_DIR,
            groupDir: path.join(APP_DATA_ROOT_IN_PROJECT, 'AgentGroups'),
            userDataDir: USER_DATA_DIR,
        });
        const topicAuthority = require('./modules/services/topicExecutionAuthority').createTopicExecutionAuthority({appDataRoot:APP_DATA_ROOT_IN_PROJECT,getQueue:()=>historyMutationQueue});
        ipcMain.handle('topic-execution:authority',async(event,scope)=>{if(event.sender!==mainWindow?.webContents)return {success:false,kind:'unknown',code:'FORBIDDEN',error:'FORBIDDEN'};return topicAuthority.classify(scope);});
        topicAdmissionHost = await createTopicMessageAdmissionHost({
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            historyQueue: historyMutationQueue,
            validate: async scope => { await topicAuthority.assertLocal(scope); return topicConversationResolver.validate(scope); },
            getMainWindow: () => mainWindow,
            advanceGroup: request => groupChatHandlers.advanceTopicAdmission(request),
            ipcMain,
        });
        onStartupCleanup('topic admission', () => topicAdmissionHost.dispose());
        const { createTopicSponsorDelivery } = require('./modules/services/topicSponsorDelivery');
        const topicDelivery = createTopicSponsorDelivery({
            admission: topicAdmissionHost.service,
            resolver: {resolve:async value=>{const target=await topicConversationResolver.resolve(value);await topicAuthority.assertLocal(target.scope);return target;}},
            findAgent: query => pluginAgentOperationService.findAgent(query),
        });
        pluginAgentOperationService = new PluginAgentOperationService({
            topicDelivery,
            assertLocalOwner: scope => topicAuthority.assertLocal(scope, { ownerOnly: true }),
            agentDir: AGENT_DIR,
            userDataDir: USER_DATA_DIR,
            agentConfigManager,
            historyMutationQueue,
            groupConfigMutator: (groupId, mutate) => groupChat.mutateGroupConfig(groupId, mutate),
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            logger: console
        });

        // Only the primary chat window requires a native History writer.
        // The observer and explicit multi-instance smoke mode have no write authority.
        const historyRequired = historyAuthority.singleInstance && !isRagObserverOnlyMode;
        const cdsSettings = await appSettingsManager.readSettings();
        if (cdsSettings.ChatDataServiceEnabled !== false) {
            chatDataService = new ChatDataServiceFacade({
                appDataPath: APP_DATA_ROOT_IN_PROJECT,
                onAuthorityReady: async lifecycle => {
                    if (!historyRequired) return;
                    historyAuthority.lifecycle = lifecycle;
                    await historyAuthority.refresh();
                },
                onAuthorityFault: () => historyAuthority.fault(),
                enabled: true,
                notifyEnabled: cdsSettings.ChatDataServiceNotifyEnabled !== false,
                tantivyEnabled: cdsSettings.ChatDataServiceTantivyEnabled !== false,
                mobileSyncUseCentralIndex: cdsSettings.MobileSyncUseCentralIndex !== false,
                logger: console
            });
            onStartupCleanup('CDS', () => chatDataService.stop(), 12_000);
            chatDataServiceStartPromise = chatDataService.startShadowMode();
        } else if (historyRequired) {
            await require('./modules/services/chatDataService/lifecycle').verifyStoppedHistoryAuthority({ appDataPath: APP_DATA_ROOT_IN_PROJECT });
            historyAuthority.noChildConfirmed = true;
            await historyAuthority.refresh();
        }
        onStartupCleanup('History authority', () => historyAuthority.close());
        if (historyRequired) {
            await chatDataServiceStartPromise;
            if (chatDataService?.lastStartError) throw chatDataService.lastStartError;
            historyAuthority.assertNativeAdmission();
        }

        const settingsCleanupTimer = appSettingsManager.startCleanupTimer();
        const settingsBackupTimer = appSettingsManager.startAutoBackup(USER_DATA_DIR);
        onStartupCleanup('settings timers', () => {
            clearInterval(settingsCleanupTimer);
            clearInterval(settingsBackupTimer);
        });
        agentConfigManager.startCleanupTimer();

        const installedBuildId = await require('./modules/bootstrap/build-about.cjs').configureBuildAbout(app);
        nativeConnections = require('./modules/services/nativeConnections.cjs').createNativeConnections({
            readSettings: () => appSettingsManager.readSettings(),
            WebSocket: require('ws'),
            createDistributedServer: (settings, status, access) =>
                createNativeDistributedServer(settings, status, access, installedBuildId),
            powerMonitor: process.platform === 'darwin' ? powerMonitor : null,
            getCoreAccess,
            onDistributedServer: server => { distributedServer = server; },
            onStatusChanged: status => {
                if (process.platform === 'darwin') macTrayStatus = status;
                settingsHandlers.publishNativeStatus(status);
                if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
                mainWindow.webContents.send('native-connections:status', status);
            },
            onNotificationSocket: socket => { vcpLogWebSocket = socket; },
            isStopping: () => isFinalizingQuit || app.isQuitting,
            onNotificationStatus: ({ state }) => {
                if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
                const status = state === 'open' ? 'open' : state === 'error' ? 'error'
                    : ['connecting', 'reconnecting'].includes(state) ? 'connecting' : 'closed';
                const message = status === 'open' ? '已连接' : status === 'connecting' ? '连接中...'
                    : status === 'error' ? '连接错误' : '已断开';
                mainWindow.webContents.send('vcp-log-status', { source: 'VCPLog', status, message });
            },
            onNotificationMessage: data => {
                groupChat.noteToolApprovalMessage?.(data);
                const observer=ragHandlers.getRagObserverWindow?.();
                if (vcpLogWebSocket?.coreWs && observer && !observer.isDestroyed() &&
                    !observer.webContents.isDestroyed() && data.type!=='tool_approval_request') {
                    observer.webContents.send('native-app:info',{notification:data});
                }
                if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isDestroyed()) {
                    mainWindow.webContents.send('vcp-log-message', data);
                }
            }
        });
        onStartupCleanup('native connections', async () => {
            nativeConnections.disposeRecovery();
            nativeConnections.disconnectNotifications();
            await distributedServer?.stop();
        });
        settingsHandlers.initialize({ SETTINGS_FILE, USER_AVATAR_FILE, AGENT_DIR, settingsManager: appSettingsManager, agentConfigManager, mainWindow, getMainWindow: () => mainWindow, projectRoot: PROJECT_ROOT, nativeConnections, isPluginManagerSenderAllowed: desktopHandlers.isPluginManagerSenderAllowed }); // Initialize settings handlers
        for (const channel of ['jev:get-status', 'jev:decide']) {
            ipcMain.removeHandler(channel);
        }
        ipcMain.handle('jev:get-status', async () => {
            try {
                return { success: true, status: await globalJevService.getStatus() };
            } catch (error) {
                console.error('[Jev] Failed to resolve global status:', error);
                return {
                    success: false,
                    error: error?.message || String(error),
                    code: error?.code || 'JEV_STATUS_FAILED'
                };
            }
        });
        ipcMain.handle('jev:decide', async (_event, payload = {}) => {
            try {
                const result = await globalJevService.decide(
                    payload.state,
                    payload.questions
                );
                return { success: true, result };
            } catch (error) {
                console.error('[Jev] Global decision failed:', error);
                return {
                    success: false,
                    error: error?.message || String(error),
                    code: error?.code || 'JEV_REQUEST_FAILED',
                    status: error?.status ?? null,
                    retryable: error?.retryable === true,
                    provider: error?.provider || null
                };
            }
        });
        ragHandlers.initialize({ mainWindow, openChildWindows, settingsManager: appSettingsManager, SETTINGS_FILE });

        // RAG 独立模式：不创建主窗口，仅初始化 RAG 所需 IPC 并直接打开 RAG 窗口
        if (isRagObserverOnlyMode) {
            console.log('[Main] Starting in RAG observer only mode.');
            windowHandlers.initialize(mainWindow, openChildWindows);
            themeHandlers.initialize({ mainWindow, openChildWindows, projectRoot: PROJECT_ROOT, APP_DATA_ROOT_IN_PROJECT, settingsManager: appSettingsManager });
            ipcMain.handle('get-platform', () => process.platform);

            // 关键：独立模式也必须创建系统托盘，否则"最小化到托盘"后无法召回窗口。
            createTray();

            await ragHandlers.openRagObserverWindow({
                load: (window, url) => loadStartupSurface({ window, load: () => window.loadURL(url) }),
            });
            finishStartup({ mainWindow: 'ready', preload: 'ready', renderer: 'ready', surface: 'rag-observer' });
            return;
        }

        // 注意：原 desktop-only 模式已移除。--desktop-only 参数现在仅作为
        // "启动后自动打开桌面窗口"的标志，所有 IPC 始终完整初始化。

        const pairedApps = require('./modules/services/pairedDesktopApps.cjs').createPairedApps({
            runtime: () => nativeSyncLifecycle?.getRuntime(), getCoreAccess,
            catalog: async refresh => (await getModelCatalog(refresh)) ?? [],
            agentModels: async () => (await agentHandlers.getAgentsInternal({ AGENT_DIR })).map(agent => agent.model)
        });
        let modelFetchGeneration = 0, fetchingModels;
        async function getModelCatalog(refresh = false) {
            if (!refresh && cachedModels.length) return cachedModels;
            try { return (await fetchAndCacheModels()).catalog; }
            catch (error) {
                if (!cachedModels.length) throw error;
                return cachedModels;
            }
        }
        function fetchAndCacheModels() {
            const runtime = nativeSyncLifecycle?.getRuntime();
            if (fetchingModels && fetchingModels.runtime === runtime) return fetchingModels.promise;
            const promise = loadModels().finally(() => {
                if (fetchingModels?.promise === promise) fetchingModels = null;
            });
            fetchingModels = { runtime, promise };
            return promise;
        }
        async function loadModels() {
            const generation = ++modelFetchGeneration;
            const settings = await appSettingsManager.readSettings();
            const { fetchDesktopModelCatalog } = require('./modules/services/modelCatalog');
            const catalog = await fetchDesktopModelCatalog({
                root: APP_DATA_ROOT_IN_PROJECT, settings,
                getCoreClient: async () => {
                    if (!historyMutationQueue.coreClient && nativeSyncLifecycle) await nativeSyncLifecycle.ready;
                    return historyMutationQueue.coreClient;
                }
            });
            const models = catalog ?? [];
            if (generation === modelFetchGeneration) cachedModels = models;
            return { models, generation, catalog };
        }

        // Create the native window first, but load the renderer only after IPC registration.
        createWindow({ deferLoad: true });
        suveiHumanAuthorizationHandlers.initialize({
            getMainWindow: () => mainWindow,
            settingsManager: appSettingsManager
        });
        createTray();
        reportLauncherProgress('window-created', 0.38, '主窗口骨架已创建');
        // --- Application Menu ---
        const isMac = process.platform === 'darwin';
        const menuTemplate = [
            ...(isMac ? [{
                label: app.name,
                submenu: [
                    { role: 'about' },
                    ...browserShareMenu(),
                    ...(!cloud && app.isPackaged && ownsProfileLock ? [require('./modules/bootstrap/mac-update.cjs').localUpdateMenu({
                        app, dialog, profile: APP_DATA_ROOT_IN_PROJECT,
                        canStart: () => startupFinished && !isFinalizingQuit && !quitAdmission.isBusy() &&
                            !distributedServer?.nativeConversationClient?.hasPending() &&
                            !TERMINAL_EXECUTOR_PATHS.some(file => {
                                const state = originalRequire.cache[file]?.exports?.getSessionState?.();
                                return state?.running || state?.busy || state?.unresolved || state?.queuedTasks;
                            })
                    })] : []),
                    { type: 'separator' },
                    { role: 'services' },
                    { type: 'separator' },
                    { role: 'hide' },
                    { role: 'hideothers' },
                    { role: 'unhide' },
                    { type: 'separator' },
                    {
                        label: '退出 VCPChat',
                        accelerator: 'Command+Q',
                        click: () => {
                            app.isQuitting = true;
                            app.quit();
                        }
                    }
                ]
            }] : []),
            {
                label: '文件',
                submenu: [
                    ...(isMac ? [] : browserShareMenu()),
                    {
                        label: '新建无锁话题',
                        accelerator: 'CommandOrControl+Shift+N',
                        click: () => {
                            if (mainWindow && !mainWindow.isDestroyed()) {
                                mainWindow.webContents.send('create-unlocked-topic');
                            }
                        }
                    }
                ]
            },
            {
                label: '编辑',
                submenu: [
                    { role: 'undo' },
                    { role: 'redo' },
                    { type: 'separator' },
                    { role: 'cut' },
                    { role: 'copy' },
                    { role: 'paste' },
                    ...(isMac ? [
                        { role: 'pasteAndMatchStyle' },
                        { role: 'delete' },
                        { role: 'selectAll' },
                        { type: 'separator' },
                        {
                            label: '语音',
                            submenu: [
                                { role: 'startSpeaking' },
                                { role: 'stopSpeaking' }
                            ]
                        }
                    ] : [
                        { role: 'delete' },
                        { type: 'separator' },
                        { role: 'selectAll' }
                    ])
                ]
            },
            {
                label: '视图',
                submenu: [
                    { role: 'reload' },
                    { role: 'forceReload' },
                    { type: 'separator' },
                    { role: 'resetZoom' },
                    { role: 'zoomIn' },
                    { role: 'zoomOut' },
                    { type: 'separator' },
                    { role: 'togglefullscreen' }
                ]
            },
            {
                label: '窗口',
                submenu: [
                    { role: 'minimize' },
                    { role: 'zoom' },
                    ...(isMac ? [
                        { role: 'close' },
                        { type: 'separator' },
                        { role: 'front' },
                        { type: 'separator' },
                        { role: 'window' }
                    ] : [
                        { role: 'close' }
                    ])
                ]
            },
            {
                label: '开发者',
                submenu: [
                    ...(isMac ? [] : [{ label: '关于 ' + app.name, click: () => app.showAboutPanel() }]),
                    {
                        label: '切换开发者工具',
                        accelerator: 'Ctrl+Shift+I',
                        click: (_item, focusedWindow) => {
                            toggleDevToolsForWindow(focusedWindow);
                        }
                    },
                    {
                        // 进程 CPU / 内存、窗口与 WebContents 状态、生命周期快照写成一份 JSON（不含聊天内容），用于反馈卡顿
                        label: '导出诊断快照',
                        click: async () => {
                            const result = await exportDiagnosticsSnapshot();
                            if (result.success) {
                                shell.showItemInFolder(result.filePath);
                                return;
                            }
                            dialog.showErrorBox('导出诊断快照失败', result.error || '未知错误');
                        }
                    }
                ]
            }
        ];
        const menu = Menu.buildFromTemplate(menuTemplate);
        Menu.setApplicationMenu(menu);

        // IPC handler to provide cached models to the renderer process
        ipcMain.handle('get-cached-models', async () => {
            if (!cachedModels.length && fetchingModels) await fetchingModels.promise.catch(() => {});
            return cachedModels;
        });

        // IPC handler to get hot models (top N most used models)
        ipcMain.handle('get-hot-models', async () => {
            try {
                const modelUsageTracker = require('./modules/modelUsageTracker');
                return await modelUsageTracker.getHotModels(10);
            } catch (error) {
                console.error('[Main] Failed to get hot models:', error);
                return [];
            }
        });

        // IPC handler to get favorite models
        ipcMain.handle('get-favorite-models', async () => {
            try {
                const modelUsageTracker = require('./modules/modelUsageTracker');
                return await modelUsageTracker.getFavoriteModels();
            } catch (error) {
                console.error('[Main] Failed to get favorite models:', error);
                return [];
            }
        });

        // IPC handler to toggle a model's favorite status
        ipcMain.handle('toggle-favorite-model', async (event, modelId) => {
            try {
                const modelUsageTracker = require('./modules/modelUsageTracker');
                return await modelUsageTracker.toggleFavoriteModel(modelId);
            } catch (error) {
                console.error('[Main] Failed to toggle favorite model:', error);
                return { favorited: false };
            }
        });

        // IPC handler to trigger a refresh of the model list
        ipcMain.handle('refresh-models', async (event) => {
            try {
                const { models, generation } = await fetchAndCacheModels();
                if (generation === modelFetchGeneration) {
                    if (event?.sender && !event.sender.isDestroyed()) event.sender.send('models-updated', models);
                    if (mainWindow && !mainWindow.isDestroyed() && event?.sender !== mainWindow.webContents) {
                        mainWindow.webContents.send('models-updated', models);
                    }
                }
                return { success: true, models, count: models.length };
            } catch (error) {
                console.error('[Main] Failed to refresh model catalog:', error.message);
                return { success: false, models: cachedModels, count: cachedModels.length };
            }
        });

        // Add IPC handler for path operations
        ipcMain.handle('path:dirname', (event, p) => {
            return path.dirname(p);
        });
        // Add IPC handler for getting the extension name of a path
        ipcMain.handle('path:extname', (event, p) => {
            return path.extname(p);
        });
        ipcMain.handle('path:basename', (event, p) => {
            return path.basename(p);
        });


        // Group Chat IPC Handlers are now in modules/ipc/groupChatHandlers.js
        notesHandlers.initialize({
            openChildWindows,
            APP_DATA_ROOT_IN_PROJECT,
            SETTINGS_FILE
        });
        // 工作区索引在后台预热，不阻塞首屏。
        // 侧栏相关通道统一在注册层检查调用方窗口，策略表见 modules/ipc/sidePaneIpcPolicy.js
        const sidePaneGuard = domain => createSidePaneSenderGuard(domain, () => mainWindow);
        onStartupCleanup('workspace index', () => workspaceHandlers.dispose());
        workspaceHandlers.initialize({ settingsManager: appSettingsManager, logger: console, ipcMain: guardIpcMain(ipcMain, sidePaneGuard('workspaces')) });
        stateSubscriptions.registerIpc(ipcMain, sidePaneGuard('state'));
        onStartupCleanup('ProjectForge', () => projectForgeHandlers.cleanupForQuit());
        onStartupCleanup('IPC domains', () => {
            domainActivator.disposeAll({ final: true });
            stateSubscriptions.dispose();
        });
        projectForgeHandlers.initialize({ workspaceService: workspaceHandlers.workspaceService, subscriptions: stateSubscriptions, ipcMain: quitAdmission.guardIpcMain(guardIpcMain(ipcMain, sidePaneGuard('projectForge'))) });
        // Git 也进领域表，但登记时就激活：模块只有 execFile 调用，没什么可省的，
        // 而状态面板首帧就会读工作区列表；仓库监听仍然等到第一个窗口订阅才开始
        domainActivator.register('git', {
            allowSender: sidePaneGuard('projectForge'),
            channels: gitHandlers.CHANNELS,
            load: () => gitHandlers,
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: quitAdmission.guardIpcMain(domainIpc), workspaceService: workspaceHandlers.workspaceService, getMainWindow: () => mainWindow, subscriptions: stateSubscriptions }),
            dispose: mod => mod.dispose(),
            eager: true,
        });
        sourceHandlers.initialize({ workspaceService: workspaceHandlers.workspaceService, ipcMain: quitAdmission.guardIpcMain(guardIpcMain(ipcMain, sidePaneGuard('projectForge'))) });
        const preloadApis = describeApis();
        // 侧栏几个领域启动时只登记通道，第一次调用才 require 并 initialize（状态见 lifecycle:get-main-snapshot 的 domains）
        domainActivator.register('terminal', {
            allowSender: sidePaneGuard('terminal'),
            channels: channelsForDomain(preloadApis, 'terminal'),
            load: () => require('./modules/ipc/terminalHandlers'), // 侧栏终端（镜像自带终端会话）
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, workspaceService: workspaceHandlers.workspaceService, getMainWindow: () => mainWindow }),
            dispose: mod => mod.disposeAll(),
        });
        // 记录器必须早于 chatHandlers.initialize：聊天请求一发出就要有记录器；查看轨迹的 IPC 才按需激活
        configureSharedRecorder({ rootDir: path.join(APP_DATA_ROOT_IN_PROJECT, 'ModelTrajectory') });
        // 助手的长期心情（Agents/<id>/mood.json）：聊天请求经 chatHandlers 喂进来，变化广播给所有窗口（侧栏立绘和其他显示助手形象的界面）
        configureAgentMood({
            agentDir: AGENT_DIR,
            broadcast: payload => BrowserWindow.getAllWindows().forEach((win) => {
                if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('agent-mood-changed', payload);
            }),
        });
        domainActivator.register('modelTrajectory', {
            allowSender: sidePaneGuard('modelTrajectory'),
            channels: channelsForDomain(preloadApis, 'modelTrajectory'),
            load: () => require('./modules/ipc/modelTrajectoryHandlers'), // 侧栏调用轨迹（模型请求 / 响应记录）
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, getMainWindow: () => mainWindow, getCoreClient: () => nativeSyncLifecycle?.getRuntime()?.coreSingle }),
            dispose: mod => mod.disposeAll(),
        });
        // 浏览器访客会话的权限和协议限制要在任何 <webview> 出现之前就位，所以登记时就激活
        domainActivator.register('browser', {
            allowSender: sidePaneGuard('browser'),
            channels: channelsForDomain(preloadApis, 'browser'),
            load: () => browserHandlers,
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, getMainWindow: () => mainWindow }),
            dispose: mod => mod.dispose(),
            eager: true,
        });

        translatorHandlers.initialize({
            mainWindow,
            openChildWindows,
            projectRoot: PROJECT_ROOT,
            APP_DATA_ROOT_IN_PROJECT,
            SETTINGS_FILE
        });

        // open-rag-observer-window handler is registered once above and reuses openRagObserverWindow()

        windowHandlers.initialize(mainWindow, openChildWindows);
        forumHandlers.initialize({ USER_DATA_DIR, pairedApps }); // Initialize forum handlers
        memoHandlers.initialize({ USER_DATA_DIR }); // Initialize memo handlers

        // ⚠️ agentHandlers 必须在 assistantHandlers 之前初始化
        // 因为 assistantHandlers 依赖 getAgentConfigById 函数，该函数需要 AGENT_DIR_CACHE 已被初始化
        const { saveNativeOwnerConfig, saveNativeOwnerAvatar } = require('./modules/services/nativeSync/nativeConfigSave');
        const verifyLocalOwnerDeletion = require('./modules/services/nativeSync/nativeOwnerDeletion').createOwnerDeletion({ root: APP_DATA_ROOT_IN_PROJECT });
        const coreOwnerRuntime = async () => {
            const core = nativeSyncLifecycle?.getRuntime();
            if (core?.removeDefinition) return core;
            const profile = await require('./modules/services/nativeSync/sharedLocal').ownedJson(APP_DATA_ROOT_IN_PROJECT,
                path.join(APP_DATA_ROOT_IN_PROJECT, '.vcp-core/profile.json'), { optional: true });
            if (profile || process.env.VCPCHAT_LOCAL_CORE_WORKSPACE || process.env.VCPCHAT_CORE_REMOTE_ORIGIN) {
                throw Object.assign(Error('CORE_STARTUP_PENDING'), { code: 'CORE_STARTUP_PENDING' });
            }
        };
        const beforeOwnerDelete = async (scope, options) => {
            try {
                const core = await coreOwnerRuntime();
                if (!core) return verifyLocalOwnerDeletion(scope, options);
                if (options != null) return { success: false, error: 'CORE_DELETE_SCOPE_CHANGED' };
                return await core.removeDefinition(scope);
            } catch (error) {
                return { success: false, error: error.code || 'CORE_DELETE_FAILED' };
            }
        };
        const saveOwnerConfig = async request => {
            try {
                const core = await coreOwnerRuntime();
                return core ? await core.saveOwnerConfig(request) : await saveNativeOwnerConfig({ root: APP_DATA_ROOT_IN_PROJECT, ...request });
            } catch (error) {
                return { success: false, error: error.code || 'CORE_CONFIG_SAVE_FAILED' };
            }
        };
        const saveOwnerAvatar = request => saveNativeOwnerAvatar({ root: APP_DATA_ROOT_IN_PROJECT, ...request });
        agentHandlers.initialize({
            beforeOwnerDelete,
            saveOwnerConfig,
            saveOwnerAvatar,
            AGENT_DIR,
            USER_DATA_DIR,
            SETTINGS_FILE,
            USER_AVATAR_FILE,
            getSelectionListenerStatus: assistantHandlers.getSelectionListenerStatus,
            stopSelectionListener: assistantHandlers.stopSelectionListener,
            startSelectionListener: assistantHandlers.startSelectionListener,
            settingsManager: appSettingsManager,
            historyMutationQueue,
            agentConfigManager
        });

        onStartupCleanup('Assistant', () => assistantHandlers.shutdownForStartupFailure());
        await assistantHandlers.initialize({ SETTINGS_FILE, canStartSelection: () => startupFinished && !isFinalizingQuit });
        reportLauncherProgress('assistant-ready', 0.56, '小助手已经醒来');
        fileDialogHandlers.initialize(mainWindow, {
            getSelectionListenerStatus: assistantHandlers.getSelectionListenerStatus,
            stopSelectionListener: assistantHandlers.stopSelectionListener,
            startSelectionListener: assistantHandlers.startSelectionListener,
            openChildWindows
        });
        deepWikiHandlers.initialize({ mainWindow });
        if (!gameService) {
            const { GameService } = require('./modules/services/gameService');
            gameService = new GameService({ appDataRoot: APP_DATA_ROOT_IN_PROJECT });
            await gameService.initialize();
        }
        groupChatHandlers.initialize(mainWindow, {
            pairedApps,
            beforeOwnerDelete,
            saveOwnerConfig,
            saveOwnerAvatar,
            AGENT_DIR,
            USER_DATA_DIR,
            getSelectionListenerStatus: assistantHandlers.getSelectionListenerStatus,
            stopSelectionListener: assistantHandlers.stopSelectionListener,
            startSelectionListener: assistantHandlers.startSelectionListener,
            fileWatcher, // Inject fileWatcher here as well
            historyMutationQueue,
            topicAdmission: topicAdmissionHost.service,
            jevService: globalJevService,
            getModelCatalog,
            gameService
        });
        regexHandlers.initialize({ AGENT_DIR });
        chatHandlers.initialize(mainWindow, {
            beforeOwnerDelete,
            topicExecutionAuthority: topicAuthority,
            AGENT_DIR,
            USER_DATA_DIR,
            APP_DATA_ROOT_IN_PROJECT,
            NOTES_AGENT_ID,
            getSelectionListenerStatus: assistantHandlers.getSelectionListenerStatus,
            stopSelectionListener: assistantHandlers.stopSelectionListener,
            startSelectionListener: assistantHandlers.startSelectionListener,
            getMusicState: musicHandlers.getMusicState,
            fileWatcher, // 注入文件监控器
            agentConfigManager,
            settingsManager: appSettingsManager,
            historyMutationQueue
        });
        require('./modules/ipc/topicLibraryHandlers').initializeTopicLibrary({
            getMainWindow: () => mainWindow, historyQueue: historyMutationQueue, topicAuthority, openChildWindows
        });
        scholarAgent ??= require('./modules/ipc/scholarHandlers').initializeScholar({
            pairedApps,
            listAgents: () => agentHandlers.getAgentsInternal({ AGENT_DIR }),
            readAgent: id => agentConfigManager.readAgentConfig(id),
            appDataRoot: app.isPackaged ? app.getPath('userData') : APP_DATA_ROOT_IN_PROJECT,
            getMainWindow: () => mainWindow,
            openChildWindows,
            readSettings: () => appSettingsManager.readSettings(),
        });
        domainActivator.register('sideChat', {
            allowSender: sidePaneGuard('sideChat'),
            channels: channelsForDomain(preloadApis, 'sideChat'),
            load: () => require('./modules/ipc/sideChatHandlers'), // Workspace Side Chat handlers
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, USER_DATA_DIR, AGENT_DIR, historyMutationQueue, getMainWindow: () => mainWindow }),
        });

        // A renderer claims a lease before beginning asynchronous selection.
        // Late start/stop completions from older selections are rejected in
        // the main process, where the single chokidar watcher is actually
        // owned.
        ipcMain.handle('watcher:begin', async (event) => {
            const ownerId = getHistoryWatcherOwner(event.sender);
            const lease = historyWatcherLeases.claim(ownerId);
            const stopped = await lease.stopped;
            return { success: stopped.success, stale: stopped.stale === true, token: lease.token };
        });

        ipcMain.handle('watcher:start', async (event, filePath, agentId, topicId, leaseToken = null) => {
            const ownerId = getHistoryWatcherOwner(event.sender);
            let token = leaseToken;
            if (!token) {
                const lease = historyWatcherLeases.claim(ownerId);
                token = lease.token;
                await lease.stopped;
            }
            const sender = event.sender;
            const result = await historyWatcherLeases.start(ownerId, token, {
                filePath,
                callback: (changedPath) => {
                    historyMutationQueue?.syncPolicy?.externalHistoryChanged?.(changedPath);
                    if (!sender.isDestroyed()) {
                        sender.send('history-file-updated', { path: changedPath, agentId, topicId });
                    }
                }
            });
            return { ...result, token, watching: result.success ? filePath : null };
        });

        ipcMain.handle('watcher:stop', async (event, leaseToken = null) => {
            const ownerId = getHistoryWatcherOwner(event.sender);
            if (!leaseToken) {
                const lease = historyWatcherLeases.claim(ownerId);
                const result = await lease.stopped;
                return { ...result, token: lease.token };
            }
            return historyWatcherLeases.stop(ownerId, leaseToken);
        });
        ipcMain.handle('chat-data-service-status', async () => {
            if (!chatDataService) {
                return { status: 'disabled', searchAvailable: false, degraded: true };
            }
            return chatDataService.status();
        });

        ipcMain.handle('chat-data-service-reconcile', async () => {
            if (!chatDataService?.client) {
                return { success: false, error: 'VCP-CDS is unavailable.' };
            }
            try {
                return await chatDataService.client.reconcile();
            } catch (error) {
                return { success: false, error: error.message, code: error.code };
            }
        });

        sovitsHandlers.initialize(mainWindow, appSettingsManager); // Initialize SovitsTTS handlers
        musicHandlers.initialize({ mainWindow, openChildWindows, APP_DATA_ROOT_IN_PROJECT, startAudioEngine, stopAudioEngine, settingsManager: appSettingsManager });
        diceHandlers.initialize({ projectRoot: PROJECT_ROOT });
        themeHandlers.initialize({ mainWindow, openChildWindows, projectRoot: PROJECT_ROOT, APP_DATA_ROOT_IN_PROJECT, settingsManager: appSettingsManager });
        emoticonHandlers.initialize({ SETTINGS_FILE, APP_DATA_ROOT_IN_PROJECT, pairedApps, protocol });
        emoticonHandlers.setupEmoticonHandlers();
        canvasHandlers.initialize({ mainWindow, openChildWindows, CANVAS_CACHE_DIR });
        await installChartEmbedProtocol({ protocol, net: require('electron').net, projectRoot: PROJECT_ROOT });
        scriptoriumPages.installProtocol();
        onStartupCleanup('chart service', () => chartHandlers.shutdown());
        chartService = await chartHandlers.initialize({
            projectRoot: PROJECT_ROOT,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            mainWindow,
            getMainWindow: () => mainWindow,
            openChildWindows,
            logger: console,
        });
        const nativeConversation = require('./modules/ipc/nativeConversationHandlers');
        await nativeConversation.initialize({mainWindow,chartService,nativeEpoch:()=>distributedServer?.nativeConversationClient?.epoch()??0,nativeRequest:request=>{const client=distributedServer?.nativeConversationClient;if(!client)throw Error('NATIVE_TRANSPORT_UNAVAILABLE');return client.request(request);}});
        configureDocxHandlers({
            mainWindow,
            openChildWindows,
            projectRoot: PROJECT_ROOT,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT
        });
        scriptoriumAgentControl = new ScriptoriumAgentControlService().initialize({
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            documentHandlers: docxHandlers,
            logger: console,
        });
        desktopHandlers.initialize({
            mainWindow, pairedApps,
            openChildWindows,
            settingsManager: appSettingsManager,
            APP_DATA_ROOT_IN_PROJECT,
            appFeatures,
            distributedPluginState,
            getPairedAdminRuntime: () => {
                const runtime = nativeSyncLifecycle?.getRuntime();
                return isolatedR3 || runtime?.getNativeWsAccess?.()?.origin ? runtime : null;
            },
            getEmbeddedAppSessions: () => embeddedAppSessions,
        });
        await embeddedAppSessions?.closeAll();
        embeddedAppTasks?.dispose('main-window-reinitialized');
        embeddedAppTasks = new SenderTaskRegistry({ label: 'embedded-app-tasks' });
        embeddedAppSessions = createEmbeddedAppSessionManager({
            mainWindow,
            powerMonitor,
            launchStandalone: desktopHandlers.launchVchatApp,
        });
        [
            'embedded-vchat-app:create',
            'embedded-vchat-app:list',
            'embedded-vchat-app:activate',
            'embedded-vchat-app:set-bounds',
            'embedded-vchat-app:close',
            'embedded-vchat-app:detach',
            'embedded-vchat-app:close-all',
            'embedded-vchat-app:cancel',
            'lifecycle:get-main-snapshot',
        ].forEach(channel => ipcMain.removeHandler(channel));
        const normalizeEmbeddedRequest = (payload, fallbackPoint = undefined) => (
            payload && typeof payload === 'object' && !Array.isArray(payload)
                ? { requestId: String(payload.requestId || ''), action: payload.action, point: payload.point }
                : { requestId: '', action: payload, point: fallbackPoint }
        );
        const runEmbeddedTask = async (event, request, operation, execute) => {
            if (!request.requestId) return execute(null);
            try {
                return await embeddedAppTasks.run(event.sender, request.requestId, operation, execute);
            } catch (error) {
                return { success: false, error: error.message };
            }
        };
        ipcMain.handle('embedded-vchat-app:create', (event, payload) => {
            embeddedAppSessions.assertMainRenderer(event);
            const request = normalizeEmbeddedRequest(payload);
            return runEmbeddedTask(event, request, 'embedded:create', signal => (
                embeddedAppSessions.create(request.action, { signal })
            ));
        });
        ipcMain.handle('embedded-vchat-app:list', event => {
            embeddedAppSessions.assertMainRenderer(event);
            return embeddedAppSessions.list();
        });
        ipcMain.handle('embedded-vchat-app:activate', (event, appAction) => {
            embeddedAppSessions.assertMainRenderer(event);
            return embeddedAppSessions.activate(appAction || null);
        });
        ipcMain.handle('embedded-vchat-app:set-bounds', (event, appAction, bounds) => {
            embeddedAppSessions.assertMainRenderer(event);
            return embeddedAppSessions.setBounds(appAction, bounds);
        });
        ipcMain.handle('embedded-vchat-app:close', (event, payload) => {
            embeddedAppSessions.assertMainRenderer(event);
            const request = normalizeEmbeddedRequest(payload);
            return runEmbeddedTask(event, request, 'embedded:close', () => embeddedAppSessions.close(request.action));
        });
        ipcMain.handle('embedded-vchat-app:detach', (event, payload, legacyPoint) => {
            embeddedAppSessions.assertMainRenderer(event);
            const request = normalizeEmbeddedRequest(payload, legacyPoint);
            return runEmbeddedTask(event, request, 'embedded:detach', signal => (
                embeddedAppSessions.detach(request.action, request.point, { signal })
            ));
        });
        ipcMain.handle('embedded-vchat-app:cancel', (event, requestId) => {
            embeddedAppSessions.assertMainRenderer(event);
            return { success: true, cancelled: embeddedAppTasks.cancel(event.sender, requestId, 'renderer-cancelled') };
        });
        const buildMainLifecycleSnapshot = () => {
            const embedded = embeddedAppSessions.list();
            return {
                embeddedSessions: embedded.sessions,
                activeEmbeddedAction: embedded.activeAction,
                tasks: embeddedAppTasks.snapshot(),
                chatTasks: chatHandlers.getVcpStreamTaskSnapshot(),
                domains: domainActivator.snapshot(),
                subscriptions: stateSubscriptions.snapshot(),
                gitWatchers: gitHandlers.watchSnapshot(),
                historyWatcher: fileWatcher.getStatus(),
                mainWindowResponsiveness: { ...mainWindowResponsiveness },
                // 稳定性日志摘要（计数 + 最近条目）与启动标记，见 modules/stabilityLog.js / modules/launchMarks.js
                stability: stabilityLog.snapshot(),
                launch: launchMarks.snapshot(),
                // 终端执行器是否已在主进程加载：侧栏终端第一次用到才 require；分布式服务器开着时它的插件加载也会拉起它
                terminalExecutor: {
                    loaded: TERMINAL_EXECUTOR_PATHS.some(file => Boolean(originalRequire.cache[file])),
                    distributedServer: Boolean(distributedServer),
                },
            };
        };
        ipcMain.handle('lifecycle:get-main-snapshot', event => {
            embeddedAppSessions.assertMainRenderer(event);
            return buildMainLifecycleSnapshot();
        });
        // 渲染器把监听器都挂好后发一次就绪信号：记为 renderer-ready 启动标记，并把整条启动时间线写进稳定性日志。
        // 只认主窗口；渲染进程恢复后的第二次就绪不改时间（标记只记第一次）。
        ipcMain.on('lifecycle:renderer-ready', event => {
            if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
            if (launchMarks.mark('renderer-ready')) stabilityLog.note('launch', launchMarks.summary());
        });
        // 诊断导出复用同一份生命周期快照；侧栏终端处理器是懒加载的，没加载就只记 loaded:false
        const TERMINAL_HANDLERS_PATH = path.join(__dirname, 'modules', 'ipc', 'terminalHandlers.js');
        diagnosticsExporter = createDiagnosticsExporter({
            app,
            BrowserWindow,
            webContents,
            getLifecycleSnapshot: buildMainLifecycleSnapshot,
            getTerminalSnapshot: () => {
                const loaded = originalRequire.cache[TERMINAL_HANDLERS_PATH];
                if (!loaded) return { loaded: false };
                const state = typeof loaded.exports?.snapshot === 'function' ? loaded.exports.snapshot() : {};
                return { loaded: true, ...state };
            },
        });
        ipcMain.handle('diagnostics:export-snapshot', async event => {
            embeddedAppSessions.assertMainRenderer(event);
            return exportDiagnosticsSnapshot();
        });
        ipcMain.handle('embedded-vchat-app:close-all', async event => {
            embeddedAppSessions.assertMainRenderer(event);
            await embeddedAppSessions.closeAll();
            return { success: true };
        });
        ipcMain.removeAllListeners('embedded-vchat-app:request-close');
        ipcMain.on('embedded-vchat-app:request-close', async event => {
            const result = await embeddedAppSessions?.closeBySender(event.sender);
            if (!result?.success) {
                console.warn('[EmbeddedApps] Rejected child close request:', result?.error || 'unknown sender');
            }
        });
        onStartupCleanup('Loom', () => loomManagerModule.getManager()?.shutdown());
        loomManager = await loomManagerModule.initialize({
            getMainWindow: () => mainWindow,
            projectRoot: PROJECT_ROOT,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            mainWindow,
            openChildWindows
        });
        desktopRemoteHandlers.initialize({ mainWindow, appDataRoot: APP_DATA_ROOT_IN_PROJECT });
        reportLauncherProgress('workspace-ready', 0.76, '工作空间与功能模块已连接');
        promptHandlers.initialize({ AGENT_DIR, APP_DATA_ROOT_IN_PROJECT });
        require('./modules/services/conversationContext').initialize({
            load: owner => owner.type === 'agent'
                ? agentConfigManager.readAgentConfig(owner.id)
                : groupChat.getAgentGroupConfig(owner.id),
            update: (owner, mutate) => owner.type === 'agent'
                ? agentConfigManager.updateAgentConfig(owner.id, mutate)
                : groupChat.mutateGroupConfig(owner.id, mutate),
            workspace: () => ({
                workspaces: workspaceHandlers.workspaceService.list(),
                activeWorkspaceId: workspaceHandlers.getActiveWorkspaceId(),
                promptSettings: workspaceHandlers.getPromptSettings(),
            }),
            rules: () => tavernHandlers.readStore(),
        });
        tavernHandlers.initialize({ APP_DATA_ROOT_IN_PROJECT, coreManaged: Boolean(
            process.env.VCPCHAT_LOCAL_CORE_WORKSPACE || process.env.VCPCHAT_CORE_REMOTE_ORIGIN ||
            fs.existsSync(path.join(APP_DATA_ROOT_IN_PROJECT, '.vcp-core', 'profile.json'))
        ) });
        onStartupCleanup('voice and speech', async () => {
            require('./modules/speechRecognizer').shutdown();
            localSttHandlers.shutdown();
            await voiceHandlers.shutdownVoiceInputEngine();
        });
        onStartupCleanup('dice listener', () => diceHandlers.stopDiceServer());
        voiceHandlers.initialize({ mainWindow, openChildWindows, settingsManager: appSettingsManager, projectRoot: PROJECT_ROOT });
        localSttHandlers.initialize({ appDataRoot: APP_DATA_ROOT_IN_PROJECT });
        // 应用功能模块拿到的宿主能力（modules/appFeatures.js 的 register(host)）
        const runtimeEntry = path.join(PROJECT_ROOT, 'modules/nativeSyncDesktopRuntime/index.js');
        const runtimeServices = {
            ipcMain, getMainWindow: () => mainWindow, BrowserWindow, nativeImage: require('electron').nativeImage,
            agentConfigManager, groupChat, tavernHandlers, fileManager, settingsManager: appSettingsManager,
            historyAuthority,
            waitForHistory: async () => {
                await chatDataServiceStartPromise;
                try {
                    historyAuthority.assertNativeAdmission();
                } catch (error) {
                    throw chatDataService?.lastStartError || error;
                }
            },
            recordStartupFailure: failure => stabilityLog.note('core-startup-failed', failure),
            isolated: Boolean(isolatedAppDataRoot),
            notifyTrustedApproval: trustedApprovalDelivery.onEvent,
            reviewCommitment: isolatedR3 ? async (context, intent) => {
                if (signatureCloud && (context.owner !== signatureCloud.ownerId ||
                    context.storageId !== signatureCloud.storageId || context.origin !== signatureCloud.origin ||
                    context.workspace !== signatureCloud.workspace || new URL(context.origin).protocol !== 'https:') ||
                    context.origin !== process.env.VCPCHAT_CORE_REMOTE_ORIGIN ||
                    context.workspace !== process.env.VCPCHAT_LOCAL_CORE_WORKSPACE ||
                    (!signatureCloud && !/^https:\/\/127\.0\.0\.1:\d+$/.test(context.origin)) || !context.current()) {
                    throw Object.assign(Error(), {code:'CORE_CONNECTION_CHANGED'});
                }
                if (intent?.kind !== 'identity') return reviewCommitment(context, intent);
                if (isApprovalWindowForeground()) await prepareHumanClientIdentity();
                return {};
            } : dailyReview,
            withCorePairing: configure => nativeConnections.withCorePairing(configure),
            invalidateAgentCaches: () => require('./modules/ipc/agentHandlers').invalidateCaches(),
        };
        onStartupCleanup('app features and sync', async () => {
            nativeSyncLifecycle?.beginShutdown();
            try { await nativeSyncLifecycle?.close(); }
            finally { await appFeatures.disposeAll(); }
        });
        appFeatures.registerAll({
            auxiliaryApps: async () => await pairedApps.configured() ? { chat: pairedApps.chat } : null,
            readWarpedField: async route => await pairedApps.configured()
                ? pairedApps.request('/warped-field-atlas'+route,{signal:AbortSignal.timeout(60000)}) : null,
            hooks: hostHooks,
            tts: sovitsHandlers,
            stt: localSttHandlers,
            mainWindow,
            projectRoot: PROJECT_ROOT,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            agentDir: AGENT_DIR,
            // 读服务器设置；写话题时与其他写入串行、用插件建话题的同一套助手操作
            readSettings: () => appSettingsManager.readSettings(),
            historyQueue: () => historyMutationQueue,
            agentOps: () => pluginAgentOperationService,
        }, new Map([[runtimeEntry, runtimeServices]]));
        nativeSyncLifecycle = appFeatures.getHandle('NativeSyncDesktopRuntime');

        // Fetch models in the background and notify the renderer when done.
        console.log('[Main] Fetching models in the background...');
        fetchAndCacheModels().then(({ models, generation }) => {
            if (generation === modelFetchGeneration && mainWindow && !mainWindow.isDestroyed()) {
                console.log('[Main] Background model fetch complete. Notifying renderer.');
                mainWindow.webContents.send('models-updated', models);
            }
        }).catch(error => {
            console.error('[Main] Background model fetch failed:', error);
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('models-update-failed', error.message);
            }
        });

        ipcMain.on('minimize-to-tray', () => {
            if (mainWindow) {
                // A Tray object does not prove a visible Linux tray host exists.
                if (process.platform === 'linux') mainWindow.minimize();
                else mainWindow.hide();
            }
        });

        // 分布式服务由渲染器正式就绪点触发；不要在首屏关键路径中启动
        // VCPMobileSync 索引、插件发现和网络监听。

        app.on('activate', () => {
            if (isFinalizingQuit || app.isQuitting) return;
            // On macOS, re-show the main window when the dock icon is clicked.
            if (mainWindow && !mainWindow.isDestroyed()) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                if (!mainWindow.isVisible()) {
                    mainWindow.show();
                }
                mainWindow.focus();
            }
            // If the main window has been closed (mainWindow is null), create a new one.
            else if (startupFinished && !isFinalizingQuit && BrowserWindow.getAllWindows().length === 0) {
                createWindow();
            }
        });

        if (process.platform !== 'darwin') {
            globalShortcut.register('Control+Shift+I', () => {
                toggleDevToolsForWindow(BrowserWindow.getFocusedWindow());
            });
        }

        const noteMiniShortcutRegistered = process.env.VCPCHAT_E2E_TEST === '1' || globalShortcut.register('Super+Alt+Z', () => {
            notesHandlers.createOrFocusNoteMiniWindow();
        });
        if (!noteMiniShortcutRegistered) {
            console.warn('[Main] Failed to register global shortcut: Super+Alt+Z');
        }

        // 移除全局 Command+Q 快捷键，改用标准的应用程序菜单

        // 全局快捷键 'CommandOrControl+Shift+N' 已通过菜单栏实现

        // --- Music Player IPC Handlers are now in modules/ipc/musicHandlers.js ---


        // --- Assistant IPC Handlers are now in modules/ipc/assistantHandlers.js ---

        // --- Theme IPC Handlers are now in modules/ipc/themeHandlers.js ---

        // --- Platform Info IPC Handler ---
        ipcMain.handle('get-platform', () => {
            return process.platform;
        });

        // Scriptorium 不再预热，由 loadDocxHandlers() 在首次使用时按需加载。
        reportLauncherProgress('renderer-loading', 0.9, '正在绘制聊天界面');
        const macUpdate = process.platform === 'darwin' && app.isPackaged &&
            /^mac-(upgrade|restore)-/.test(managedBootstrapOperationId || '');
        if (macUpdate) {
            macUpdateVerified = await require('./modules/bootstrap/mac-update.cjs').checkStartup({
                profile: APP_DATA_ROOT_IN_PROJECT, nativeSyncLifecycle, chatDataService,
                buildId: process.env.VCPCHAT_BUILD_ID
            });
        }
        await loadStartupSurface({ window: mainWindow, load: loadMainWindow, waitForMainRenderer: true });
        if (historyRequired) historyAuthority.assertNativeAdmission();
        if (!finishStartup({ mainWindow: 'visible', preload: 'ready', renderer: 'ready' })) return;
        markMainRendererStable();
        if (ownsProfileLock && (app.isPackaged || process.platform === 'darwin')) {
            // Only the owned, opt-in installation is eligible on normal launches.
            // Isolated source tests retain their explicit directory.
            void (async () => {
                const getAccess = async () => nativeSyncLifecycle?.getNativeWsAccess();
                const stopping = () => isFinalizingQuit || app.isQuitting;
                if (app.isPackaged) {
                    browserShare = require('./modules/services/browserShare/registration.cjs').controller({
                        app, profile: APP_DATA_ROOT_IN_PROJECT,
                        // Windows and Linux daily launchers explicitly select their original Profile.
                        daily: process.platform === 'darwin' ? macDailyProfile : true,
                        macCloud: Boolean(cloud), getAccess, stopping
                    });
                    await browserShare.start();
                } else if (process.env.VCPCHAT_BROWSER_BRIDGE_DIR) {
                    const host = await require('./modules/services/browserShare/desktop.cjs').start({
                        directory: process.env.VCPCHAT_BROWSER_BRIDGE_DIR, getAccess
                    });
                    if (stopping()) host.close();
                    else app.once('will-quit', () => host.close());
                }
            })().catch(() => console.warn('[Main] BROWSER_SHARE_UNAVAILABLE'));
        }
        assistantHandlers.restoreSelectionListener();
        setImmediate(() => {
            startDistributedServerAfterRenderer()?.catch(error => {
                console.error('[Main] Optional native connections failed:', error);
            });
        });

        if (isAutoOpenDesktop) {
            desktopHandlers.openDesktopWindow().catch(error => console.warn('[Main] Desktop window could not open:', error));
        }
    }).catch(error => {
        if (!startupFinished) return failStartup(error);
        console.error('[Main] Post-startup task failed:', error);
    });

    // --- Python Execution IPC Handler ---
    const isPythonViewer = createApplicationSenderGuard({ pages: ['modules/text-viewer.html', 'Canvasmodules/canvas.html'] });
    ipcMain.handle('execute-python-code', (event, code) => {
        if (!isPythonViewer(event)) throw Object.assign(new Error('PYTHON_VIEWER_REQUIRED'), { code: 'PYTHON_VIEWER_REQUIRED' });
        if (typeof code !== 'string' || Buffer.byteLength(code, 'utf8') > 1024 * 1024) throw Object.assign(new Error('INVALID_PYTHON_CODE'), { code: 'INVALID_PYTHON_CODE' });
        return new Promise((resolve) => {
            // Use '-u' for unbuffered output and set PYTHONIOENCODING for proper UTF-8 handling
            const pythonProcess = spawn('python', ['-u'], {
                env: { ...process.env, PYTHONIOENCODING: 'UTF-8' },
                maxBuffer: 10 * 1024 * 1024 // Increase buffer to 10MB
            });

            let stdout = '';
            let stderr = '';

            pythonProcess.stdout.on('data', (data) => {
                stdout += data.toString();
            });

            pythonProcess.stderr.on('data', (data) => {
                stderr += data.toString();
            });

            pythonProcess.on('close', (exitCode) => {
                console.log(`Python process exited with code ${exitCode}`);
                console.log('Python stdout:', stdout); // Log full stdout
                console.log('Python stderr:', stderr); // Log full stderr
                resolve({ stdout, stderr });
            });

            pythonProcess.on('error', (err) => {
                console.error('Failed to start Python process:', err);
                // Resolve with an error message in stderr, so the frontend can display it
                resolve({ stdout: '', stderr: `Failed to start python process. Please ensure Python is installed and accessible in your system's PATH. Error: ${err.message}` });
            });

            // Write the code to the process's standard input and close it
            pythonProcess.stdin.write(code);
            pythonProcess.stdin.end();
        });
    });

    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') {
            app.quit();
        }
    });

    app.on('before-quit', async (event) => {
        if (quitCleanupSettled) {
            return;
        }

        // Every quit request must wait for the one shared cleanup attempt.
        event.preventDefault();
        if (isFinalizingQuit) {
            return;
        }
        if (!startupFinished) {
            startupQuitRequested = true;
            return;
        }
        isFinalizingQuit = true;

        let wasAlreadyClosing = false;
        try {
            wasAlreadyClosing = quitAdmission.begin();
            if (!await prepareProjectForgeQuit()) {
                keepCore = false;
                app.emit('vcp:update-cancelled');
                if (!wasAlreadyClosing) quitAdmission.resume();
                app.isQuitting = false;
                isFinalizingQuit = false;
                return;
            }
            await performQuitCleanup();
            quitCleanupSettled = true;
            app.quit();
        } catch (error) {
            app.emit('vcp:update-cancelled');
            keepCore = false;
            // Keep every window and the original instance. A proven pre-teardown
            // busy refusal reopens admission; partial cleanup failures remain closed.
            isFinalizingQuit = false;
            app.isQuitting = false;
            if (mainWindow && !mainWindow.isDestroyed()) {
                if (mainWindow.isMinimized()) mainWindow.restore();
                mainWindow.show();
                mainWindow.focus();
            }
            if (error.shutdownUnchanged && !wasAlreadyClosing) {
                await cancelProjectForgeQuit();
                quitAdmission.resume();
            }
            console.warn('[Main] Quit cancelled because cleanup did not complete:', error);
        }
    });

    app.on('will-quit', () => {
        if (isolatedR3 && quitCleanupSettled && keepCore) {
            try {
                fs.writeFileSync(path.join(APP_DATA_ROOT_IN_PROJECT, '.keep-core'), 'yes', {flag:'wx', mode:0o600});
            } catch (error) {
                console.warn('[R3] Could not request background operation', error.code);
                dialog.showErrorBox('无法保持后台', '未能保存后台选择。请从隔离启动器核对运行状态。');
            }
        }
        trustedApprovalDelivery.clear();
        // 0. Clean up the ready signal file for the native splash screen
        removeNativeSplashReady();

        // 只释放用过的侧栏领域，没激活过的不会为了退出而加载
        domainActivator.disposeAll({ final: true });
        stateSubscriptions.dispose();

        // 1. 停止所有底层监听器
        console.log('[Main] App is quitting. Stopping all listeners...');
        assistantHandlers.stopSelectionListener();
        assistantHandlers.stopMouseListener();

        // 2. 注销所有全局快捷键
        globalShortcut.unregisterAll();
        console.log('[Main] All global shortcuts unregistered.');

        // 3. Stop the speech recognizer
        const speechRecognizer = require('./modules/speechRecognizer');
        speechRecognizer.shutdown(); // Use the new shutdown function to close the browser

        // 4. 关闭WebSocket连接
        nativeConnections?.disposeRecovery();
        nativeConnections?.disconnectNotifications();

        // 5. Distributed server cleanup is handled in before-quit.

        // 6. Stop the dice server
        diceHandlers.stopDiceServer();

        // 7. Audio engine cleanup is handled in before-quit.

        // 8. 强制销毁所有窗口
        console.log('[Main] Destroying all open windows...');
        BrowserWindow.getAllWindows().forEach(win => {
            if (win && !win.isDestroyed()) {
                win.destroy();
            }
        });
    });

    // --- Helper Functions ---

    function formatTimestampForFilename(timestamp) {
        const date = new Date(timestamp);
        const year = date.getFullYear();
        const month = (date.getMonth() + 1).toString().padStart(2, '0');
        const day = date.getDate().toString().padStart(2, '0');
        const hours = date.getHours().toString().padStart(2, '0');
        const minutes = date.getMinutes().toString().padStart(2, '0');
        const seconds = date.getSeconds().toString().padStart(2, '0');
        return `${year}${month}${day}_${hours}${minutes}${seconds}`;
    }

    // --- IPC Handlers ---
    // open-external-link handler is now in modules/ipc/fileDialogHandlers.js

    // The getAgentConfigById helper function has been moved to agentHandlers.js

    // VCP Server Communication is now handled in modules/ipc/chatHandlers.js

    // Compatibility entry points share the same saved-settings lifecycle.
    ipcMain.on('connect-vcplog', event => {
        if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
        nativeConnections?.apply().catch(() => console.warn('[Main] NATIVE_CONNECTION_APPLY_FAILED'));
    });
    ipcMain.on('disconnect-vcplog', event => {
        if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
        nativeConnections?.disconnectNotifications();
    });

    ipcMain.on('send-vcplog-message', (event, data) => {
        // Core approvals require an actual server acknowledgement. The
        // fire-and-forget compatibility IPC must not bypass that contract.
        if (vcpLogWebSocket?.coreWs) {
            if (!mainWindow || mainWindow.isDestroyed() || event?.sender !== mainWindow.webContents) return;
            void require('./modules/services/coreWsClient.cjs').sendCoreApproval(vcpLogWebSocket, data).then(result => {
                if (result.accepted) groupChat.noteToolApprovalMessage?.(data);
            });
            return;
        }
        if (vcpLogWebSocket && vcpLogWebSocket.readyState === 1) { // 1 is WebSocket.OPEN
            console.log('VCPLog 发送消息:', data);
            vcpLogWebSocket.send(JSON.stringify(data));
            groupChat.noteToolApprovalMessage?.(data);
        } else {
            console.warn('VCPLog WebSocket 未连接或未就绪，无法发送消息:', data);
        }
    });

    ipcMain.removeHandler('send-vcplog-message-confirmed');
    ipcMain.handle('send-vcplog-message-confirmed', async (event, data) => {
        if (!mainWindow || mainWindow.isDestroyed() || event?.sender !== mainWindow.webContents) {
            return { success: false, code: 'VCPLOG_TRUSTED_CLIENT_REQUIRED' };
        }
        if (!vcpLogWebSocket || vcpLogWebSocket.readyState !== 1) {
            return { success: false, code: 'VCPLOG_NOT_CONNECTED' };
        }
        if (data?.coreDeviceApproval === true && !vcpLogWebSocket.coreWs) {
            return { success: false, accepted: false, code: 'CORE_WS_CONNECTION_CHANGED' };
        }
        if (vcpLogWebSocket.coreWs) {
            const result = await require('./modules/services/coreWsClient.cjs').sendCoreApproval(vcpLogWebSocket, data);
            if (result.accepted) groupChat.noteToolApprovalMessage?.(data);
            return result;
        }
        let payload;
        try {
            payload = JSON.stringify(data);
        } catch {
            return { success: false, code: 'VCPLOG_MESSAGE_INVALID' };
        }
        return await new Promise(resolve => {
            let settled = false;
            const finish = result => {
                if (settled) return;
                settled = true;
                resolve(result);
            };
            const timer = setTimeout(
                () => finish({ success: false, code: 'VCPLOG_SEND_TIMEOUT' }),
                5000
            );
            timer.unref?.();
            try {
                vcpLogWebSocket.send(payload, error => {
                    clearTimeout(timer);
                    if (error) {
                        finish({ success: false, code: 'VCPLOG_SEND_FAILED' });
                        return;
                    }
                    finish({ success: true, queued: true });
                });
            } catch {
                clearTimeout(timer);
                finish({ success: false, code: 'VCPLOG_SEND_FAILED' });
            }
        });
    });

}
ipcMain.handle('export-topic-as-markdown', async (event, exportData) => {
    const { topicName, markdownContent } = exportData;

    if (!topicName || !markdownContent) {
        return { success: false, error: '缺少导出所需的必要信息（话题名称或内容）。' };
    }

    // 1. Show Save Dialog
    const safeTopicName = topicName.replace(/[/\\?%*:|"<>]/g, '-');
    const defaultFileName = `${safeTopicName}-${formatTimestampForFilename(Date.now())}.md`;
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
        title: '导出话题为 Markdown',
        defaultPath: defaultFileName,
        filters: [
            { name: 'Markdown 文件', extensions: ['md'] },
            { name: '所有文件', extensions: ['*'] }
        ]
    });

    if (canceled || !filePath) {
        return { success: false, error: '用户取消了导出操作。' };
    }

    // 2. Write to File
    try {
        await fs.writeFile(filePath, markdownContent, 'utf8');
        shell.showItemInFolder(filePath); // Open the folder containing the file
        return { success: true, path: filePath };
    } catch (e) {
        console.error(`[Export] 写入Markdown文件失败:`, e);
        return { success: false, error: `写入文件失败: ${e.message}` };
    }
});

// --- Group Chat Interrupt Handler ---
ipcMain.handle('interrupt-group-request', (event, messageId) => {
    console.log(`[Main] Received interrupt-group-request for messageId: ${messageId}`);
    if (groupChat && typeof groupChat.interruptGroupRequest === 'function') {
        return groupChat.interruptGroupRequest(messageId);
    } else {
        console.error('[Main] groupChat module or interruptGroupRequest function is not available.');
        return { success: false, error: 'Group chat module not initialized correctly.' };
    }
});

// --- Desktop Remote Control, Canvas Control, and Flowlock Control handlers ---
// These have been modularized into modules/ipc/desktopRemoteHandlers.js
// They are injected into the DistributedServer via desktopRemoteHandlers.handleDesktopRemoteControl, etc.
