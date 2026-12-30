'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

function rootIdentity(dir) {
    try {
        const stat = fs.lstatSync(dir, { bigint: true });
        if (stat.isDirectory() && path.relative(dir, fs.realpathSync.native(dir)) === '') {
            return [dir, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)];
        }
    } catch { /* Missing or inaccessible roots grant nothing. */ }
    return null;
}

function fileScope(config) {
    const entries = String(config ?? '').split(',').map(v => v.trim()).filter(Boolean);
    const roots = entries.map(dir => path.isAbsolute(dir) && rootIdentity(path.resolve(dir)));
    const state = config == null ? 'unconfigured' : !entries.length ? 'empty'
        : roots.every(Boolean) ? 'ready' : 'invalid';
    const revision = createHash('sha256').update(JSON.stringify([state, roots])).digest('hex');

    function allows(target) {
        if (state !== 'ready' || !target || !path.isAbsolute(target)) return false;
        return roots.some(root => {
            const [dir] = root;
            const rel = path.relative(dir, target);
            if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel) ||
                JSON.stringify(rootIdentity(dir)) !== JSON.stringify(root)) return false;
            // realpath alone misses dangling links, including a new file's parent.
            let current = dir;
            for (const part of rel.split(path.sep).filter(Boolean)) {
                current = path.join(current, part);
                const stat = fs.lstatSync(current, { throwIfNoEntry: false });
                if (!stat) break;
                if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1)) return false;
            }
            return true;
        });
    }
    return { state, revision, directories: state === 'ready' ? roots.map(([dir]) => dir) : [], allows };
}

// Both file adapters use this exact command projection. A network download
// (including WebReadFile) writes to disk and is never a read-only operation.
const reads = new Set(['ReadFile', 'FileInfo', 'ListDirectory', 'ListAllowedDirectories', 'SearchFiles']);
function commands(request) {
    const numbered = Object.keys(request).filter(k => /^command\d+$/.test(k));
    const names = numbered.length ? numbered.map((_, i) => request['command' + (i + 1)]) : [request.command];
    if ((numbered.length && Object.hasOwn(request, 'command')) || names.some(name => typeof name !== 'string' || !name)) {
        throw new Error('Expected a single command or contiguous command1…commandN.');
    }
    return names;
}

function itemResult(index, command, result) {
    return { index, command, status: result.success ? 'success' : 'error',
        ...(result.code && { code: result.code }) };
}

async function fileRequest(request, processRequest) {
    const names = commands(request);
    const result = await processRequest(request);
    const readBatch = names.length > 1 && names.every(name => reads.has(name));
    const items = result.items || (readBatch ? [] : [itemResult(1, names[0], result)]);
    if (items.some(item => item.status === 'error')) {
        result.success = false;
        result.error ||= (!readBatch && result.data?.content?.[0]?.text) || 'File operation failed';
    }
    // Both adapters continue through numbered commands. Show the same ordered
    // receipt in text even when the caller only receives the error channel.
    // Never copy read bodies or private settlement fields into that channel.
    if (readBatch) {
        const rows = names.map((name, i) => {
            const item = items[i];
            const matches = item?.index === i + 1 && item.command === name;
            const status = matches && ['success', 'error'].includes(item.status) ? item.status : 'unknown';
            return `#${i + 1} ${name}=${status}`;
        });
        const summary = '只读批次（遇错继续）：' + rows.join(' · ');
        if (result.success) result.data.content.unshift({ type: 'text', text: summary });
        else result.error = summary + '\n' + (result.error || 'File operation failed');
    }
    result.items = items;
    return result;
}
// Report only the comparison to administrators, never directory paths.
function compareFileScopes(saved, active) {
    return {
        savedCount: saved.directories.length,
        savedState: saved.state,
        activeState: active?.state ?? 'unknown',
        activeCount: active?.directories?.length ?? null,
        matches: active ? saved.revision === active.revision : null
    };
}
module.exports = { fileScope, compareFileScopes, commands, itemResult, fileRequest, isRead: command => reads.has(command) };
