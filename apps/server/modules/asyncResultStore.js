'use strict';

const fs = require('fs').promises;
const { lstatSync, realpathSync } = require('node:fs');
const path = require('path');
const crypto = require('crypto');
const { isDeepStrictEqual } = require('node:util');
const { invalidPath, resolveSafePath, assertSafePath } = require('./safeFilePath');

function asyncResultsRoot(projectRoot, coreDataDirectory = process.env.VCP_CORE_DATA_DIR) {
    const configured = path.join(projectRoot, 'VCPAsyncResults');
    if (!coreDataDirectory || !lstatSync(configured, { throwIfNoEntry: false })?.isSymbolicLink()) return configured;
    // Production keeps this directory outside the immutable release. Resolve
    // only this configured root, while result file links remain forbidden.
    const state = path.dirname(realpathSync(coreDataDirectory));
    const target = realpathSync(configured);
    const relative = path.relative(state, target);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
        path.basename(target) !== 'VCPAsyncResults' || !lstatSync(target).isDirectory()) {
        throw invalidPath('Native async results must remain within the Core state parent');
    }
    return target;
}

// Identifiers are names, never paths. Reject percent escapes as well: decode once only.
function validateResultId(value, maxLength = 120) {
    if (typeof value !== 'string' || value.length > maxLength
        || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(value)
        || value.includes('..') || value.endsWith('.')) {
        throw invalidPath('Invalid task or plugin identifier');
    }
    return value;
}

function resultPath(root, pluginName, taskId) {
    validateResultId(pluginName, 100);
    validateResultId(taskId);
    return resolveSafePath(root, `${pluginName}-${taskId}.json`, { singleSegment: true });
}

function taskPath(root, taskId) {
    validateResultId(taskId);
    return resolveSafePath(root, `${taskId}.json`, { singleSegment: true });
}

// Atomic publication avoids partial JSON and never follows an existing target symlink.
// Directory checks do not defend against a concurrent privileged local directory swap.
async function writeJson(root, destination, data, { publishOnce = false, durable = false } = {}) {
    await assertSafePath(root, destination);
    const created = await fs.mkdir(root, { recursive: true });
    await assertSafePath(root, destination);
    const temporary = resolveSafePath(root, `.result-${crypto.randomUUID()}.tmp`, { singleSegment: true });
    try {
        await fs.writeFile(temporary, JSON.stringify(data, null, 2), { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: durable });
        await assertSafePath(root, destination);
        if (publishOnce) {
            try {
                await fs.link(temporary, destination);
            } catch (error) {
                if (error.code !== 'EEXIST') throw error;
                await assertSafePath(root, destination);
                const existing = JSON.parse(await fs.readFile(destination, 'utf8'));
                return isDeepStrictEqual(existing, data) ? 'duplicate' : 'conflict';
            }
        } else {
            await fs.rename(temporary, destination);
        }
        if (durable) {
            const limit = path.dirname(path.resolve(created || root));
            let directory = path.resolve(root);
            for (;;) {
                const parent = await fs.open(directory, 'r');
                try { await parent.sync(); }
                finally { await parent.close(); }
                if (directory === limit) break;
                directory = path.dirname(directory);
            }
        }
        return 'published';
    } finally {
        await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
}

async function publishPluginResult(root, manifest, pluginName, taskId, payload, broadcast) {
    if (require('./trustRuntime').containsVaultMarker(payload)) throw Error('Protected tool result');
    const outcome = await writeJson(root, resultPath(root, pluginName, taskId), payload, { publishOnce: true });
    if (outcome === 'published' && manifest.webSocketPush?.enabled) {
        broadcast?.({ type: manifest.webSocketPush.messageType || 'plugin_callback_notification', data: payload },
            manifest.webSocketPush.targetClientType || null);
    }
    return outcome;
}

function createCallbackHandler({ root, pluginManager, broadcast, debug = false }) {
    return async (req, res) => {
        const { pluginName, taskId } = req.params;
        try {
            validateResultId(pluginName, 100);
            validateResultId(taskId);
            const manifest = pluginManager.getPlugin(pluginName);
            if (!manifest) return res.status(404).json({ status: 'error', message: 'Plugin not found' });
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                return res.status(400).json({ status: 'error', message: 'Expected a JSON object' });
            }
            // Native stdio asynchronous plugins send one settlement through
            // this route. A retry must not change or re-broadcast that receipt.
            const outcome = await publishPluginResult(root, manifest, pluginName, taskId, req.body, broadcast);
            if (outcome === 'conflict') {
                return res.status(409).json({ status: 'error', message: 'Async callback already settled' });
            }
            if (outcome === 'duplicate') {
                return res.status(200).json({ status: 'success', message: 'Callback already received' });
            }
            return res.status(200).json({ status: 'success', message: 'Callback received and processed' });
        } catch (error) {
            if (debug) console.error('[Plugin Callback] Processing failed:', error.code || error.name);
            return res.status(error.code === 'UNSAFE_PATH' ? 400 : 500)
                .json({ status: 'error', message: error.code === 'UNSAFE_PATH' ? 'Invalid callback identifier or path' : 'Callback processing failed' });
        }
    };
}

module.exports = { asyncResultsRoot, validateResultId, resultPath, taskPath, writeJson, publishPluginResult, createCallbackHandler };
