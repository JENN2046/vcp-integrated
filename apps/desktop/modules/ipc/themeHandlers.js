// modules/ipc/themeHandlers.js

const { ipcMain, BrowserWindow, nativeTheme } = require('electron');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const fs = require('fs-extra');
const crypto = require('crypto');
const { extractThemePreviewVariables } = require('../services/themePreviewVariables');
const { PRELOAD_ROLES, resolveProjectPreload } = require('../services/preloadPaths');
// sharp is now lazy-loaded

let themesWindow = null;
let mainWindow = null; // To be initialized
let openChildWindows = []; // To be initialized
let WALLPAPER_THUMBNAIL_CACHE_DIR;
let PROJECT_ROOT;
let settingsManager;
let isInitialized = false;
let packagedTheme;

function themeFilePath(root, name) {
    if (typeof name !== 'string' || !/^themes[^/\\]*\.css$/.test(name)) return null;
    return path.join(root, 'styles', 'themes', name);
}

async function preparePackagedTheme({ projectRoot, settings, session }) {
    const stylesheetPath = path.join(projectRoot, 'styles', 'themes.css');
    const name = settings.activeThemeFile;
    const selectedPath = themeFilePath(projectRoot, name);
    const selected = selectedPath ? await fs.readFile(selectedPath, 'utf-8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
    }) : null;
    packagedTheme = {
        name: selected === null ? null : name,
        content: selected ?? await fs.readFile(stylesheetPath, 'utf-8')
    };
    // Keep the original CSS URL so existing imports, CSP and relative wallpaper paths keep working.
    session.protocol.handle('file', request => {
        if (fileURLToPath(request.url) !== stylesheetPath) {
            return session.fetch(request, { bypassCustomProtocolHandlers: true });
        }
        return new Response(packagedTheme.content, {
            headers: { 'Content-Type': 'text/css; charset=UTF-8', 'Cache-Control': 'no-store' }
        });
    });
}

function refreshPackagedStylesheets(revision) {
    const rootURL = pathToFileURL(PROJECT_ROOT + path.sep).href;
    const stylesheetURLs = ['styles/themes.css', 'style.css'].map(file => new URL(file, rootURL).href);
    const refresh = `(() => {
        for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
            const url = new URL(link.href);
            const sourceURL = new URL(url);
            sourceURL.search = '';
            sourceURL.hash = '';
            if (!${JSON.stringify(stylesheetURLs)}.includes(sourceURL.href)) continue;
            url.searchParams.set('v', ${revision});
            link.href = url.href;
        }
    })()`;
    for (const win of BrowserWindow.getAllWindows()) {
        for (const contents of [win.webContents, ...(win.contentView?.children ?? []).map(view => view.webContents)]) {
            if (!contents || contents.isDestroyed() || contents.isCrashed() || !contents.getURL().startsWith(rootURL)) continue;
            void contents.executeJavaScript(refresh).catch(error => {
                if (!contents.isDestroyed()) console.warn('[ThemeHandlers] Could not refresh stylesheet:', error.message);
            });
        }
    }
}

const handleOpenThemesWindow = () => {
    createThemesWindow();
};

const handleSetThemeMode = async (event, themeMode) => {
    if (['light', 'dark', 'system'].includes(themeMode)) {
        console.log(`[ThemeHandlers] Setting theme source to: ${themeMode}`);
        nativeTheme.themeSource = themeMode;
        if (settingsManager) {
            try {
                await settingsManager.updateSettings(settings => ({
                    ...settings,
                    currentThemeMode: themeMode,
                    themeLastUpdated: Date.now()
                }));
                console.log(`[ThemeHandlers] Saved theme mode '${themeMode}' to settings.`);
            } catch (error) {
                console.error('[ThemeHandlers] Failed to save theme mode setting:', error);
            }
        }
    }
};

const handleNativeThemeUpdated = () => {
    const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    broadcastThemeUpdate(theme);
};

const handleGetCurrentTheme = () => {
    return nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
};

const handleGetThemes = async () => {
    const themesDir = path.join(PROJECT_ROOT, 'styles', 'themes');
    const activeThemePath = path.join(PROJECT_ROOT, 'styles', 'themes.css');
    const activeThemeContent = packagedTheme?.content ?? (await fs.pathExists(activeThemePath)
        ? await fs.readFile(activeThemePath, 'utf-8')
        : null);
    const files = await fs.readdir(themesDir);
    const themePromises = files
        .filter(file => file.startsWith('themes') && file.endsWith('.css'))
        .map(async (file) => {
            const filePath = path.join(themesDir, file);
            const content = await fs.readFile(filePath, 'utf-8');
            
            const nameMatch = content.match(/\* Theme Name: (.*)/);
            const name = nameMatch ? nameMatch[1].trim() : path.basename(file, '.css').replace('themes', '');

            const { dark: darkVariables, light: lightVariables } = extractThemePreviewVariables(content);

            return {
                fileName: file,
                filePath,
                name: name,
                isActive: packagedTheme?.name ? packagedTheme.name === file : content === activeThemeContent,
                variables: {
                    dark: darkVariables,
                    light: lightVariables
                }
            };
        });
    return Promise.all(themePromises);
};

const handleApplyTheme = async (event, themeFileName) => {
    try {
        const sourcePath = themeFilePath(PROJECT_ROOT, themeFileName);
        if (!sourcePath) return;
        const themeContent = await fs.readFile(sourcePath, 'utf-8');
        if (packagedTheme) {
            await settingsManager.updateSettings(settings => ({ ...settings, activeThemeFile: themeFileName }));
            packagedTheme = { name: themeFileName, content: themeContent };
            const revision = Date.now();
            broadcastThemeUpdate(revision, 'theme-stylesheet-updated');
            refreshPackagedStylesheets(revision);
            if (themesWindow && !themesWindow.isDestroyed()) themesWindow.reload();
            return;
        }
        await fs.writeFile(path.join(PROJECT_ROOT, 'styles', 'themes.css'), themeContent, 'utf-8');
        broadcastThemeUpdate(Date.now(), 'theme-stylesheet-updated');
        
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.reload();
        }
        if (themesWindow && !themesWindow.isDestroyed()) {
            themesWindow.reload();
        }
    } catch (error) {
        console.error('Failed to apply theme:', error);
    }
};

const handleGetWallpaperThumbnail = async (event, rawPath) => {
    const THUMBNAIL_WIDTH = 400;

    if (!rawPath || typeof rawPath !== 'string' || rawPath === 'none') {
        throw new Error('Invalid path provided for thumbnail generation.');
    }

    const match = rawPath.match(/url\(['"]?(.*?)['"]?\)/);
    const cleanedPath = match ? match[1] : rawPath;

    const absolutePath = path.resolve(PROJECT_ROOT, 'Themesmodules', cleanedPath);

    const hash = crypto.createHash('md5').update(absolutePath).digest('hex');
    const thumbnailFilename = `${hash}.jpeg`;
    const cachedThumbnailPath = path.join(WALLPAPER_THUMBNAIL_CACHE_DIR, thumbnailFilename);

    try {
        if (await fs.pathExists(cachedThumbnailPath)) {
            return cachedThumbnailPath;
        }
    } catch (e) {
        console.error(`Error checking for existing thumbnail: ${cachedThumbnailPath}`, e);
    }

    try {
        if (!(await fs.pathExists(absolutePath))) {
            return null;
        }
    } catch (e) {
        console.error(`Error checking wallpaper source file: ${absolutePath}`, e);
        throw e;
    }

    try {
        const sharp = require('sharp'); // Lazy load
        const packagedWallpaper = PROJECT_ROOT.endsWith('.asar') && absolutePath.startsWith(PROJECT_ROOT + path.sep);
        const input = packagedWallpaper ? await fs.readFile(absolutePath) : absolutePath;
        await sharp(input)
            .resize(THUMBNAIL_WIDTH)
            .jpeg({ quality: 80 })
            .toFile(cachedThumbnailPath);

        console.log(`Generated thumbnail for ${absolutePath} at ${cachedThumbnailPath}`);
        return cachedThumbnailPath;
    } catch (error) {
        console.error(`Sharp failed to generate thumbnail for ${absolutePath}:`, error);
        throw error;
    }
};

function createThemesWindow() {
    if (themesWindow && !themesWindow.isDestroyed()) {
        themesWindow.focus();
        return;
    }
    themesWindow = new BrowserWindow({
        width: 850,
        height: 700,
        title: '主题选择',
        modal: false,
        frame: false, // 移除原生窗口框架
        webPreferences: {
            preload: resolveProjectPreload(PROJECT_ROOT, PRELOAD_ROLES.UTILITY),
            sandbox: true, // Static role bundle has no local require at runtime.
            contextIsolation: true,
        },
        icon: path.join(PROJECT_ROOT, 'assets', 'icon.png'),
        show: false,
    });

    themesWindow.loadFile(path.join(PROJECT_ROOT, 'Themesmodules/themes.html'));
    themesWindow.setMenu(null);
    openChildWindows.push(themesWindow);
    
    themesWindow.once('ready-to-show', () => {
        themesWindow.show();
    });

    themesWindow.on('closed', () => {
        openChildWindows = openChildWindows.filter(win => win !== themesWindow);
        themesWindow = null;
    });
}

function initialize(options) {
    mainWindow = options.mainWindow;
    openChildWindows = options.openChildWindows;
    PROJECT_ROOT = options.projectRoot;
    settingsManager = options.settingsManager;
    WALLPAPER_THUMBNAIL_CACHE_DIR = path.join(options.APP_DATA_ROOT_IN_PROJECT, 'WallpaperThumbnailCache');

    if (isInitialized) {
        return;
    }

    ipcMain.on('open-themes-window', handleOpenThemesWindow);
    ipcMain.on('set-theme-mode', handleSetThemeMode);

    // Listen for theme changes and notify all relevant windows
    nativeTheme.on('updated', handleNativeThemeUpdated);

    // Allow renderer processes to get the current theme
    ipcMain.handle('get-current-theme', handleGetCurrentTheme);
    ipcMain.handle('get-themes', handleGetThemes);
    ipcMain.on('apply-theme', handleApplyTheme);
    ipcMain.handle('get-wallpaper-thumbnail', handleGetWallpaperThumbnail);

    isInitialized = true;
}

// Function to broadcast theme updates to all windows
function broadcastThemeUpdate(theme, channel = 'theme-updated') {
    if (channel === 'theme-updated') {
        console.log(`[ThemeHandlers] Theme updated to: ${theme}. Notifying windows.`);
    }
    const targets = new Set();
    const addContents = contents => {
        if (contents && !contents.isDestroyed?.() && !contents.isCrashed?.()) targets.add(contents);
    };
    const addWindow = win => {
        if (win && !win.isDestroyed?.()) addContents(win.webContents);
    };

    addWindow(mainWindow);
    openChildWindows.forEach(addWindow);

    // Embedded applications are WebContentsViews owned by the main window,
    // not BrowserWindows, so they are absent from openChildWindows.
    // Forward the same authoritative theme event to every live child view.
    mainWindow?.contentView?.children?.forEach(view => addContents(view?.webContents));

    targets.forEach(contents => {
        try {
            contents.send(channel, theme);
        } catch (error) {
            console.warn('[ThemeHandlers] Failed to notify a theme target:', error.message);
        }
    });
}

module.exports = {
    preparePackagedTheme,
    initialize,
    broadcastThemeUpdate
};
