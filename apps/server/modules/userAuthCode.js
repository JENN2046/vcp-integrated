'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pluginDir, withFileLock, replaceFile } = require('./pluginData');
const legacy = path.join(__dirname, '../Plugin/UserAuth/code.bin');

function target() {
    return path.join(pluginDir('UserAuth'), 'code.bin');
}

function read(file) {
    let stat;
    try {
        stat = fs.lstatSync(file);
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
    if (!stat.isFile()) throw Error('USER_AUTH_INVALID_FILE');
    const text = fs.readFileSync(file, 'utf8');
    const encoded = text.trim();
    const brackets = Buffer.from(encoded, 'base64').toString('utf8');
    const code = require('./captchaDecoder').decodeFromBrackets(brackets);
    if (Buffer.from(brackets).toString('base64') !== encoded ||
        /[^\[\]{}<>（）《》【】]/u.test(brackets) || !/^[1-9]\d{5}$/.test(code)) {
        throw Error('USER_AUTH_INVALID_ENCODING');
    }
    return { text, code, stat };
}

function hasAuthCode() {
    try {
        const file = target();
        return Boolean(read(file) || (file !== legacy && read(legacy)));
    } catch (error) {
        console.error('[UserAuth] Cannot read code.bin:', error.code || error.message);
        return false;
    }
}

// A reader only ensures availability. A static refresh replaces the version it
// observed, never a file created by another caller while waiting for the lock.
async function resolveAuthCode(refresh = false, startedAt = Infinity) {
    const file = target();
    const current = read(file);
    // A sibling may publish between process launch and loading this module.
    if (current && (!refresh || current.stat.mtimeMs >= startedAt)) return current.code;
    const old = !current && file !== legacy && read(legacy);
    let copying = Boolean(old);
    try {
        return await withFileLock(file, async () => {
            copying = false;
            const latest = read(file);
            if (latest && (!current || latest.stat.ino !== current.stat.ino ||
                latest.stat.mtimeMs !== current.stat.mtimeMs)) return latest.code;
            const fallback = !latest && file !== legacy && read(legacy);
            copying = Boolean(fallback);
            if (file !== legacy) {
                const dir = path.dirname(file);
                const stat = await fs.promises.lstat(dir);
                if (!stat.isDirectory()) throw Error('USER_AUTH_INVALID_DIRECTORY');
                if ((stat.mode & 0o777) !== 0o700) await fs.promises.chmod(dir, 0o700);
            }
            if (fallback) {
                await replaceFile(file, fallback.text);
                return fallback.code;
            }
            const { generateRealAuthCode, encodeToBrackets } = require('../Plugin/UserAuth/auth');
            const code = generateRealAuthCode();
            await replaceFile(file, Buffer.from(encodeToBrackets(code)).toString('base64'));
            return code;
        });
    } catch (error) {
        if (!copying) throw error;
        console.warn('[UserAuth] Legacy migration failed:', error.code || 'IO_ERROR');
        const available = read(file) || read(legacy);
        if (!available) throw error;
        return available.code;
    }
}

module.exports = { hasAuthCode, resolveAuthCode };
