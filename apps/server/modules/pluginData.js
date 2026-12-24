'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const lockfile = require('proper-lockfile');

// Only the host supplies the root. Native standalone installs keep their layout.
function pluginDir(name) {
    const root = process.env.VCP_PLUGIN_DATA_DIR;
    if (root && !path.isAbsolute(root)) throw Error('VCP_PLUGIN_DATA_DIR requires an absolute path');
    return path.join(root || path.join(__dirname, '..', 'Plugin'), name);
}

async function readOptional(file) {
    try {
        return await fs.readFile(file, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

async function withFileLock(file, operation) {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const unlock = await lockfile.lock(file, {
        realpath: false,
        retries: { retries: 30, minTimeout: 15, maxTimeout: 150, randomize: true }
    });
    try {
        return await operation();
    } finally {
        await unlock().catch(error => console.error('[pluginData] lock release failed', error.code));
    }
}

async function replaceFile(file, text) {
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
        await fs.writeFile(tmp, text, { flag: 'wx', mode: 0o600, flush: true });
        await fs.rename(tmp, file);
    } finally {
        await fs.unlink(tmp).catch(() => {});
    }
}

module.exports = { pluginDir, readOptional, withFileLock, replaceFile };
