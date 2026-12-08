'use strict';

const fs = require('node:fs');
const path = require('node:path');

const unavailable = '表情包暂不可用';
const maxStickers = 24;
const maxSize = 8 * 1024 * 1024;
const types = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const imageTag = /<img\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const sourceAttribute = /(?:^|\s)src\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

// Scan complete references before publishing any part of a streamed URL or path.
const reference = /(?:https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\/)[^\s<>"'`()[\]，。；、！？]*/gi;
const partialReference = /(?:https?:?|https?:\/|file:?|file:\/|[A-Za-z]:|\/)$/i;
const nativeReference = /\/pw=|[\\/]images?[\\/][^\\/]*表情包[\\/]|(?:^|[\\/])[^\\/]*表情包[\\/][^\\/]+\.(?:png|jpe?g|gif|webp)(?:$|[?#])/i;
const localPath = /^(?:file:|[A-Za-z]:[\\/]|\/(?:home|srv|tmp|var|opt|mnt|Users|storage|data|private|run|dev)\/)/i;

function displayText(value, tail = false) {
    const projected = value.replace(reference, (token, offset) => {
        if (tail && offset + token.length === value.length) return '';
        let decoded = token;
        try { decoded = decodeURIComponent(token); } catch {}
        return nativeReference.test(decoded) || localPath.test(decoded) ? unavailable : token;
    });
    return tail ? projected.replace(partialReference, '') : projected;
}

function pieces(content, preview = false) {
    const parts = [];
    let start = 0;
    let index = 0;
    function tailText(raw) {
        // Hide an unfinished IMG until the original message can own the asset.
        const partialTag = /<img\b[^]*$/i.test(raw) || preview && /<(?:i(?:m)?)?$/i.test(raw);
        if (partialTag) return displayText(raw.replace(/<img\b[^]*$|<(?:i(?:m)?)?$/i, ''));
        return displayText(raw, preview);
    }
    for (const match of content.matchAll(imageTag)) {
        if (match.index > start) parts.push({ text: displayText(content.slice(start, match.index)) });
        parts.push({ index: index++, src: sourceAttribute.exec(match[0])?.slice(1).find(x => x !== undefined) });
        start = match.index + match[0].length;
    }
    if (start < content.length) {
        const rest = content.slice(start);
        const text = tailText(rest);
        if (text) parts.push({ text });
        if (!preview && /<img\b/i.test(rest)) parts.push({ index: index++ });
    }
    return parts;
}

function originForNativeImages(env) {
    try {
        const url = new URL(env.VarHttpUrl);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
        if (!url.port && /^\d{1,5}$/.test(env.Port || env.PORT || '')) url.port = env.Port || env.PORT;
        return url.origin;
    } catch {
        return null;
    }
}

function cleanSegment(part) {
    try {
        const decoded = decodeURIComponent(part);
        if (!decoded || decoded === '.' || decoded === '..' || /[\/\\\0]/.test(decoded)) return null;
        return decoded;
    } catch {
        return null;
    }
}

function nativePath(src, { origin, publicOrigin, imageKey, allowKeyless } = {}) {
    if (!src) return null;
    if (allowKeyless) {
        const relative = /^\/images\/([^/?#]+)\/([^/?#]+)$/.exec(src);
        if (relative) return stickerPath(relative[1], relative[2]);
    }
    if ((!origin && !publicOrigin) || !imageKey) return null;
    try {
        const url = new URL(src);
        if (![origin, publicOrigin].includes(url.origin) || url.username || url.password || url.search || url.hash) return null;
        const matched = /^\/pw=([^/]+)\/images\/([^/]+)\/([^/]+)$/.exec(url.pathname);
        if (!matched || decodeURIComponent(matched[1]) !== imageKey) return null;
        return stickerPath(matched[2], matched[3]);
    } catch {
        return null;
    }
}

function stickerPath(categoryPart, filePart) {
    const category = cleanSegment(categoryPart);
    const file = cleanSegment(filePart);
    const type = file && types[path.extname(file).slice(1).toLowerCase()];
    return category?.endsWith('表情包') && file && type ? { category, file, type } : null;
}

function desktopStickerReferences(message) {
    if (message.role !== 'assistant' || typeof message.content !== 'string' || !message.content.includes('/images/')) return message;
    const references = pieces(message.content).flatMap(part => {
        const image = part.index < maxStickers && nativePath(part.src, { allowKeyless: true });
        return image ? [{ index: part.index, src: part.src, file: image.file, type: image.type }] : [];
    });
    return references.length ? { ...message, nativeStickerReferences: references } : message;
}

function matchesImage(type, bytes) {
    if (type === 'image/png') return bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    if (type === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (type === 'image/gif') return ['GIF87a','GIF89a'].includes(bytes.subarray(0, 6).toString());
    return bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
}

function sourceOptions(source) {
    try {
        return { origin: source?.origin, publicOrigin: source?.publicOrigin, imageKey: source?.imageKey?.() };
    } catch {
        return {};
    }
}

function projectMessage(message, source) {
    if (typeof message.content !== 'string') return message;
    const options = { ...sourceOptions(source), allowKeyless: message.role === 'assistant' };
    const segments = pieces(message.content).map(part => part.text !== undefined ? part
        : { sticker: part.index < maxStickers && nativePath(part.src, options) ? part.index : null });
    const content = segments.map(part => part.text ?? unavailable).join('');
    return { ...message, content, ...(segments.some(part => part.sticker !== undefined) && { nativeStickerParts: segments }) };
}

function projectPreview(text) {
    if (typeof text !== 'string' || text.length >= 256 * 1024) return '';
    return pieces(text, true).map(part => part.text ?? '').join('');
}

function readSticker(content, index, source, role) {
    if (!source?.root || !Number.isInteger(index) || index < 0 || index >= maxStickers || typeof content !== 'string') return null;
    const part = pieces(content).find(x => x.index === index);
    const image = nativePath(part?.src, { ...sourceOptions(source), allowKeyless: role === 'assistant' });
    if (!image) return null;
    let fd;
    try {
        const root = fs.realpathSync(source.root);
        const category = path.join(root, image.category);
        const file = path.join(category, image.file);
        if (fs.realpathSync(category) !== category) return null;
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size < 8 || stat.size > maxSize) return null;
        const bytes = Buffer.alloc(stat.size);
        if (fs.readSync(fd, bytes, 0, bytes.length, null) !== bytes.length || !matchesImage(image.type, bytes)) return null;
        return { type: image.type, bytes };
    } catch {
        return null;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

module.exports = { originForNativeImages, projectMessage, desktopStickerReferences, projectPreview, readSticker };
