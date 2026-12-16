'use strict';
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fileScope, commands, isRead } = require('@vcp/core-rules/file-operations');

const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');

function localScope(plugin, config) {
    if (plugin.isDistributed || plugin.pluginSource === 'external' ||
        plugin.basePath !== path.resolve(__dirname, '../Plugin/FileOperator') ||
        plugin.entryPoint?.command !== 'node FileOperator.js' || plugin.communication?.protocol !== 'stdio') return;
    return fileScope(config().ALLOWED_DIRECTORIES);
}

// Authority comes from the caller's selected native adapter and exact command
// projection, never from error strings or an "effect" supplied by a peer.
function receiptFor(args, items, status, stage) {
    const names = commands(args);
    if (!Array.isArray(items) || items.length !== names.length ||
        !names.every((name, i) => items[i]?.command === name && items[i].index === i + 1 &&
            ['success', 'error'].includes(items[i].status)) ||
        status !== (items.some(item => item.status === 'error') ? 'error' : 'success')) {
        throw new Error('FILE_RECEIPT_UNCONFIRMED');
    }
    const readOnly = names.every(isRead);
    const value = { stage, items: items.map(({ index, command, status, code }) => ({
        index, command, status, effect: isRead(command) ? 'none' : status === 'success' ? 'accepted' : 'unknown',
        ...(typeof code === 'string' && /^[A-Z_]{2,40}$/.test(code) && { code })
    })) };
    return { value, errorCode: readOnly ? (status === 'success' ? 'TOOL_READ_RETURNED' : 'TOOL_READ_FAILED')
        : status === 'error' ? 'TOOL_PARTIAL' : null };
}

module.exports = { digest, localScope, receiptFor };
