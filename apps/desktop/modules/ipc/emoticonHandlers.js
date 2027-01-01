// modules/ipc/emoticonHandlers.js

const { ipcMain } = require('electron');
const fs = require('fs-extra');
const path = require('path');
const { normalizeVcpServerUrl } = require('../utils/vcpServerRoutes');

let emoticonLibrary = [];
let loading;
let emptyUntil = 0;
let pairedApps;
// Bound to the current catalog entry. Report only the sanitized protocol outcome,
// never replay a resource request or return upstream response details.
const imageFailures = new WeakMap();
function imageFailure(url) {
    const entry = emoticonLibrary.find(item => item.url === url);
    const recent = entry && imageFailures.get(entry);
    if (!recent || Date.now() - recent.at > 10000) return null;
    switch (recent.status) {
        case 404: return '表情资源不可用';
        case 503: return '表情服务暂不可用';
        case 502: return '表情响应无效';
        default: return null;
    }
}
async function pairedImage({ url }) {
    const entry = emoticonLibrary.find(item => item.url === url);
    const outcome = {};
    if (entry) imageFailures.set(entry, outcome);
    const failure = status => {
        outcome.status = status;
        outcome.at = Date.now();
        return new Response(null, {status, headers:{'Cache-Control':'no-store'}});
    };
    if (!entry) return failure(404);
    try {
        if (!await pairedApps?.configured()) return failure(404);
        const file = encodeURIComponent(entry.category + '/' + entry.filename);
        const res = await pairedApps.request('/emojis/file?path=' + file);
        const type = res.headers.get('content-type')?.split(';')[0];
        if (res.ok && res.body && /^image\/(png|gif|jpeg|webp|avif)$/i.test(type))
            return new Response(res.body, {headers:{'Content-Type': type, 'Cache-Control':'no-store'}});
        // Do not expose upstream authorization, body or response headers.
        const status = [401,403,404].includes(res.status) ? 404 :
            res.status >= 500 || res.status === 429 ? 503 : 502;
        try { await res.body?.cancel(); } catch { /* preserve the response classification */ }
        return failure(status);
    } catch { return failure(503); }
}
let settingsFilePath;
let emoticonLibraryPath;
let degradedReason = null;
let hasWarnedForCurrentReason = false;

function setDegradedState(reason) {
    emoticonLibrary = [];
    emptyUntil = 0;
    if (degradedReason === reason && hasWarnedForCurrentReason) {
        return;
    }

    degradedReason = reason;
    hasWarnedForCurrentReason = true;
    console.warn(`[EmoticonFixer] Emoji library degraded: ${reason}`);
}

function clearDegradedState() {
    degradedReason = null;
    hasWarnedForCurrentReason = false;
}

async function initialize(paths) {
    pairedApps = paths.pairedApps;
    if (pairedApps) paths.protocol.handle('vcp-emoji', pairedImage);
    settingsFilePath = paths.SETTINGS_FILE;
    emoticonLibraryPath = path.join(paths.APP_DATA_ROOT_IN_PROJECT, 'emoticon_library.json');
}

// Only replay this idempotent lookup, under the original paired authority.
async function readPairedCatalog(access) {
    let response;
    try {
        response = await pairedApps.request('/emojis/list');
        if (![502,503,504].includes(response.status) || !access) return response;
        await response.body?.cancel();
    } catch (error) {
        const code = error?.cause?.code ?? error?.code;
        if (!access || response || !['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENETUNREACH',
            'UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(code)) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    access.assertCurrent();
    if (await pairedApps.session() !== access) throw Error('CORE_CONNECTION_CHANGED');
    access.assertCurrent();
    return pairedApps.request('/emojis/list');
}

async function generateEmoticonLibrary() {
    console.log('[EmoticonFixer] Starting to generate emoticon library...');

    try {
        const paired = await pairedApps?.configured();
        let response, baseUrl, fileKey;
        const access = paired ? await pairedApps.session?.() : null;
        if (paired) {
            response = await readPairedCatalog(access);
        } else {
            const settings = await fs.readJson(settingsFilePath);
            const vcpServerUrl = settings.vcpServerUrl;
            if (!vcpServerUrl) {
                setDegradedState('missing vcpServerUrl in settings.json');
                return [];
            }

            fileKey = typeof settings.fileKey === 'string' ? settings.fileKey.trim() : '';
            if (!fileKey) {
                setDegradedState('missing fileKey in settings.json');
                return [];
            }

            baseUrl = normalizeVcpServerUrl(vcpServerUrl);
            if (!baseUrl) {
                setDegradedState('invalid VCP server address');
                return [];
            }

            const forumConfigPath = path.join(path.dirname(settingsFilePath), 'UserData', 'forum.config.json');
            let authHeader = null;
            if (await fs.pathExists(forumConfigPath)) {
                try {
                    const forumConfig = await fs.readJson(forumConfigPath);
                    if (forumConfig?.username && forumConfig?.password) {
                        authHeader = `Basic ${Buffer.from(`${forumConfig.username}:${forumConfig.password}`).toString('base64')}`;
                    }
                } catch (forumConfigError) {
                    console.warn(`[EmoticonFixer] Failed to read forum config for emoji API auth: ${forumConfigError.message}`);
                }
            }

            response = await fetch(`${baseUrl}/admin_api/emojis/list`, {
                method: 'GET',
                headers: authHeader ? { Authorization: authHeader } : {}
            });
        }

        if (!response.ok) {
            const authHint = response.status === 401 || response.status === 403
                ? ' (admin auth required, please login in Forum page)'
                : '';
            setDegradedState(`failed to fetch emoji list: HTTP ${response.status}${authHint}`);
            return [];
        }

        const payload = await response.json();
        access?.assertCurrent();
        if (!payload?.success || !payload?.data || typeof payload.data !== 'object') {
            setDegradedState('invalid emoji list response payload');
            return [];
        }

        const library = [];
        for (const [category, filenames] of Object.entries(payload.data)) {
            if (!Array.isArray(filenames)) continue;

            for (const rawFilename of filenames) {
                const filename = typeof rawFilename === 'string' ? rawFilename.trim() : '';
                if (!filename) continue;

                const encodedFilename = encodeURIComponent(filename);
                const encodedCategory = encodeURIComponent(category);
                const fullUrl = paired ? 'vcp-emoji://paired/' + encodedCategory + '/' + encodedFilename
                    : `${baseUrl}/pw=${fileKey}/images/${encodedCategory}/${encodedFilename}`;

                library.push({
                    url: fullUrl,
                    category,
                    filename,
                    searchKey: `${String(category).toLowerCase()}/${filename.toLowerCase()}`
                });
            }
        }

        if (!paired) await fs.writeJson(emoticonLibraryPath, library, { spaces: 2 });
        emoticonLibrary = library;
        // A valid empty catalog is common on new Cores. Coalesce the startup
        // burst without hiding a newly populated library for the whole session.
        emptyUntil = paired && !library.length ? Date.now() + 30000 : 0;
        clearDegradedState();
        console.log(`[EmoticonFixer] Successfully generated emoticon library with ${library.length} items.`);
        return library;
    } catch (error) {
        setDegradedState(error.message || 'unexpected generator error');
        return [];
    }
}

function loadLibrary(refresh = false) {
    if (loading) return loading;
    if (!refresh && (emoticonLibrary.length || Date.now() < emptyUntil)) return Promise.resolve(emoticonLibrary);
    loading = readLibrary(refresh).finally(() => { loading = null; });
    return loading;
}

async function readLibrary(refresh) {
    if (!refresh && !await pairedApps?.configured() && await fs.pathExists(emoticonLibraryPath)) {
        try {
            const cached = await fs.readJson(emoticonLibraryPath);
            if (Array.isArray(cached) && cached.length) return (emoticonLibrary = cached);
        } catch (error) {
            console.warn('[EmoticonFixer] Cannot read cached library:', error.code || error.name);
        }
    }
    return generateEmoticonLibrary();
}

function setupEmoticonHandlers() {
    // Prime standalone libraries as before. Paired libraries load on demand.
    if (!pairedApps) void loadLibrary(true);
    else pairedApps.configured().then(paired => { if (!paired) return loadLibrary(true); })
        .catch(() => setDegradedState('Core connection unavailable'));

    ipcMain.handle('get-emoticon-library', async (_event, mode, url) => {
        if (mode === 'image-status') return typeof url === 'string' && url.startsWith('vcp-emoji://paired/')
            ? imageFailure(url) : null;
        const rows = await loadLibrary();
        // Legacy callers always receive an array. Never send diagnostic text.
        if (mode === 'retry-status' && !rows.length && degradedReason) return { unavailable: true };
        return rows;
    });
    ipcMain.on('regenerate-emoticon-library', () => loadLibrary(true));
}

module.exports = {
    initialize,
    setupEmoticonHandlers,
    getEmoticonLibrary: () => degradedReason ? [] : emoticonLibrary
};
