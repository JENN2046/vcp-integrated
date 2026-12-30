'use strict';

const execution = require('./requestExecutionContext');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { resolveSafePath, assertSafePathSync } = require('./safeFilePath');

function allows(names) {
    const scope = execution.currentCoreNativeAuthority();
    if (!execution.isCoreTurn()) return true;
    const list=Array.isArray(names)?names:[names];
    if (list.length===1 && execution.isTimelineRead(list[0])) return true;
    return scope?.allows('diaries', names) === true;
}

function allowedNames(names) {
    return execution.isCoreTurn() ? names.filter(name => allows(name)) : names;
}

function usesPublicDiary(name) {
    return execution.currentCoreNativeAuthority()?.usesPublicDiary(name) === true;
}

function allowsPath(root, file, diary) {
    if (!execution.isCoreTurn()) return true;
    if (!allows(diary)) return false;
    try {
        const realRoot = fs.realpathSync(root);
        const target = path.resolve(root, file);
        const relative = path.relative(realRoot, fs.realpathSync(target));
        if (relative !== diary && !relative.startsWith(diary + path.sep)) return false;
        if (execution.isTimelineRead(diary) || usesPublicDiary(diary) || execution.currentResearch()?.ownerAuthority) {
            const canonical = resolveSafePath(realRoot, path.relative(path.resolve(root), target));
            assertSafePathSync(realRoot, canonical);
            const stat = fs.lstatSync(canonical);
            return stat.isDirectory() || stat.isFile() && stat.nlink === 1;
        }
        return true;
    } catch {
        return false;
    }
}

// Cache only a verified digest for unchanged private files, never the grant
// or the text. Even a warm hit must have a live path within the current scope.
const verified = new Map();
function matchesIndexedSource(root, relative, diary, checksum) {
    if (usesPublicDiary(diary)) return matchesPublicSource(root, relative, diary, checksum);
    try {
        const target = resolveSafePath(root, relative);
        if (!allowsPath(root, target, diary)) return false;
        const stat = fs.lstatSync(target, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n) return false;
        const revision = [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs, checksum].join(':');
        if (verified.get(target) === revision) return true;
        if (!matchesPublicSource(root, relative, diary, checksum)) return false;
        if (verified.size >= 8192) verified.delete(verified.keys().next().value);
        verified.set(target, revision);
        return true;
    } catch {
        return false;
    }
}

// Match the existing KBM content checksum against the current source.
function matchesPublicSource(root, relative, diary, checksum) {
    let fd;
    try {
        const target = resolveSafePath(root, relative);
        if (!allowsPath(root, target, diary) || !/^[a-f0-9]{32}$/.test(checksum)) return false;
        fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const before = fs.fstatSync(fd);
        if (!before.isFile() || before.nlink !== 1) return false;
        const hash = createHash('md5');
        const decoder = new (require('node:string_decoder').StringDecoder)('utf8');
        const buffer = Buffer.allocUnsafe(64 * 1024);
        for (let count; (count = fs.readSync(fd, buffer)) > 0;) {
            hash.update(decoder.write(buffer.subarray(0, count)));
        }
        hash.update(decoder.end());
        const after = fs.fstatSync(fd);
        const current = fs.lstatSync(target);
        return before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs &&
            before.ino === current.ino && before.dev === current.dev &&
            allowsPath(root, target, diary) && hash.digest('hex') === checksum;
    } catch {
        return false;
    } finally {
        if (fd !== undefined) fs.closeSync(fd);
    }
}

// A denial here is authoritative and precedes every resource effect.
// Reuse the Core receipt marker; arbitrary plugin error codes must never
// be treated as proof that an already dispatched action did not happen.
function assertPath(root, file, diary) {
    if (!allowsPath(root, file, diary)) throw require('../core/nativeCapabilityGrants').denied();
}

// Only an omitted target selects the admitted personal domain. Reject conflicting aliases
// before approval so the native writer and the rule matcher see one canonical folder.
function resolveFolder(args) {
    const names = Object.keys(args).filter(key => ['folder', 'foldername', 'fold'].includes(key.toLowerCase()));
    if (!names.length) return execution.currentCoreNativeAuthority()?.personalFolder?.();
    const folder = args[names[0]];
    if (typeof folder !== 'string' || !folder || names.some(key => args[key] !== folder)) {
        throw require('../core/nativeCapabilityGrants').denied();
    }
    return folder;
}

function ownsDiary(folder) {
    return execution.currentCoreNativeAuthority()?.ownsDiary(folder) === true;
}

function bindAuthor(args) {
    const author = execution.currentCoreNativeAuthority().agentId;
    const maid = args.maid ?? args.maidName ?? args.Maid ?? args.MAID;
    const date = args.dateString || args.Date || args.date;
    if ((maid !== undefined && maid !== author) ||
        (date !== undefined && (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)))) {
        throw require('../core/nativeCapabilityGrants').denied();
    }
    args.maid = author;
}

function allowsWrite(names) {
    return !execution.isCoreTurn() || ownsDiary(names) || execution.currentCoreNativeAuthority()?.allows('diaryWrites', names) === true;
}

function assertWrite(names) {
    if (!allowsWrite(names)) throw require('../core/nativeCapabilityGrants').denied();
}

function allowsWritePath(root, file, diary) {
    if (!execution.isCoreTurn()) return true;
    if (!allowsWrite(diary)) return false;
    try {
        const realRoot = fs.realpathSync(root);
        const base = resolveSafePath(realRoot, diary, { singleSegment: true });
        const relative = path.relative(path.resolve(root), path.resolve(file));
        const target = resolveSafePath(realRoot, relative);
        if (target !== base && !target.startsWith(base + path.sep)) return false;
        assertSafePathSync(realRoot, target);
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        return !stat || stat.isDirectory() || stat.isFile() && stat.nlink === 1;
    } catch {
        return false;
    }
}

function assertWritePath(root, file, diary) {
    if (!allowsWritePath(root, file, diary)) throw require('../core/nativeCapabilityGrants').denied();
}

function assertWriteCurrent(root, file, diary) {
    if (!execution.isCoreTurn()) return;
    if (!execution.isCurrentResource(diary) || !ownsDiary(diary)) execution.assertTrustedToolApproval();
    execution.throwIfCancelled();
    execution.assertDispatch();
    assertWritePath(root, file, diary);
}

const RAG_BLOCK = /<!--\s*VCP_RAG_BLOCK_START\b[\s\S]*?(?:<!--\s*VCP_RAG_BLOCK_END\s*-->|$)/g;

function stripOldBlocks(messages, { keepCurrent = false } = {}) {
    if (!execution.isCoreTurn() || !Array.isArray(messages)) return messages;
    const remove = text => text.replace(RAG_BLOCK, block => {
        if (!keepCurrent || !canRefresh(block)) return '';
        // Only the model projection omits private refresh parameters. Match
        // the original block first, and preserve boundaries, text and sources.
        return block.replace(/^<!-- VCP_RAG_BLOCK_START \{[^\r\n]*?\} -->/, '<!-- VCP_RAG_BLOCK_START -->');
    });
    const clean = text => typeof text === 'string' && text.includes('VCP_RAG_BLOCK_START') ? remove(text) : text;
    const cleaned = messages.map(message => {
        const { content } = message;
        if (!Array.isArray(content)) {
            const text = clean(content);
            return text === content ? message : { ...message, content: text };
        }
        const parts = content.map(part => {
            const text = clean(part?.text);
            return text === part?.text ? part : { ...part, text };
        });
        return parts.some((part, index) => part !== content[index]) ? { ...message, content: parts } : message;
    });
    for (const key of Reflect.ownKeys(messages)) {
        if (!Object.hasOwn(cleaned, key)) Object.defineProperty(cleaned, key, Object.getOwnPropertyDescriptor(messages, key));
    }
    return cleaned;
}

function rememberBlock(block) {
    execution.currentCoreNativeAuthority()?.blocks.add(block);
}

function assertCurrent() {
    execution.currentCoreNativeAuthority()?.assertCurrent();
}

function canRefresh(block) {
    return !execution.isCoreTurn() || execution.currentCoreNativeAuthority()?.blocks.has(block) === true;
}

module.exports = { allows, usesPublicDiary, matchesPublicSource, matchesIndexedSource, rememberBlock, canRefresh, assertCurrent, allowedNames, allowsPath, assertPath,
    allowsWrite, assertWrite, allowsWritePath, assertWritePath, assertWriteCurrent, resolveFolder, ownsDiary, bindAuthor,
    stripOldBlocks, isCoreTurn: execution.isCoreTurn };
