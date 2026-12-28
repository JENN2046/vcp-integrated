'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { digest } = require('./approvalReceiptAuthority');
const { fileScope, commands, isRead } = require('@vcp/core-rules/file-operations');

function localScope(plugin, config) {
    if (plugin.isDistributed || plugin.pluginSource === 'external' ||
        plugin.basePath !== path.resolve(__dirname, '../Plugin/FileOperator') ||
        plugin.entryPoint?.command !== 'node FileOperator.js' || plugin.communication?.protocol !== 'stdio') return;
    return fileScope(config().ALLOWED_DIRECTORIES);
}

// Authority comes from the caller's selected native adapter and exact command
// projection, never from error strings or an "effect" supplied by a peer.
// Share the native file adapter's real roots, aliases, command classifier
// and child-process scope. A broader root set is never an owner's project.
function personalFiles(plugin, config) {
    const current=()=>localScope(plugin,config);
    if(!current())return;
    const space=()=>{
        const root=require('./requestExecutionContext').ownerProject();
        const files=current();
        if(root && files?.directories.length===1 && files.directories[0]===root && files.allows(root))
            return root;
    };
    return {
        personalResource:'workspace',
        matches:live=>live===plugin && !!current(),
        describeScope:(policy,declared)=>policy.project && policy.project===space() ?
            declared.filter(c=>isRead(c.command || c.commandIdentifier)):null,
        assertCoreAuthority(args){
            const root=space();
            if(!root || !commands(args).every(isRead))throw require('../core/nativeCapabilityGrants').denied();
            return {access:'read',space:root};
        },
        environment(){
            const root=space();
            if(!root)throw require('../core/nativeCapabilityGrants').denied();
            return {LANG:'C.UTF-8',PATH:process.env.PATH,ALLOWED_DIRECTORIES:root,VCP_FILE_SCOPE:current().revision};
        }
    };
}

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

// Match exact targets and parent/child scopes. Include both the original
// filesystem identity (the same tuple as the R3 grant) and the pathname
// digest so that moving a directory or replacing a file cannot clear a hold.
function writeScope(paths, signedIdentity, autoRename = new Set()) {
    const targets = new Set(), lineage = new Set();
    function add(key, leaf) {
        lineage.add(key);
        if (leaf) targets.add(key);
    }
    if (signedIdentity) add(signedIdentity, true);
    for (const target of paths) {
        for (let dir = target;; dir = path.dirname(dir)) {
            add(digest(['path', dir]), dir === target);
            const stat = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
            if (stat) {
                const identity = digest([String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
                add(identity, dir === target);
                if (dir === path.dirname(target)) {
                    // A new file has no inode yet. Bind the name to its
                    // directory even when that directory is later moved.
                    const { name, ext, base } = path.parse(target);
                    add(digest([identity, base]), true);
                    // getUniqueFilePath may choose "name(N).ext". Include
                    // those aliases without locking every sibling file.
                    if (autoRename.has(target)) add(digest(['unique', identity, base]), true);
                    const stem = name.replace(/\([1-9]\d*\)$/, '');
                    if (stem !== name) add(digest(['unique', identity, stem + ext]), false);
                }
            }
            if (dir === path.dirname(dir)) break;
        }
    }
    return { targets: [...targets], lineage: [...lineage] };
}

function projectEffect(space, identity) {
    return writeScope([space], identity);
}

// Only called with the selected native adapter's scope. Other transports
// cannot claim a read by passing an argument that merely looks like one.
function fileEffect(scope, args) {
    if (!scope) return;
    const actions = commands(args);
    if (actions.every(isRead)) return false;
    // Distributed registration proves an authorized scope, but exposes no
    // canonical host paths. Different revisions do not prove disjointness.
    if (!scope.directories) return {};
    const { batchParameters, getPathParameter, getSourcePathParameter, getDestinationPathParameter,
        unwrapLocalFileUrl } = require('../Plugin/FileOperator/parameters');
    const targets = new Set(), renamed = new Set(), pending = {};
    function include(value, autoRename = false, creationIndex) {
        const target = unwrapLocalFileUrl(value)?.trim();
        if (!target || !path.isAbsolute(target) || !scope.allows(path.resolve(target))) {
            for (const dir of scope.directories) targets.add(dir);
            return;
        }
        const resolved = path.resolve(target);
        targets.add(resolved);
        if (autoRename) renamed.add(resolved);
        if (creationIndex && (autoRename || !fs.existsSync(resolved))) {
            // No final inode yet. Only a trusted per-item receipt can narrow
            // this provisional directory hold, never the original targets.
            let dir = path.dirname(resolved);
            while (!fs.existsSync(dir) && dir !== path.dirname(dir)) dir = path.dirname(dir);
            pending[creationIndex] = writeScope([dir]).targets;
        }
    }
    actions.forEach((action, i) => {
        if (isRead(action)) return;
        const params = args.command1 ? batchParameters(args, i + 1) : args;
        switch (action) {
            case 'MoveFile': case 'RenameFile': case 'CopyFile':
                if (action !== 'CopyFile') include(getSourcePathParameter(params));
                include(getDestinationPathParameter(params), action !== 'RenameFile', i + 1);
                break;
            case 'WriteFile': case 'WriteEscapedFile':
                include(getPathParameter(params), true, i + 1);
                break;
            case 'AppendFile': case 'CreateDirectory':
                include(getPathParameter(params), false, i + 1);
                break;
            case 'EditFile': case 'ApplyDiff': case 'UpdateHistory': case 'DeleteFile':
                include(getPathParameter(params));
                break;
            default:
                for (const dir of scope.directories) targets.add(dir);
        }
    });
    const effect = writeScope(targets, undefined, renamed);
    if (Object.keys(pending).length) effect.pending = pending;
    return effect;
}

function supplementLocalEffect(effect, items) {
    if (!effect?.targets) return;
    const extra = [], pending = { ...effect.pending };
    for (const item of items) {
        if (item.status !== 'success' || isRead(item.command) ||
            typeof item.objectIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(item.objectIdentity)) continue;
        extra.push(item.objectIdentity);
        delete pending[item.index];
    }
    if (extra.length) return {
        targets: [...new Set([...effect.targets, ...extra])],
        lineage: [...new Set([...effect.lineage, ...extra])],
        ...(Object.keys(pending).length && { pending })
    };
}

function delegatedEffect(grant, authority, service, args) {
    // A signed personal project uses the same dispatcher and durable file
    // fence as a delegation. Keep its resource claim separate from a task.
    if (!grant && authority?.space && service?.personalResource==='workspace' &&
        service===require.cache[require.resolve('../Plugin/ProjectForge/index.cjs')]?.exports) {
        if (authority.access==='read') return false;
        if (authority.access==='edit') return args.command==='Develop' && args.operation==='check'
            ? false : projectEffect(authority.space);
    }
    if (!grant || !authority || authority.space !== grant.space) return;
    if (authority.access === 'read') return false;
    if (authority.access !== 'edit') return;
    // The signed build grants Develop the right to edit. Its check-only
    // branch returns before any project write. Do not infer this for peers.
    if (grant.build && service?.build === grant.build &&
        service === require.cache[require.resolve('../Plugin/ProjectForge/index.cjs')]?.exports &&
        args.command === 'Develop' && args.operation === 'check') return false;
    return projectEffect(grant.space);
}

module.exports = { digest, personalFiles, localScope, receiptFor, fileEffect, projectEffect, delegatedEffect, supplementLocalEffect };
