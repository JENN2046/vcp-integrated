'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { assertSafePath } = require('../../modules/safeFilePath');

// The installed definitions remain the initial defaults of a managed host.
// Missing overrides are different from unreadable or corrupt overrides.
module.exports = async function chainSource(write = false) {
    const name = 'meta_thinking_chains.json';
    const root = process.env.RAG_NATIVE_STATE_DIR;
    if (!root) return path.join(__dirname, name);
    if (!path.isAbsolute(root)) throw Error('RAG_NATIVE_STATE_DIR must be absolute');
    const target = await assertSafePath(root, path.join(root, name));
    if (write) {
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        return target;
    }
    try { await fs.access(target); }
    catch (e) {
        if (e.code === 'ENOENT') return path.join(__dirname, name);
        throw e;
    }
    return target;
};
