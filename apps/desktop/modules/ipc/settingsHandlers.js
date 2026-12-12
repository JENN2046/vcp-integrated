// modules/ipc/settingsHandlers.js
const { ipcMain, nativeTheme } = require('electron');
const fs = require('fs-extra');
const path = require('path');
const AgentConfigManager = require('../utils/agentConfigManager');
const themeHandlers = require('./themeHandlers');
const { settingsForRenderer, settingsResultForRenderer } = require('./settingsProjection.cjs');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('./applicationSender');

let publishPluginManagerNativeStatus = () => {};

/**
 * Initializes settings and theme related IPC handlers.
 * @param {object} paths - An object containing required paths.
 * @param {string} paths.SETTINGS_FILE - The path to the settings.json file.
 * @param {string} paths.USER_AVATAR_FILE - The path to the user_avatar.png file.
 * @param {string} paths.AGENT_DIR - The path to the agents directory.
 * @param {object} paths.settingsManager - The AppSettingsManager instance.
 */
function initialize(paths) {
    const { SETTINGS_FILE, USER_AVATAR_FILE, AGENT_DIR, settingsManager, agentConfigManager, mainWindow } = paths;
    const nativeConnections = paths.nativeConnections;
    const getMainWindow = typeof paths.getMainWindow === 'function' ? paths.getMainWindow : () => mainWindow;
    const nativeClientAllowed = createApplicationSenderGuard({
        projectRoot: paths.projectRoot,
        getWebContents: () => resolveWindowWebContents(getMainWindow)
    });
    const pluginManagerAllowed = paths.isPluginManagerSenderAllowed || (() => false);
    const pluginManagers = new Set();
    publishPluginManagerNativeStatus = status => {
        for (const sender of pluginManagers) {
            if (pluginManagerAllowed({ sender, senderFrame: sender.mainFrame })) sender.send('native-connections:status', status);
        }
    };
    ipcMain.handle('native-connections:get-status', async event => {
        if (pluginManagerAllowed(event)) {
            const { sender } = event;
            if (!pluginManagers.has(sender)) {
                pluginManagers.add(sender);
                sender.once('destroyed', () => pluginManagers.delete(sender));
            }
        } else if (!nativeClientAllowed(event)) return { success: false, code: 'NATIVE_CONNECTION_TRUSTED_CLIENT_REQUIRED' };
        return nativeConnections ? nativeConnections.getStatus()
            : { success: false, code: 'NATIVE_CONNECTIONS_UNAVAILABLE' };
    });
    ipcMain.handle('native-connections:apply', async (event, channels) => {
        if (!nativeClientAllowed(event)) return { success: false, applied: false, code: 'NATIVE_CONNECTION_TRUSTED_CLIENT_REQUIRED' };
        if (channels === 'network-restored' && nativeConnections?.recover) {
            return nativeConnections.recover();
        }
        if (channels !== undefined && (!Array.isArray(channels) || !channels.length || channels.length > 2
            || channels.some(kind => kind !== 'notification' && kind !== 'distributed')
            || new Set(channels).size !== channels.length)) {
            return { success: false, applied: false, code: 'NATIVE_CONNECTION_CHANNEL_INVALID' };
        }
        if (!nativeConnections) return { success: false, applied: false, code: 'NATIVE_CONNECTIONS_UNAVAILABLE' };
        return channels === undefined ? nativeConnections.apply() : nativeConnections.apply(channels);
    });
    ipcMain.handle('native-connections:set-distributed', async (event, enabled) => {
        if (!pluginManagerAllowed(event)) return { success: false, saved: false, code: 'NATIVE_CONNECTION_TRUSTED_CLIENT_REQUIRED' };
        if (typeof enabled !== 'boolean' || !nativeConnections || !settingsManager) return { success: false, saved: false };
        try {
            const status = enabled ? await nativeConnections.getStatus() : null;
            if (enabled && !status?.distributed) return { success: false, saved: false };
            const result = await settingsManager.updateSettings(settings => {
                if (enabled && status.authMode === 'core' && !['core', 'legacy'].includes(settings.nativeWsAuthMode)) {
                    // A pre-Core default is not notification consent.
                    return { ...settings, nativeWsAuthMode: 'core', enableVcpNotifications: false, enableDistributedServer: true };
                }
                return { ...settings, enableDistributedServer: enabled };
            });
            if (!result?.success) return { success: false, saved: false };
        } catch {
            return { success: false, saved: false };
        }
        return { ...await nativeConnections.apply(['distributed']), saved: true };
    });
    const refreshNativeStatus = () => Promise.resolve()
        .then(() => nativeConnections?.refreshStatus?.()).catch(() => {});
    settingsManager?.on?.('settings-updated', settings => {
        nativeConnections?.noteSettingsSaved(settings);
        void refreshNativeStatus();
    });
    settingsManager?.startExternalWatcher?.();
    settingsManager?.on?.('settings-external-updated', payload => {
        void refreshNativeStatus();
        const targetWindow = getMainWindow();
        const contents = targetWindow?.webContents;
        if (contents && !targetWindow.isDestroyed?.() && !contents.isDestroyed?.()) {
            contents.send('settings-external-updated', settingsResultForRenderer(payload));
        }
    });
    const APP_DATA_DIR = path.dirname(SETTINGS_FILE);
    const LEGACY_USER_AVATAR_FILE = path.join(APP_DATA_DIR, 'user_avatar.png');
    const WEBINDEX_MODEL_FILE = path.join(APP_DATA_DIR, 'webindexmodel.json');
    const TRANSLATOR_SETTING_FILE = path.join(APP_DATA_DIR, 'translatorsetting.json');

    // Translator Settings Management
    ipcMain.handle('load-translator-settings', async () => {
        const defaultTranslatorSettings = {
            models: {
                fast: 'gemini-3.1-flash-lite-preview',
                balanced: 'gemini-3-flash-preview',
                quality: 'gemini-3.1-pro'
            },
            stream: false
        };

        try {
            if (!await fs.pathExists(TRANSLATOR_SETTING_FILE)) {
                return {
                    success: true,
                    exists: false,
                    path: TRANSLATOR_SETTING_FILE,
                    settings: defaultTranslatorSettings
                };
            }

            const savedSettings = await fs.readJson(TRANSLATOR_SETTING_FILE);
            const mergedSettings = {
                ...defaultTranslatorSettings,
                ...savedSettings,
                models: {
                    ...defaultTranslatorSettings.models,
                    ...(savedSettings?.models || {})
                },
                stream: Boolean(savedSettings?.stream)
            };

            return {
                success: true,
                exists: true,
                path: TRANSLATOR_SETTING_FILE,
                settings: mergedSettings
            };
        } catch (error) {
            console.error('读取 translatorsetting.json 失败:', error);
            return {
                success: false,
                error: error.message,
                path: TRANSLATOR_SETTING_FILE,
                settings: defaultTranslatorSettings
            };
        }
    });

    ipcMain.handle('save-translator-settings', async (event, settings) => {
        try {
            const normalizedSettings = {
                models: {
                    fast: String(settings?.models?.fast || 'gemini-3.1-flash-lite-preview').trim(),
                    balanced: String(settings?.models?.balanced || 'gemini-3-flash-preview').trim(),
                    quality: String(settings?.models?.quality || 'gemini-3.1-pro').trim()
                },
                stream: Boolean(settings?.stream),
                updatedAt: new Date().toISOString()
            };

            await fs.ensureDir(APP_DATA_DIR);
            await fs.writeJson(TRANSLATOR_SETTING_FILE, normalizedSettings, { spaces: 2 });

            return {
                success: true,
                path: TRANSLATOR_SETTING_FILE,
                settings: normalizedSettings
            };
        } catch (error) {
            console.error('保存 translatorsetting.json 失败:', error);
            return { success: false, error: error.message, path: TRANSLATOR_SETTING_FILE };
        }
    });

    // Settings Management
    ipcMain.handle('load-settings', async () => {
        try {
            const settings = await settingsManager.readSettings();
            // Revision must describe only durable settings.json content. The
            // avatar URL below is a transient file URL with a cache-busting
            // timestamp and must never participate in CAS identity.
            const durableRevision = settingsManager.getRevision(settings);
            
            // Check for user avatar
            const avatarFile = await fs.pathExists(USER_AVATAR_FILE)
                ? USER_AVATAR_FILE
                : (await fs.pathExists(LEGACY_USER_AVATAR_FILE) ? LEGACY_USER_AVATAR_FILE : null);
            if (avatarFile) {
                settings.userAvatarUrl = `file://${avatarFile}?t=${Date.now()}`;
            } else {
                settings.userAvatarUrl = null; // Or a default path
            }
            
            settings.__vcpSettingsRevision = durableRevision;
            return settingsForRenderer(settings);
        } catch (error) {
            console.error('加载设置失败:', error);
            return {
                error: error.message,
                sidebarWidth: 260,
                notificationsSidebarWidth: 300,
                userAvatarUrl: null,
                enableDistributedServerLogs: false // 修复：确保错误情况下也有默认值
            };
        }
    });

    ipcMain.handle('save-settings', async (event, settings) => {
        try {
            const payload = settings || {};
            const operationId = payload.operationId || payload.__vcpSettingsOperationId;
            const expectedRevision = payload.expectedRevision;
            const patch = payload.__vcpSettingsPatch;
            const ops = payload.__vcpSettingsOps;
            if (payload.__vcpSessionOnly === true) {
                if (expectedRevision !== undefined || Object.keys(payload).some(key => !['__vcpSessionOnly', '__vcpSettingsOps'].includes(key))) {
                    throw new Error('Session-only save cannot include global settings');
                }
                return settingsResultForRenderer(await settingsManager.updateSettings({ __vcpSettingsOps: ops }, { sessionOnly: true }));
            }
            const owned = new Set(['userAvatarUrl', 'combinedItemOrder', 'agentOrder', 'workspaces', 'activeWorkspaceId', 'workspacePromptSettings']);
            if (Array.isArray(ops) && ops.some(op => owned.has(op?.path?.[0]))) {
                throw new Error('General settings operations cannot change a field owned by a dedicated IPC');
            }
            // User avatar URL is handled by 'save-user-avatar', remove it from general settings to avoid saving a file path
            // Also protect order fields from being accidentally overwritten by stale renderer snapshots.
            // workspaces / activeWorkspaceId / workspacePromptSettings 只由 workspaces:* IPC 写入，同样不接受渲染进程快照覆盖。
            const source = patch && typeof patch === 'object' ? patch : payload;
            const { userAvatarUrl, combinedItemOrder, agentOrder, workspaces, activeWorkspaceId, workspacePromptSettings, __vcpSettingsPatch, __vcpSettingsOps, __vcpSettingsOperationId, expectedRevision: ignoredRevision, operationId: ignoredOperationId, ...settingsToSave } = source;

            // 确保 flowlockContinueDelay 是一个有效的数字
            if ('flowlockContinueDelay' in settingsToSave
                && (typeof settingsToSave.flowlockContinueDelay !== 'number' || isNaN(settingsToSave.flowlockContinueDelay))) {
                settingsToSave.flowlockContinueDelay = 5; // 如果无效，则设置为默认值
            }

            const PROTECTED_SETTINGS_ROOT_KEYS = new Set(['userAvatarUrl', 'combinedItemOrder', 'agentOrder', 'workspaces', 'activeWorkspaceId', 'workspacePromptSettings']);
            const safeOps = Array.isArray(ops)
                ? ops.filter(op => !(op && Array.isArray(op.path) && op.path.length > 0 && PROTECTED_SETTINGS_ROOT_KEYS.has(op.path[0])))
                : null;
            const result = await settingsManager.updateSettings(safeOps ? { __vcpSettingsOps: safeOps } : settingsToSave, { expectedRevision, operationId });
            return settingsResultForRenderer(result);
        } catch (error) {
            console.error('保存设置失败:', error);
            return { success: false, status: error?.code === 'SETTINGS_CONFLICT' ? 'conflict' : 'failed', code: error?.code, expectedRevision: error?.expectedRevision, currentRevision: error?.currentRevision, operationId: settings?.operationId || settings?.__vcpSettingsOperationId, error: error.message };
        }
    });

    // New IPC Handler to save calculated avatar color
    ipcMain.handle('save-avatar-color', async (event, payload) => {
        const { type, id, color } = payload || {};
        // Reject before either the manager or fallback cleanup can select a path.
        if (type === 'agent') {
            try { AgentConfigManager.validateId(id); } catch {
                return { success: false, code: 'INVALID_AGENT_ID', error: 'Invalid Agent ID for saving avatar color.' };
            }
        }
        try {
            if (type === 'user') {
                const result = await settingsManager.updateSettings(settings => ({
                    ...settings,
                    userAvatarCalculatedColor: color
                }));
                console.log(`[Main] User avatar color saved: ${color}`);
                return settingsResultForRenderer(result);
            } else if (type === 'agent' && id) {
                if (agentConfigManager) {
                    const result = await agentConfigManager.updateAgentConfig(id, config => ({
                        ...config,
                        avatarCalculatedColor: color
                    }));
                    console.log(`[Main] Agent ${id} avatar color saved: ${color}`);
                    return result;
                } else {
                    // 回退到原来的方式（为了兼容性）
                    const configPath = path.join(AGENT_DIR, id, 'config.json');
                    if (await fs.pathExists(configPath)) {
                        let agentConfig;
                        // 修复：如果解析失败，应抛出错误而不是创建一个不完整的对象
                        // 这可以防止意外覆盖整个配置文件
                        try {
                            agentConfig = await fs.readJson(configPath);
                        } catch (parseError) {
                            console.error(`[Main] Error parsing agent config for ${id} to save avatar color:`, parseError);
                            return { success: false, error: `Failed to read agent config for ${id}: ${parseError.message}` };
                        }
                        
                        agentConfig.avatarCalculatedColor = color;
                        
                        // 使用安全的文件写入方式
                        const tempConfigPath = configPath + '.tmp';
                        await fs.writeJson(tempConfigPath, agentConfig, { spaces: 2 });
                        
                        // 验证写入的文件是否正确
                        const verifyContent = await fs.readFile(tempConfigPath, 'utf8');
                        JSON.parse(verifyContent);
                        
                        // 如果验证成功，再重命名为正式文件
                        await fs.move(tempConfigPath, configPath, { overwrite: true });
                        
                        console.log(`[Main] Agent ${id} avatar color saved: ${color}`);
                        return { success: true };
                    } else {
                        return { success: false, error: `Agent config for ${id} not found.` };
                    }
                }
            }
            return { success: false, error: 'Invalid type or missing ID for saving avatar color.' };
        } catch (error) {
            console.error('Error saving avatar color:', error);
            
            // 清理可能存在的临时文件 for agent (只在没有agentConfigManager时需要)
            if (type === 'agent' && id && !agentConfigManager) {
                const tempConfigPath = path.join(AGENT_DIR, id, 'config.json') + '.tmp';
                if (await fs.pathExists(tempConfigPath)) {
                    await fs.remove(tempConfigPath).catch(() => {});
                }
            }
            
            return { success: false, error: error.message };
        }
    });

    ipcMain.handle('load-webindex-models', async () => {
        try {
            if (!await fs.pathExists(WEBINDEX_MODEL_FILE)) {
                return {
                    success: true,
                    exists: false,
                    path: WEBINDEX_MODEL_FILE,
                    models: [],
                    defaults: [],
                    remoteVoices: [],
                    mergedVoiceOptions: []
                };
            }

            const payload = await fs.readJson(WEBINDEX_MODEL_FILE);

            const defaults = Array.isArray(payload?.defaults) ? payload.defaults : [];
            const remoteVoices = Array.isArray(payload?.remoteVoices) ? payload.remoteVoices : [];
            const mergedVoiceOptions = Array.isArray(payload?.mergedVoiceOptions)
                ? payload.mergedVoiceOptions
                : [...defaults, ...remoteVoices];

            const legacyModels = Array.isArray(payload?.models) ? payload.models : [];
            const normalizedLegacyModels = legacyModels.flatMap(model => {
                if (Array.isArray(model?.mergedVoiceOptions) && model.mergedVoiceOptions.length) {
                    return model.mergedVoiceOptions;
                }
                const legacyDefaults = Array.isArray(model?.defaults) ? model.defaults : [];
                const legacyRemoteVoices = Array.isArray(model?.remoteVoices) ? model.remoteVoices : [];
                return [...legacyDefaults, ...legacyRemoteVoices];
            });

            return {
                success: true,
                exists: true,
                path: WEBINDEX_MODEL_FILE,
                models: mergedVoiceOptions.length ? mergedVoiceOptions : normalizedLegacyModels,
                defaults,
                remoteVoices,
                mergedVoiceOptions: mergedVoiceOptions.length ? mergedVoiceOptions : normalizedLegacyModels,
                updatedAt: payload?.updatedAt || null,
                source: payload?.source || 'unknown',
                providerUrl: payload?.providerUrl || null,
                modelId: payload?.modelId || null
            };
        } catch (error) {
            console.error('读取 webindexmodel.json 失败:', error);
            return {
                success: false,
                error: error.message,
                path: WEBINDEX_MODEL_FILE,
                models: [],
                defaults: [],
                remoteVoices: [],
                mergedVoiceOptions: []
            };
        }
    });

    // Theme control
    ipcMain.on('set-theme', async (event, theme) => {
        if (theme === 'light' || theme === 'dark') {
            nativeTheme.themeSource = theme;
            console.log(`[Main] Theme source explicitly set to: ${theme}`);
            
            try {
                const result = await settingsManager.updateSettings(settings => ({
                    ...settings,
                    currentThemeMode: theme,
                    themeLastUpdated: Date.now()
                }));
                console.log(`[Main] Settings.json safely updated: currentThemeMode=${theme}, themeLastUpdated=${Date.now()}`);
                themeHandlers.broadcastThemeUpdate(theme);
            } catch (error) {
                console.error('[Main] Error updating settings.json for theme change:', error);
                console.error('[Main] Theme change in nativeTheme was successful, but settings.json update failed');
                themeHandlers.broadcastThemeUpdate(theme);
            }
        }
    });
    
    // recoverSettingsFromCorruptedFile 已由 SettingsManager 处理，无需此函数
}

module.exports = {
    initialize, publishNativeStatus: status => publishPluginManagerNativeStatus(status)
};
