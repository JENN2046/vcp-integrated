'use strict';

const fs = require('node:fs');
const path = require('node:path');

function recordFatal(error, origin) {
    const { VCPCHAT_BOOTSTRAP_OPERATION_ID: operationId, VCPCHAT_STATE_DIR: stateRoot } = process.env;
    if (!operationId || !stateRoot) return;
    try {
        const diagnostics = path.join(stateRoot, 'diagnostics');
        fs.mkdirSync(diagnostics, { recursive: true });
        const safeId = operationId.replace(/[^a-z0-9_-]/gi, '-');
        fs.writeFileSync(path.join(diagnostics, `fatal-${safeId}.json`), JSON.stringify({
            schemaVersion: 1, operationId, origin,
            name: error?.name || 'Error',
            message: error?.message || String(error),
            code: error?.code || null,
            stack: error?.stack || null,
            at: new Date().toISOString(),
        }, null, 2) + '\n', { flag: 'wx' });
    } catch (diagnosticError) {
        console.warn('[Main] Could not record fatal startup diagnostics:', diagnosticError.code);
    }
}

async function withDeadline(operation, timeoutMs, label) {
    let timer;
    try {
        return await Promise.race([
            Promise.resolve().then(operation),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(Object.assign(Error(`${label} timed out`), {
                    code: 'STARTUP_LIFECYCLE_TIMEOUT'
                })), timeoutMs);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function unwindStartup(cleanups, logger = console) {
    while (cleanups.length) {
        const { label, stop, timeoutMs } = cleanups.pop();
        try { await withDeadline(stop, timeoutMs, label); }
        catch (error) { logger.error(`[Main] Startup cleanup failed (${label}):`, error); }
    }
}

async function exitFailedStartup(app) {
    if (process.platform === 'win32') {
        // On Windows Electron may still be launching sandboxed children when
        // 'ready' fires. Exit from a message-loop turn after that notification.
        // https://github.com/electron/electron/issues/55011
        try { await withDeadline(() => app.whenReady(), 5000, 'Windows Electron exit readiness'); }
        catch (error) { console.error('[Main] Electron did not reach native readiness before exit:', error); }
        await require('node:timers/promises').setTimeout(0);
    }
    app.exit(1);
}

module.exports = { recordFatal, withDeadline, unwindStartup, exitFailedStartup };
