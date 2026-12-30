'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { BrowserWindow, ipcMain, nativeTheme } = require('electron');
const { createApplicationSenderGuard, resolveWindowWebContents } = require('./applicationSender');
const { createTopicLibraryQuery } = require('../services/topicLibraryQuery');

let window;
const libraryContents = () => resolveWindowWebContents(() => window);
const fromLibrary = createApplicationSenderGuard({
    pages: ['TopicLibrarymodules/index.html'], getWebContents: libraryContents,
});

function notifyLibrary(channel, payload) {
    const sender = libraryContents();
    if (sender && fromLibrary({ sender, senderFrame: sender.mainFrame })) sender.send(channel, payload);
}

function publishTopicActivity({ itemId, itemType }) {
    notifyLibrary('topic-library:owner-changed', { itemId, itemType, kind: 'activity' });
}

function initializeTopicLibrary({ getMainWindow, historyQueue, topicAuthority, openChildWindows }) {
    const service = createTopicLibraryQuery({ historyQueue, topicAuthority });
    const fromMain = createApplicationSenderGuard({ getWebContents: () => resolveWindowWebContents(getMainWindow) });
    let sortPreferences;
    let initialScope;

    async function owners() {
        const result = [];
        for (const [itemType, root] of Object.entries(historyQueue.ownerDirectories)) {
            const entries = await fs.readdir(root, { withFileTypes: true }).catch(error => {
                if (error.code === 'ENOENT') return [];
                throw error;
            });
            for (const entry of entries) {
                if (!entry.isDirectory()) continue;
                const scope = { itemType, itemId: entry.name };
                const config = await service.loadOwnerConfig(scope).catch(() => null);
                if (!config) continue;
                result.push({ ...scope, name: typeof config.name === 'string' ? config.name : entry.name });
            }
        }
        return { owners: result, initialScope, sortPreferences, themeMode: nativeTheme.shouldUseDarkColors ? 'dark' : 'light' };
    }

    function updateSort(preferences) {
        sortPreferences = preferences;
        notifyLibrary('topic-library:sort-changed', sortPreferences);
    }
    ipcMain.on('topic-library:sort-source-changed', (event, preferences) => {
        if (fromMain(event)) updateSort(preferences);
    });
    ipcMain.on('open-topic-library', (event, scope, preferences) => {
        if (!fromMain(event)) return;
        updateSort(preferences);
        if (window && !window.isDestroyed()) { window.show(); window.focus(); return; }
        initialScope = { itemType: scope?.itemType, itemId: scope?.itemId };
        const win = new BrowserWindow({
            width: 1100, height: 760, minWidth: 660, minHeight: 450, title: 'VChat 话题库',
            show: false, autoHideMenuBar: true,
            webPreferences: {
                preload: path.join(__dirname, '../../preloads/topic-library.js'), sandbox: true,
                contextIsolation: true, nodeIntegration: false,
            },
        });
        window = win;
        openChildWindows.push(win);
        win.setMenu(null);
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', event => event.preventDefault());
        win.once('ready-to-show', () => win.show());
        win.once('closed', () => {
            const index = openChildWindows.indexOf(win);
            if (index >= 0) openChildWindows.splice(index, 1);
            if (window === win) window = null;
        });
        win.loadFile(path.join(__dirname, '../../TopicLibrarymodules/index.html')).catch(error => {
            console.error('[TopicLibrary] Cannot open window:', error);
            if (!win.isDestroyed()) win.destroy();
        });
    });

    for (const [name, operation] of Object.entries({
        owners, query: service.query, select: service.select, preview: service.preview,
        categories: service.categories, 'category-distribution': service.categoryDistribution,
    })) {
        ipcMain.handle('topic-library:' + name, (event, request) => {
            if (!fromLibrary(event)) throw new Error('话题库窗口以外不可调用此接口');
            return operation(request);
        });
    }
}

module.exports = { initializeTopicLibrary, publishTopicActivity };
