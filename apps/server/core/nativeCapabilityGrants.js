'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { failure } = require('./store');

const rejectedBeforeEffect = new WeakSet();
const diaryId = /^[\p{L}\p{N}_ -]{1,96}$/u;
const identity = /^(?:aa:)?[a-zA-Z0-9_-]{1,200}$/;
const stableId = /^[a-zA-Z0-9_-]{1,200}$/;
const privateGrantFile = Symbol();
const personalDomain = Symbol();
const ownTimeline = Symbol();
const publicDiary = Symbol();
const workspaceHistory = Symbol();

// Native DailyNote treats these names as the public folder namespace.
function isPublicDiaryName(name) {
    const normalized = name.normalize('NFC').replaceAll('日记本', '').replace(/\s+/g, '');
    return normalized === '公共' || normalized.startsWith('公共的') || normalized.startsWith('公共_');
}

// v3 explicitly admits active formal owners. Only exclusions and existing native
// folder exceptions need entries. The derived namespace is reserved at activation.
function personalFolder(doc, workspace, id, subject, activeOwner) {
    if (doc?.version !== 3 || !doc[privateGrantFile] || subject?.kind !== 'owner' ||
        typeof id !== 'string' || !stableId.test(id) || !activeOwner?.(id)) return;
    const exceptions = doc.personalMemory;
    if (!exceptions || typeof exceptions !== 'object' || Array.isArray(exceptions)) return;
    const folders = new Set();
    for (const [owner, folder] of Object.entries(exceptions)) {
        if (!stableId.test(owner)) return;
        if (folder === null) continue;
        if (typeof folder !== 'string' || folder.trim() !== folder || !diaryId.test(folder) || /^owner-/i.test(folder)) return;
        const key = folder.normalize('NFC').toLowerCase();
        if (folders.has(key)) return;
        folders.add(key);
    }
    if (Object.hasOwn(exceptions, id)) return exceptions[id] ?? undefined;
    return 'owner-' + createHash('sha256').update(JSON.stringify([workspace, id])).digest('hex');
}
// Optional operator-owned bindings share ONLY explicit diary grants. Formal history
// ownership, AA task/attempt identity, and every other capability remain route-local.
function diaryBinding(document, id) {
    if (!document) return { state: 'invalid' };
    if (!Object.hasOwn(document, 'diaryBindings')) return { state: 'none' };
    const bindings = document.diaryBindings;
    if (!Array.isArray(bindings) || bindings.length > 64) return { state: 'invalid' };
    // Version 1 bindings pinned prompt hashes. Do not silently reinterpret their
    // authority when upgrading; unrelated exact route grants remain usable.
    if (document.version === 1) {
        return bindings.some(row => row && (id === row.ownerId ||
            typeof row.aaBaseName === 'string' && id === 'aa:' + row.aaBaseName))
            ? { state: 'legacy' } : { state: 'none' };
    }
    const owners = new Set(), bases = new Set(), names = new Set(), aliases = new Set();
    let found;
    for (const row of bindings) {
        if (!row || typeof row !== 'object' || Array.isArray(row) ||
            Object.keys(row).sort().join(',') !== 'aaBaseName,aaName,agentAlias,ownerId' ||
            typeof row.ownerId !== 'string' || !stableId.test(row.ownerId) ||
            typeof row.aaBaseName !== 'string' || !stableId.test(row.aaBaseName) ||
            typeof row.aaName !== 'string' || row.aaName !== row.aaName.trim() || !row.aaName ||
            row.aaName.length > 200 || /[\u0000-\u001f\u007f]/u.test(row.aaName) ||
            typeof row.agentAlias !== 'string' || !diaryId.test(row.agentAlias) ||
            owners.has(row.ownerId) || bases.has(row.aaBaseName) || names.has(row.aaName) ||
            aliases.has(row.agentAlias)) return { state: 'invalid' };
        // Never allow a bound AA route to retain a second independent diary grant.
        if (Object.hasOwn(document.agents['aa:' + row.aaBaseName] || {}, 'diaries')) return { state: 'invalid' };
        owners.add(row.ownerId); bases.add(row.aaBaseName); names.add(row.aaName); aliases.add(row.agentAlias);
        if (id === row.ownerId || id === 'aa:' + row.aaBaseName) {
            found = { ownerId: row.ownerId, aaBaseName: row.aaBaseName, aaName: row.aaName,
                agentAlias: row.agentAlias };
        }
    }
    return found ? { state: 'bound', binding: found, signature: JSON.stringify(found) } : { state: 'none' };
}

function matchesIdentity(binding, id, subject) {
    const route = id === binding.ownerId ? 'owner' : 'aa';
    return subject?.kind === route && subject.alias === binding.agentAlias &&
        (route === 'owner' || subject.name === binding.aaName);
}

function createGrantReader(directory, activeOwner) {
    const file = path.join(directory, 'native-capability-grants.json');
    let legacyReported = false, fileObserved = false;
    // This file is governed by the Core operator, outside all Agent and device configuration APIs.
    const document = workspace => {
        let fd;
        try {
            fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            fileObserved = true;
            const stat = fs.fstatSync(fd);
            const windowsPrivate=process.platform==='win32' && require('@vcp/core-rules/windows-private').ownerOnly(file);
            if (!stat.isFile() || stat.nlink !== 1 || (process.platform==='win32' ? !windowsPrivate : (stat.mode & 0o022) !== 0) || stat.size > 65536) return null;
            const bytes = Buffer.alloc(65537);
            const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
            if (size > 65536) return null;
            const grant = JSON.parse(bytes.subarray(0, size).toString('utf8'));
            if (![1, 2, 3].includes(grant?.version) || grant.workspace !== workspace ||
                !grant.agents || typeof grant.agents !== 'object' || Array.isArray(grant.agents)) return null;
            grant[privateGrantFile] = windowsPrivate || (stat.mode & 0o7777) === 0o600;
            return grant;
        } catch (error) {
            // A never-configured installation has no file. Losing an observed
            // file is not evidence that the operator opted into legacy routing.
            if (error?.code === 'ENOENT' && !fileObserved) return { agents: {} };
            fileObserved = true;
            return null;
        } finally {
            if (fd !== undefined) fs.closeSync(fd);
        }
    };
    const own = (doc, id) => {
        // Only a valid old document may omit the optional device restriction.
        // Other grant consumers still see no positive permissions on failure.
        if (!doc || typeof id !== 'string' || !identity.test(id)) return { 'distributed-node': [] };
        if (!Object.hasOwn(doc.agents,id)) return {};
        const grant = doc.agents[id];
        return grant && typeof grant === 'object' && !Array.isArray(grant)
            ? grant : { 'distributed-node': [] };
    };
    const read = (workspace, id) => own(document(workspace), id);
    const nativePublicDiary = (doc, name) => {
        if (!doc || !diaryId.test(name) || !isPublicDiaryName(name)) return false;
        const normalize = value => value.normalize('NFC').replaceAll('日记本', '').replace(/\s+/g, '').toLowerCase();
        const key = normalize(name);
        const same = value => typeof value === 'string' && normalize(value) === key;
        // The operator's existing grants and personal bindings can mark a
        // folder as restricted even if its name matches the native prefix.
        return !Object.entries(doc.personalMemory || {}).some(([owner, folder]) =>
            same(folder) || (folder === null && same(owner))) &&
            !Object.values(doc.agents).some(grant =>
                [...targets(grant || {}, 'diaries'), ...targets(grant || {}, 'diaryWrites')].some(same));
    };
    // Identity comes from host admission, never prompt text or model/tool arguments.
    // Pin the operator's stable binding for this execution; removal or replacement
    // cannot fall back to an older route-local grant during the same execution.
    read.forExecution = (workspace, id, subject) => {
        const initialDocument = document(workspace);
        const initial = diaryBinding(initialDocument, id);
        let requireDevices = subject?.deviceScopeRequired === true ||
            Object.hasOwn(own(initialDocument,id),'distributed-node');
        const verified = initial.state === 'bound' && matchesIdentity(initial.binding, id, subject);
        const admitted = personalFolder(initialDocument, workspace, id, subject, activeOwner);
        return () => {
            const doc = document(workspace), routeGrant = own(doc, id);
            // This execution may observe a restriction after admission too.
            // Losing that evidence must not reopen the implicit paired routes.
            requireDevices ||= Object.hasOwn(routeGrant,'distributed-node');
            const current = diaryBinding(doc, id);
            if ((initial.state === 'legacy' || current.state === 'legacy') && !legacyReported) {
                legacyReported = true;
                console.warn('[Core] CORE_NATIVE_BINDING_MIGRATION_REQUIRED: review diaryBindings and explicitly convert to version 2 stable identities.');
            }
            let diaries = [];
            const formalOwner = initialDocument?.version === 3 && doc?.version === 3 &&
                subject?.kind === 'owner' && stableId.test(id) && activeOwner?.(id);
            if (formalOwner || (initial.state === 'none' && current.state === 'none')) {
                diaries = targets(routeGrant, 'diaries');
            }
            if (verified && current.state === 'bound' && current.signature === initial.signature) {
                diaries = targets(own(doc, initial.binding.ownerId), 'diaries');
            }
            const folder = admitted && admitted === personalFolder(doc, workspace, id, subject, activeOwner)
                ? admitted : undefined;
            const shared = doc?.version === 3 && doc[privateGrantFile] &&
                (subject?.kind === 'owner' && activeOwner?.(id) ||
                    subject?.kind === 'aa' && (verified && current.signature === initial.signature ||
                        initial.state === 'none' && current.state === 'none')) &&
                !['invalid','legacy'].includes(initial.state) &&
                !['invalid','legacy'].includes(current.state);
            return { ...(requireDevices && { 'distributed-node': [] }), ...routeGrant,
                diaries: folder ? [...new Set([...diaries, folder])] : diaries,
                [personalDomain]: folder,
                // A derived month index is never a general diary grant. Refuse
                // collisions even if another owner's directory differs by case.
                [ownTimeline]: name => folder && folder === subject.alias &&
                    name.toLowerCase() === (folder+'timeline').toLowerCase() &&
                    !Object.values(doc.personalMemory).some(v=>v?.toLowerCase()===name.toLowerCase()),
                [workspaceHistory]: capability => shared && !Object.hasOwn(own(initialDocument, id), capability),
                [publicDiary]: name => shared && nativePublicDiary(initialDocument, name) && nativePublicDiary(doc, name) };
        };
    };
    return read;
}

function targets(grants, capability) {
    if (capability === personalDomain) return grants[personalDomain] ? [grants[personalDomain]] : [];
    const list = grants && Object.hasOwn(grants, capability) ? grants[capability] : null;
    const valid = capability === 'publicOrigins' ? /^https:\/\/[a-z0-9.-]+$/ :
        capability === 'publicRepositories' ? /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/ :
        ['diaries', 'diaryWrites'].includes(capability) ? diaryId : identity;
    return Array.isArray(list) && list.every(name =>
        typeof name === 'string' && name === name.trim() && valid.test(name)) ? list : [];
}

function createWorkAuthority(readGrants, workspace, agentId, fence, persona) {
    let snapshot;
    const read = readGrants?.forExecution?.(workspace, agentId, persona)
        || (() => readGrants?.(workspace, agentId) ?? {});
    const ownsHistory = capability => capability === 'TopicMemo' || capability === 'DeepMemo';
    const permits = (grants, capability, name) => {
        if (capability === ownTimeline) return !!grants[ownTimeline]?.(name);
        if (targets(grants, capability).includes(name)) return true;
        if (capability === 'diaries') return grants[publicDiary]?.(name) === true;
        // Historical explicit routes keep their operator-defined bounds.
        return ownsHistory(capability) && grants[workspaceHistory]?.(capability) &&
            !Object.hasOwn(grants, capability) && stableId.test(name);
    };
    // A wake may lose its ceiling or named scope. Never fall back to the
    // wider mode if a restriction disappears during the same execution.
    let namedInvites = false, cappedInvites = false;
    const used = new Map();
    return {
        workspace, agentId, blocks: new Set(),
        // The resource read shares one snapshot until an asynchronous handoff or dispatch.
        beginResourceRead() { snapshot = undefined; },
        desktopTargets() {
            fence();
            return desktopTargets(read());
        },
        projectInviteAccess(baseName) {
            fence();
            if (!require('../Plugin/AgentAssistant/delegationContinuity').validBaseName(baseName)) return;
            const grants = read();
            const named = Object.hasOwn(grants, 'projectInviteRead') || Object.hasOwn(grants, 'projectInviteEdit');
            const capped = Object.hasOwn(grants, 'projectDelegation');
            namedInvites ||= named;
            cappedInvites ||= capped;
            const cap = grants.projectDelegation;
            if (cappedInvites && (!capped || (cap !== 'edit' && cap !== 'read'))) return;
            if (!namedInvites) return capped ? cap : undefined;
            // Match the exact AA route admitted by the native catalog. Do not
            // reuse desktop ID validation or widen diary or device permissions.
            const target = 'aa:' + baseName;
            const contains = key => Object.hasOwn(grants,key) && Array.isArray(grants[key]) && grants[key].includes(target);
            if (contains('projectInviteEdit')) return cap === 'read' ? 'read' : 'edit';
            if (contains('projectInviteRead')) return 'read';
        },
        publicOrigins() {
            fence();
            return targets(read(), 'publicOrigins').slice();
        },
        publicRepositories() {
            fence();
            return targets(read(), 'publicRepositories').slice();
        },
        personalFolder() {
            this.beginResourceRead();
            fence();
            snapshot = read();
            return snapshot[personalDomain];
        },
        ownsDiary(folder) {
            this.beginResourceRead();
            return typeof folder === 'string' && this.allows(personalDomain, folder);
        },
        ownsTimeline(alias, index) {
            return this.ownsDiary(alias) && this.allows(ownTimeline,index);
        },
        usesWorkspaceHistory(capability, name) {
            return this.allows(capability, name, { track: false }) &&
                name !== agentId && !targets(snapshot, capability).includes(name);
        },
        usesPublicDiary(name) {
            return snapshot?.[publicDiary]?.(name) === true &&
                !targets(snapshot, 'diaries').includes(name);
        },
        allows(capability, names, { track = true } = {}) {
            const requested = Array.isArray(names) ? names : [names];
            if (!requested.length) return false;
            const restricted = ownsHistory(capability) ? requested.filter(name => name !== agentId) : requested;
            if (restricted.length && snapshot === undefined) {
                fence();
                snapshot = read();
            }
            if (restricted.length) {
                if (!restricted.every(name => permits(snapshot, capability, name))) return false;
            }
            if (track && restricted.length) {
                if (!used.has(capability)) used.set(capability, new Set());
                for (const name of restricted) used.get(capability).add(name);
            }
            return true;
        },
        assert(capability, name, options) {
            if (!this.allows(capability, name, options)) throw denied();
        },
        assertCurrent() {
            if (!used.size) return;
            snapshot = read();
            for (const [capability, names] of used) {
                if ([...names].some(name => !permits(snapshot, capability, name))) throw failure('CORE_NATIVE_CAPABILITY_REVOKED', 403);
            }
        }
    };
}

// Bind autonomous reads to the same live personal domain as native writes.
// Do not infer ownership from shared diary or workspace history grants.
function personalReader(reader) {
    const scoped=()=>({});
    scoped.forExecution=(workspace,id,persona)=>{
        const read=reader.forExecution(workspace,id,persona);
        return ()=>{
            const grants=read(), folder=grants[personalDomain];
            // Preserve explicit route-local grants, never workspace/public
            // defaults (symbols), foreign history or shared diary access.
            const personal=Object.fromEntries(Object.entries(grants).filter(([key])=>
                !['diaries','diaryWrites','TopicMemo','DeepMemo'].includes(key)));
            if(folder)Object.assign(personal,{diaries:[folder],[personalDomain]:folder});
            return personal;
        };
    };
    return scoped;
}

function denied() {
    const error = failure('CORE_NATIVE_CAPABILITY_DENIED', 403);
    rejectedBeforeEffect.add(error);
    return error;
}

// Same resource list as the other per-Agent grants. An absent entry retains
// the paired origin / paired phone routes. An empty list is a denial.
function desktopTargets(grant) {
    return grant && Object.hasOwn(grant,'distributed-node') ? targets(grant,'distributed-node') : undefined;
}

module.exports = { desktopTargets, personalReader, createGrantReader, createWorkAuthority, denied,
    isDeniedBeforeEffect: error => rejectedBeforeEffect.has(error) };

// External execution retains the native grant authority and intersects it
// with resources explicitly granted to that binding. Implicit owner grants
// are never sufficient by themselves for an external actor.
module.exports.restrictGrantReader = (reader, resources) => {
    const intersect = original => {
        const allowed = resources();
        const result = {};
        for (const capability of Object.keys(allowed)) {
            if (Array.isArray(original[capability])) {
                result[capability] = original[capability].filter(name => allowed[capability].includes(name));
            }
        }
        if (allowed.diaries?.includes(original[personalDomain])) result[personalDomain] = original[personalDomain];
        return result;
    };
    const restricted = (workspace, id) => intersect(reader(workspace, id));
    restricted.forExecution = (workspace, id, persona) => {
        const current = reader.forExecution(workspace, id, persona);
        return () => intersect(current());
    };
    return restricted;
};
