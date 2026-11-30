'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { constants } = require('node:fs');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('../ipc/applicationSender');

const channel = 'native-sync:desktop-status';
const openStatus = 'native-sync:show-profile-status';
const configureChannel = 'native-sync:configure-core-connection';
const safeErrorCode = error => typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code : 'PROFILE_STATUS_UNAVAILABLE';

function normalizeCoreConnection(input) {
    const invalid = code => Object.assign(Error(code), { code });
    if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !['origin', 'pairCode'].includes(key)) ||
        typeof input.origin !== 'string' || input.pairCode !== undefined && typeof input.pairCode !== 'string') {
        throw invalid('INVALID_CORE_CONNECTION');
    }
    let url;
    try { url = new URL(input.origin.trim()); } catch { throw invalid('CORE_REMOTE_HTTPS_ORIGIN_REQUIRED'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw invalid('CORE_REMOTE_HTTPS_ORIGIN_REQUIRED');
    }
    const pairCode = (input.pairCode || '').trim();
    if (pairCode.length > 256) throw invalid('INVALID_CORE_CONNECTION');
    return { origin: url.origin, pairCode };
}

async function readConnection(appDataRoot) {
    const dir = path.join(appDataRoot, '.native-sync');
    const file = path.join(dir, 'connection.json');
    try {
        if (!(await fs.lstat(dir)).isDirectory()) throw Error('Invalid profile directory');
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536) throw Error('Invalid profile file');
        const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        try {
            const opened = await handle.stat();
            if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) {
                throw Error('Profile file changed');
            }
            const bytes = Buffer.alloc(65537);
            let length = 0;
            while (length < bytes.length) {
                const read = await handle.read(bytes, length, bytes.length - length, length);
                if (!read.bytesRead) break;
                length += read.bytesRead;
            }
            if (length > 65536) throw Error('Invalid profile size');
            const config = JSON.parse(bytes.toString('utf8', 0, length));
            if (typeof config?.enabled !== 'boolean') throw Error('Invalid connection');
            const space = config.sharedSpaceId;
            if (space !== undefined && (typeof space !== 'string' || !/^[A-Za-z0-9_-]{1,96}$/.test(space))) {
                throw Error('Invalid shared space');
            }
            return { configured: true, enabled: config.enabled, sharedSpaceId: config.sharedSpaceId ?? null };
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (error.code === 'ENOENT') return { configured: false, enabled: null, sharedSpaceId: null };
        throw error;
    }
}

async function readProfileStatus(host) {
    const connection = await readConnection(host.appDataRoot);
    const settings = await host.readSettings();
    let serverOrigin = null;
    if (settings?.vcpServerUrl) {
        const url = new URL(settings.vcpServerUrl);
        if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw Error('Invalid server');
        serverOrigin = url.origin;
    }
    return { ...connection, serverOrigin };
}

function registerDesktopStatus(host, ipcMain, { integrated = false, getWindow = () => host.mainWindow,
    getSessionStatus, getConnectionMetadata, getConnectionSnapshot, configureCoreConnection } = {}) {
    const allowed = createApplicationSenderGuard({ projectRoot: host.projectRoot,
        getWebContents: () => resolveWindowWebContents(getWindow) });
    const mode = integrated ? 'integrated' : (host.agentSettingsSaveOwner ? 'agent-name' : 'profile-only');
    async function connectionStatus(core, error = null) {
        const metadata = await getConnectionMetadata?.();
        if (!metadata) return undefined;
        const snapshot = getConnectionSnapshot?.();
        if (snapshot) return { ...metadata, ...snapshot,
            origin: snapshot.origin || metadata.origin, workspace: snapshot.workspace || metadata.workspace,
            configured: snapshot.configured || metadata.configured };
        return { ...metadata, authenticated: core?.authenticated === true,
            read: core?.authenticated === true && core?.read === true,
            config: core?.authenticated === true && core?.config === true, error };
    }
    async function failed(error) {
        const code = integrated ? safeErrorCode(error) : 'PROFILE_STATUS_UNAVAILABLE';
        const connection = await connectionStatus(null, code).catch(() => undefined);
        return { success: false, mode, error: code, ...(connection && { connection }) };
    }
    ipcMain.handle(channel, async event => {
        if (!allowed(event)) return { success: false, error: 'MAIN_WINDOW_REQUIRED' };
        try {
            if (integrated) {
                const core = await getSessionStatus?.();
                const connection = await connectionStatus(core);
                return { success: true, mode, ...(core && { core }), ...(connection && { connection }) };
            }
            return { success: true, mode, profile: await readProfileStatus(host) };
        } catch (error) { return failed(error); }
    });
    let off, configured = false;
    try {
        if (integrated && configureCoreConnection) {
            ipcMain.handle(configureChannel, async (event, input) => {
                if (!allowed(event)) return { success: false, error: 'MAIN_WINDOW_REQUIRED' };
                try {
                    const core = await configureCoreConnection(normalizeCoreConnection(input));
                    const connection = await connectionStatus(core);
                    return { success: true, connection, restartRequired: false };
                } catch (error) { return failed(error); }
            });
            configured = true;
        }
        if (!integrated) {
            off = host.hooks.on('tray:menu-items', () => [{
                label: 'NativeSync 本机连接信息',
                click() {
                    const win = getWindow();
                    if (!win || win.isDestroyed()) return;
                    win.show();
                    win.webContents.send(openStatus);
                },
            }]);
            host.hooks.emit('tray:refresh', true);
        }
    } catch (error) {
        off?.();
        ipcMain.removeHandler(channel);
        if (configured) ipcMain.removeHandler(configureChannel);
        throw error;
    }
    let disposed = false;
    return () => {
        if (disposed) return;
        disposed = true;
        ipcMain.removeHandler(channel);
        if (configured) ipcMain.removeHandler(configureChannel);
        off?.();
        if (off) host.hooks.emit('tray:refresh', true);
    };
}

module.exports = { registerDesktopStatus, readProfileStatus };
