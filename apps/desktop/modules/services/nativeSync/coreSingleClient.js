'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { fail, stable } = require('./protocol');
const { ownedJson } = require('./sharedLocal');
const { fieldsFrom, projectDesktopReferences } = require('./metadata');
const { DesktopAttachments } = require('./attachments');
const { durableJson } = require('./durableJson');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
// The native store addresses bytes by SHA-256 and original extension.
const attachmentKey = item => item.hash + path.extname(item.name || '');
const projectionFile = (directory, sharedId) => path.join(directory, 'core-single', digest(sharedId) + '-projection.json');
const active = new Set(['queued', 'running', 'waiting_approval', 'cancelling']);

// VCPChat 5d33fd04 createDataLane cadence, applied only to Core display deltas.
// Core already owns the model, budget, tool boundaries and terminal history.
function observeFrames(deliver, current) {
    let pending, timer, bytes = 0, count = 0, lastWrite = -Infinity;
    function flush() {
        clearTimeout(timer);
        const frame = pending;
        timer = pending = undefined;
        bytes = count = 0;
        if (frame && current()) deliver(frame, 'delta');
    }
    function write(data, type) {
        if (type !== 'delta' || !data.workId || typeof data.text !== 'string') {
            flush();
            if (current()) deliver(data, type);
            lastWrite = -Infinity;
            return;
        }
        const size = Buffer.byteLength(data.text);
        if (pending && (pending.workId !== data.workId || bytes + size > 65536)) flush();
        if (pending) pending.text += data.text;
        else pending = { ...data };
        bytes += size;
        const now = performance.now();
        const fresh = now - lastWrite >= 24;
        lastWrite = now;
        count++;
        if (fresh || count >= 32 || bytes >= 65536) flush();
        else timer ??= setTimeout(() => {
            try { flush(); } catch { console.warn('[Core] Preview delivery failed'); }
        }, 12);
    }
    return { write, flush };
}

class CoreSingleClient {
    constructor(runtime) {
        this.runtime = runtime;
        this.previews = new Map();
        this.observers = new Map(); // one existing Core stream per visible topic
        this.views = new Map(); // renderer view -> topic, never a Work owner
        this.histories = new Map();
        this.verifiedFiles = new Map();
    }

    file(mapping, name) {
        return path.join(this.runtime.dir, 'core-single', digest(mapping.sharedId) + '-' + name + '.json');
    }

    async history(descriptor) {
        return this.refreshProjection(this.mapping(descriptor));
    }

    async refreshProjection(mapping) {
        const existing = this.histories.get(mapping.sharedId);
        if (existing) return existing;
        const task = this.readHistory(mapping);
        this.histories.set(mapping.sharedId, task);
        try { return await task; }
        finally { this.histories.delete(mapping.sharedId); }
    }

    // Keep only in-process verification stamps. Recheck bytes on first use,
    // on metadata changes and on explicit opens, including while offline.
    async verified(src, hash, size, force = false) {
        if (!src || !/^[a-f0-9]{64}$/.test(hash)) return false;
        const r = this.runtime;
        try {
            const { file, stat } = await (r.attachments?.localFile
                ? r.attachments.localFile({ src })
                : DesktopAttachments.prototype.localFile.call({root:r.root}, { src }));
            if (size != null && stat.size !== size) return false;
            const stamp = [hash, stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(':');
            if (!force && this.verifiedFiles.get(file) === stamp) return true;
            this.verifiedFiles.delete(file);
            if (digest(await fs.readFile(file)) !== hash) return false;
            if (this.verifiedFiles.size >= 1024) this.verifiedFiles.clear();
            this.verifiedFiles.set(file, stamp);
            return true;
        } catch (error) {
            if (['ENOENT','ATTACHMENT_FILE_TOO_LARGE'].includes(error.code)) return false;
            throw error;
        }
    }

    async checkOpenedAttachment(descriptor, {messageId, hash, name, sticker}) {
        const r = this.runtime, mapping = this.mapping(descriptor);
        r.assertSharedAccess();
        if (typeof messageId !== 'string' || !messageId || !/^[a-f0-9]{64}$/.test(hash))
            throw fail('INVALID_ATTACHMENT');
        // Resolve from the owned projection only. Never download an IPC-supplied URL or path.
        const locate = projection => {
            const message = projection?.history.find(m => m.id === messageId);
            if (sticker !== undefined) {
                const entry = message?.nativeStickerFiles?.find(x => x.src === sticker && x.hash === hash);
                return entry && {src:entry.file};
            }
            // The same bytes may be cached under different extensions.
            // A name is only a selector within this message, never a path.
            const matches = message?.attachments?.filter(a => a.hash === hash) || [];
            if (name === undefined) return matches.length === 1 ? matches[0] : undefined;
            return matches.find(a => a.name === name);
        };
        const entry = locate(await ownedJson(r.root,projectionFile(r.dir,mapping.sharedId),{optional:true}));
        if (!entry) throw fail('CORE_ATTACHMENT_NOT_FOUND');
        if (await this.verified(entry.src,hash,entry.size,true)) {
            r.assertSharedAccess();
            return {success:true,src:entry.src,repaired:false};
        }
        // Reuse the same serialized history refresh and current Core permissions.
        const refreshed = await this.refreshProjection(mapping);
        const current = locate(refreshed);
        if (!current || !await this.verified(current.src,hash,current.size,true))
            throw fail('ATTACHMENT_BLOB_MISSING');
        r.assertSharedAccess();
        return {success:true,src:current.src,repaired:true};
    }

    async readHistory(mapping) {
        const r = this.runtime;
        const file = projectionFile(r.dir, mapping.sharedId);
        const cached = await ownedJson(r.root, file, { optional: true });
        const decorate = result => ({ syncEnabled: true, core: true, ...result, revision: r.queue.revision(result.history) });
        try {
            let rows;
            let seq;
            if (cached?.noticeVersion === 1) {
                const current = new Map(cached.history.map(message => [message.id, message]));
                seq = cached.seq;
                for (;;) {
                    const changes = await r.send(this.route(mapping, 'changes?' + new URLSearchParams({ after: String(seq) })));
                    for (const event of changes.changes) {
                        if (event.message === null) current.delete(event.messageId);
                        else if (event.message) current.set(event.messageId, event.message);
                    }
                    seq = changes.next;
                    if (seq >= changes.head) break;
                }
                rows = [...current.values()].sort((a, b) => a.ordinal - b.ordinal);
            } else {
                rows = [];
                let before;
                for (;;) {
                    const query = new URLSearchParams({ limit: '500', ...(before && { before: String(before) }) });
                    const page = await r.send(this.route(mapping, 'messages?' + query));
                    if (seq !== undefined && seq !== page.seq) throw fail('CORE_SNAPSHOT_CHANGED');
                    seq = page.seq;
                    rows.unshift(...page.messages);
                    if (!page.hasMore || !page.nextBefore) break;
                    before = page.nextBefore;
                }
            }
            const previousMessages = new Map((cached?.history || []).map(message => [message.id, message]));
            const previous = new Map((cached?.history || []).flatMap(m => m.attachments || []).map(item => [attachmentKey(item), item]));
            const localByHash = new Map();
            let cacheChanged = false;
            const resolveAttachment = async item => {
                const old = previous.get(attachmentKey(item));
                if (await this.verified(old?.src,item.hash,item.size))
                    return { src:old.src, _fileManagerData:old._fileManagerData };
                if (!r.download || !r.storeAttachment) return {};
                const bytes = await r.download(this.route(mapping, 'blob/' + item.hash));
                if (digest(bytes) !== item.hash || (item.size != null && item.size !== bytes.length)) throw fail('ATTACHMENT_HASH_MISMATCH');
                const local = await r.storeAttachment(bytes, item.name, mapping.local.itemId, mapping.local.topicId, item.type);
                cacheChanged = true;
                return {src:local.internalPath, _fileManagerData:local};
            };
            for (const message of rows) {
                if (message.nativeStickerReferences?.length && r.download && r.storeAttachment) {
                    const old = previousMessages.get(message.id);
                    const existing = new Map((old?.revision === message.revision ? old.nativeStickerFiles || [] : [])
                        .map(file => [file.src, file]));
                    const references = new Map(message.nativeStickerReferences.map(ref => [ref.src,ref]));
                    const files = await Promise.all(Array.from(references.values(),async ref => {
                        const previousFile = existing.get(ref.src);
                        if (previousFile && await this.verified(previousFile.file,previousFile.hash)) return previousFile;
                        try {
                            const route = this.route(mapping, 'stickers/' + encodeURIComponent(message.id) + '/' + ref.index);
                            const bytes = await r.download(route);
                            const local = await r.storeAttachment(bytes, ref.file, mapping.local.itemId, mapping.local.topicId, ref.type);
                            cacheChanged = true;
                            return { src: ref.src, file: local.internalPath, hash: digest(bytes) };
                        } catch (error) {
                            if (error.code === 'STICKER_UNAVAILABLE' || error.status === 404) return null;
                            throw error;
                        }
                    }));
                    message.nativeStickerFiles = files.filter(Boolean);
                    if (message.nativeStickerFiles.length !== existing.size) cacheChanged = true;
                }
                message.attachments = await Promise.all(message.attachments.map(async item => {
                    const key = attachmentKey(item);
                    if (!localByHash.has(key)) localByHash.set(key,resolveAttachment(item));
                    return { ...item, ...await localByHash.get(key) };
                }));
            }
            const result = { history: rows, seq, noticeVersion: 1 };
            r.assertSharedAccess();
            if (cached?.noticeVersion !== 1 || cached.seq !== seq || cached?.history?.length !== rows.length || cacheChanged) await durableJson(file, result);
            return decorate(result);
        } catch (error) {
            if (error.code !== 'NETWORK_UNAVAILABLE' || error.status || !cached) throw error;
            return decorate({ ...cached, offline: true });
        }
    }

    async acknowledgeDisplayedHistory(descriptor, seq) {
        if (!Number.isSafeInteger(seq) || seq < 0) throw fail('INVALID_CORE_CURSOR');
        return this.runtime.send(this.route(this.mapping(descriptor), 'read-marker'), { body: { seq } });
    }

    async upload(mapping, messageId, item) {
        const r = this.runtime;
        if (!r.attachments) throw fail('ATTACHMENTS_NOT_ENABLED');
        const { file } = await r.attachments.localFile(item);
        const bytes = await fs.readFile(file);
        const hash = digest(bytes);
        const name = path.win32.basename(path.basename(item.name || item._fileManagerData?.name || 'image.png'));
        const prefix = this.route(mapping, 'attachments/uploads');
        const response = await r.send(prefix, { body: {
            requestId: 'file_' + digest(JSON.stringify([messageId, hash, name])),
            name, size: bytes.length, expectedHash: hash,
            ...(item.type && item.type !== 'application/octet-stream' && { type: item.type })
        } });
        const upload = prefix + '/' + response.uploadId;
        for (let offset = response.offset; response.state !== 'ready' && offset < bytes.length; offset += response.chunkSize) {
            await r.send(upload + '/chunks', { body: { offset, data: bytes.subarray(offset, offset + response.chunkSize).toString('base64') } });
        }
        const finished = await r.send(upload + '/finish', { body: {} });
        if (finished.hash !== hash) throw fail('ATTACHMENT_HASH_MISMATCH');
        if (finished.parseError) throw fail(finished.parseError);
        return response.uploadId;
    }

    async lookupReceipt(mapping, requestId) {
        const { executions } = await this.runtime.send(this.route(mapping, 'receipt?requestId=' + encodeURIComponent(requestId)));
        return executions.find(row => row.requestId === requestId && row.topicKey === mapping.sharedId);
    }

    async send(descriptor, message, phase) {
        if (this.runtime.readOnly) throw fail('SHARED_READ_ONLY');
        const dispatch = phase === 'dispatch' || phase === 'resume';
        const projected = dispatch ? {} : projectDesktopReferences(message);
        const references = projected.desktopReferences || [];
        if (references.some(ref => ref.kind !== 'workspace')) throw fail('CORE_RESOURCE_REFERENCE_NOT_SUPPORTED');
        const mapping = this.mapping(descriptor);
        const r = this.runtime;
        return r.execution.run(mapping.sharedId, async () => {
            if (!dispatch) await this.announceResources();
            const file = this.file(mapping, 'draft');
            let draft = await ownedJson(r.root, file, { optional: true });
            const binding = message.submissionScope && r.captureRedoAuthority();
            if (binding && binding.submissionScope !== message.submissionScope ||
                draft?.submissionScope && draft.submissionScope !== r.captureRedoAuthority().submissionScope)
                throw fail('CORE_SUBMISSION_BINDING_CHANGED');
            if (draft?.submissionScope && !binding) throw fail('CORE_PREVIOUS_SUBMISSION_UNCONFIRMED');
            if (dispatch) {
                // Empty lookup is never a rejection. Even explicit recovery
                // races safely with a late original by using the frozen payload.
                if (phase === 'resume') {
                    const receipt = await this.lookupReceipt(mapping,message.requestId);
                    binding.assertCurrent();
                    if (receipt) {
                        if (draft?.requestId === message.requestId) await binding.writeDraft(file,{});
                        return {handled:true,core:true,serverSession:{executionId:receipt.id}};
                    }
                }
                if (!draft || draft.requestId !== message.requestId || draft.submissionScope !== binding.submissionScope)
                    throw fail('CORE_SUBMISSION_UNCONFIRMED');
                // The same serialized draft cannot be replaced after a network
                // attempt, even if a response (or the whole process) is lost.
                if (draft.preparedOnly) {
                    delete draft.preparedOnly;
                    await binding.writeDraft(file,draft);
                }
            } else {
                const override = message.modelOverride ? {model:message.modelOverride} : {};
                const signature = stable({ text: message.content, ...override, attachments: projected.attachments?.map(item => [
                    item.name, item.hash || item._fileManagerData?.hash, item.size
                ]) || [], ...(references.length && { desktopReferences: references }) });
                if (draft?.requestId && phase === 'prepare' && draft.requestId !== message.requestId) {
                    // A failed preparation IPC never authorised /send. The next
                    // explicit edit can replace only such an unsubmitted draft.
                    if (!draft.preparedOnly) throw fail('CORE_PREVIOUS_SUBMISSION_UNCONFIRMED');
                    draft = null;
                }
                if (draft?.signature && draft.signature !== signature) throw fail('CORE_PREVIOUS_SUBMISSION_UNCONFIRMED');
                if (!draft?.requestId) {
                    const requestId = message.viewOwned ? message.requestId : randomUUID();
                    const attachments = [];
                    for (const item of projected.attachments || []) attachments.push(await this.upload(mapping, requestId, item));
                    draft = { requestId, signature, ...(binding && {submissionScope:binding.submissionScope}),
                        ...(phase === 'prepare' && {preparedOnly:true}), text: message.content, ...override, attachments,
                        ...(references.length && { desktopReferences: references }) };
                    if (binding) await binding.writeDraft(file,draft);
                    else await durableJson(file, draft);
                }
                if (phase === 'prepare') return {handled:true,prepared:true};
            }
            let accepted;
            try {
                accepted = await r.send(this.route(mapping, 'send'), { assertBinding:binding?.assertCurrent, body: {
                    requestId: draft.requestId, text: draft.text, attachments: draft.attachments, ...(draft.model && {model:draft.model}),
                    ...(draft.desktopReferences?.length && { desktopReferences: draft.desktopReferences })
                } });
            } catch (error) {
                if (error.status >= 400 && error.status < 500) {
                    if (error.code !== 'REQUEST_ID_REUSED' && phase !== 'resume') await durableJson(file, {});
                    throw error;
                }
                if (!message.viewOwned) throw error;
                accepted = await this.lookupReceipt(mapping, draft.requestId).catch(() => null);
                if (!accepted) throw fail('CORE_SUBMISSION_UNCONFIRMED');
            }
            // Once received, the server identity is authoritative even if the
            // next fetch fails. Keep it available for a retry of this draft.
            const snapshot = await this.history(descriptor).catch(() => ({ history: [] }));
            const userMessage = snapshot.history.find(row => row.id === accepted.messageId) || accepted.message;
            const history = snapshot.history.some(row => row.id === userMessage.id) ? snapshot.history : [...snapshot.history, userMessage];
            await durableJson(file, {});
            if (!message.viewOwned) this.observe(mapping);
            return { handled: true, success: true, history, userMessage, replyId: 'reply_' + accepted.id,
                serverSession: { executionId: accepted.id }, core: true };
        });
    }

    async regenerate(descriptor, target, expectedTail, redoAuthorityStamp, viewOwned) {
        const mapping = this.mapping(descriptor);
        const r = this.runtime;
        if (target?.missingReplyNotice) throw fail('CORE_REGENERATION_SOURCE_REQUIRED');
        const targetId = target?.id;
        const revision = target?.revision;
        if (typeof targetId !== 'string' || !targetId || !Number.isSafeInteger(revision) || revision < 1) {
            throw fail('MESSAGE_REVISION_CONFLICT');
        }
        const authority = r.captureRedoAuthority(redoAuthorityStamp);
        return r.execution.run(mapping.sharedId, async () => {
            authority.assertCurrent();
            const file = this.file(mapping, 'redo-draft');
            const writeDraft = value => authority.writeDraft(file, value);
            let draft = await ownedJson(r.root, file, { optional: true });
            authority.assertCurrent();
            let receipt;
            const route = () => 'messages/' + encodeURIComponent(draft.targetId) + '/redo';
            const body = () => ({ requestId: draft.requestId, revision: draft.revision,
                ...(draft.expectedTail && { expectedTail: draft.expectedTail }) });
            const settle = async () => {
                if (!draft.settling) {
                    draft = { ...draft, settling: true };
                    await writeDraft(draft);
                }
                authority.assertCurrent();
                let result;
                try { result = await authority.send(this.route(mapping, route() + '/settle'), { body: body() }); }
                catch (cause) {
                    authority.assertCurrent();
                    throw Object.assign(fail('CORE_PREVIOUS_SUBMISSION_UNCONFIRMED'), { cause });
                }
                authority.assertCurrent();
                if (result?.requestId !== draft.requestId || !(result.state === 'settled' ||
                    (result.state === 'accepted' && result.receipt?.id && result.receipt.requestId === draft.requestId)))
                    throw fail('CORE_PREVIOUS_SUBMISSION_UNCONFIRMED');
                await writeDraft({});
                authority.assertCurrent();
                return result.state === 'accepted' ? result.receipt : null;
            };
            if (draft?.requestId) {
                if (!draft.authority || stable(draft.authority) !== stable(authority.identity))
                    throw fail('CORE_REGENERATION_AUTHORITY_UNCONFIRMED');
                const changed = draft.targetId !== targetId || draft.revision !== revision ||
                    stable(draft.expectedTail ?? null) !== stable(expectedTail ?? null);
                if (!draft.settling) {
                    const query = new URLSearchParams({ requestId: draft.requestId });
                    const { executions } = await authority.send(this.route(mapping, 'receipt?' + query));
                    receipt = executions?.[0];
                }
                if (changed || draft.settling) {
                    if (receipt?.id) {
                        await writeDraft({});
                        authority.assertCurrent();
                    } else receipt = await settle();
                    if (receipt?.id) {
                        if (!viewOwned) this.observe(mapping);
                        throw fail('CORE_PREVIOUS_REGENERATION_RECOVERED');
                    }
                    // Never resend a request already fenced by /settle.
                    if (!changed) throw fail('CORE_PREVIOUS_REGENERATION_SETTLED');
                    draft = null;
                }
            }
            if (!draft?.requestId) {
                await r.define(descriptor, authority);
                authority.assertCurrent();
                draft = { requestId: randomUUID(), authority: authority.identity, targetId, revision,
                    ...(expectedTail && { expectedTail }) };
                await writeDraft(draft);
            }
            if (!receipt) {
                authority.assertCurrent();
                try { receipt = await authority.send(this.route(mapping, route()), { body: body() }); }
                catch (error) {
                    if (!['CORE_REGENERATION_SOURCE_REQUIRED','CORE_REGENERATION_HISTORY_CHANGED',
                        'CORE_REGENERATION_LATEST_REPLY_REQUIRED','MESSAGE_REVISION_CONFLICT','WORK_REVIEW_REQUIRED',
                        'CORE_CHECKPOINT_IMMUTABLE','WORK_SAFE_BOUNDARY_PENDING'].includes(error.code)) throw error;
                    receipt = await settle();
                    if (!receipt) throw error;
                }
            }
            if (!receipt?.id) throw fail('SHARED_REGENERATION_RECEIPT_INVALID');
            await writeDraft({});
            authority.assertCurrent();
            if (!viewOwned) this.observe(mapping);
            return { handled: true, coreRegenerated: true, workId: receipt.id };
        });
    }

    async invite(descriptor, localAgentId, redo) {
        if (this.runtime.readOnly) throw fail('SHARED_READ_ONLY');
        const mapping = this.mapping(descriptor);
        const member = this.runtime.nativeObject('agent', localAgentId);
        if (!member) throw fail('GROUP_MEMBER_UNAVAILABLE');
        const r = this.runtime;
        return r.execution.run(mapping.sharedId, async () => {
            const file = this.file(mapping, 'draft');
            const signature = stable({ inviteAgentId: member.id, ...(redo && { redo: redo.id }) });
            let draft = await ownedJson(r.root, file, { optional: true });
            if (draft?.signature && draft.signature !== signature) throw fail('CORE_PREVIOUS_SUBMISSION_UNCONFIRMED');
            if (!draft?.requestId) {
                const target = redo && (await this.history(descriptor)).history.find(message => message.id === redo.id);
                if (redo && !target) throw fail('MESSAGE_NOT_FOUND');
                draft = { requestId: randomUUID(), signature, ...(target && { revision: target.revision }) };
                await durableJson(file, draft);
            }
            let accepted;
            try {
                accepted = await r.send(this.route(mapping, redo ? 'messages/' + encodeURIComponent(redo.id) + '/redo' : 'invitations'), {
                    body: { agentId: member.id, requestId: draft.requestId, ...(redo && { revision: draft.revision }) }
                });
            } catch (error) {
                if (error.status >= 400 && error.status < 500 && error.code !== 'REQUEST_ID_REUSED') await durableJson(file, {});
                throw error;
            }
            await durableJson(file, {});
            this.observe(mapping);
            return { ...accepted, success: true, core: true };
        });
    }

    async gameEvent(descriptor, { messageId, event, seats }) {
        const mapping = this.mapping(descriptor);
        return this.runtime.send(this.route(mapping, 'game-event'), { body: { id: messageId, event,
            seats: seats.map(({ name }) => ({ name })) } });
    }

    async gameTurn(descriptor, { agentId, observation, attempt = 0, reminder, model }) {
        if (this.runtime.readOnly) throw fail('SHARED_READ_ONLY');
        const mapping = this.mapping(descriptor);
        const r = this.runtime;
        const member = r.nativeObject('agent', agentId);
        if (!member) throw fail('GROUP_MEMBER_UNAVAILABLE');
        await this.announceResources();
        const requestId = 'game_' + digest(JSON.stringify([mapping.sharedId, observation.decisionId, attempt]));
        const accepted = await r.send(this.route(mapping, 'game-turn'), {
            body: { agentId: member.id, requestId, observation, reminder, ...(model && { model }) }
        });
        this.observe(mapping);
        const { setTimeout } = require('node:timers/promises');
        while (!r.closed) {
            const { works } = await r.send(this.route(mapping, 'works'));
            const work = works.find(item => item.id === accepted.id);
            if (!work) throw fail('GAME_WORK_UNAVAILABLE');
            if (work.status === 'completed') return work;
            if (!active.has(work.status)) throw fail(work.errorCode || 'GAME_WORK_UNSETTLED');
            await setTimeout(250);
        }
        throw fail('HOST_DRAINING');
    }

    groupMode(descriptor) {
        const mapping = this.mapping(descriptor);
        const parentId = this.runtime.state.objects[mapping.sharedId].parentId;
        return this.runtime.configs.state.objects[parentId]?.config?.mode;
    }

    presentJev(mapping, state) {
        if (!state) return state;
        const local = id => id ? this.runtime.localFor(id)?.localId || id : null;
        return { ...state, groupId: mapping.local.itemId, topicId: mapping.local.topicId,
            currentAgentId: local(state.currentAgentId), queue: state.queue.map(local), manualQueue: state.manualQueue.map(local) };
    }

    async jev(descriptor, action, localAgentId) {
        const mapping = this.mapping(descriptor);
        const r = this.runtime;
        const agentId = localAgentId && r.nativeObject('agent', localAgentId)?.id;
        if (localAgentId && !agentId) throw fail('GROUP_MEMBER_UNAVAILABLE');
        this.observe(mapping);
        const result = await r.send(this.route(mapping, 'jev'),
            action ? { body: { action, ...(agentId && { agentId }) } } : undefined);
        return action ? { ...result, state: this.presentJev(mapping, result.state) } : this.presentJev(mapping, result);
    }

    async mutate(descriptor, intent) {
        const edit = intent?.source === 'message-edit';
        const op = intent?.operations?.[0];
        const expected = edit ? op?.expected : op?.expected?.[0];
        if (intent?.operations?.length !== 1 || !expected?.id ||
            !(edit && op.kind === 'edit' || intent.source === 'message-remove' && op.kind === 'delete' && op.ids?.length === 1)) {
            throw fail('CORE_COMMAND_NOT_MIGRATED');
        }
        const mapping = this.mapping(descriptor);
        const current = await this.history(descriptor);
        const target = current.history.find(message => message.id === expected.id);
        const { messagePreconditionValue } = await import('../../chat/historyMessageIntent.mjs');
        if (!target || messagePreconditionValue(target) !== messagePreconditionValue(expected)) throw fail('HISTORY_MESSAGE_CONFLICT');
        await this.runtime.send(this.route(mapping, 'messages/' + encodeURIComponent(target.id)), { body: {
            requestId: 'edit_' + digest(stable([target.id, target.revision, edit ? op.set.content : null])),
            revision: target.revision, remove: !edit, ...(edit && { text: op.set.content })
        } });
        return { ...await this.history(descriptor), handled: true, success: true };
    }

    async compact(descriptor, settings, requestId, throughMessageId = null) {
        const mapping = this.mapping(descriptor);
        if (this.runtime.readOnly) throw fail('SHARED_READ_ONLY');
        const r = this.runtime, file = this.file(mapping, 'compaction-command');
        return r.execution.run('compact:' + mapping.sharedId, async () => {
            const legacy = await ownedJson(r.root, this.file(mapping, 'compaction'), { optional: true });
            if (legacy?.id) {
                const snapshot = await this.history(descriptor);
                const message = snapshot.history.find(item => item.id === legacy.message?.id);
                if (!message || message.content !== legacy.message?.content ||
                    stable(message.contextCompaction) !== stable(fieldsFrom(legacy.message).contextCompaction)) {
                    throw fail('CORE_COMPACTION_LEGACY_PUBLICATION_PENDING');
                }
                await durableJson(this.file(mapping, 'compaction'), {});
                return { success: true, message, history: snapshot.history };
            }
            let body = await ownedJson(r.root, file, { optional: true });
            if (!body?.requestId) {
                const templates = ['contextCompactionPrompt', 'contextCompactionSendPrompt', 'contextCompactionMainPrompt'];
                body = { requestId, ...(throughMessageId !== null && { throughMessageId }),
                    model: settings.contextCompactionModel, fallbackModel: settings.contextCompactionFallbackModel || '',
                    ...Object.fromEntries(templates.filter(field => typeof settings[field] === 'string').map(field => [field, settings[field]])) };
                await durableJson(file, body);
            }
            let result;
            try {
                // Reconcile the original intent on retry. Older Core releases
                // must never accept a bounded request as a whole-topic one.
                const { COMPACTION_TIMEOUT_MS } = await import('../../chat/contextCompactionState.js');
                result = await r.send(this.route(mapping, body.throughMessageId != null ? 'compact/through' : 'compact'), {
                    body, signal: AbortSignal.timeout(COMPACTION_TIMEOUT_MS)
                });
            } catch (error) {
                if (error.status && !['NETWORK_UNAVAILABLE', 'CORE_COMPACTION_OUTCOME_UNKNOWN', 'CORE_PROVIDER_OUTCOME_UNKNOWN'].includes(error.code)) {
                    await durableJson(file, {});
                }
                throw error;
            }
            const snapshot = await this.history(descriptor);
            const message = snapshot.history.find(item => item.id === result.messageId);
            if (!result?.success || snapshot.seq < result.seq || !message?.contextCompaction) throw fail('SHARED_CHECKPOINT_PROJECTION_CONFLICT');
            await durableJson(file, {});
            return { success: true, message, history: snapshot.history };
        });
    }

    async cancelCompact(descriptor) {
        if (this.runtime.readOnly) throw fail('SHARED_READ_ONLY');
        const mapping = this.mapping(descriptor);
        const file = this.file(mapping, 'compaction-command');
        const pending = await ownedJson(this.runtime.root, file, { optional: true });
        if (!pending?.requestId) return { success: true, cancelRequested: false };
        return this.runtime.send(this.route(mapping, 'compact/cancel'), { body: { requestId: pending.requestId } });
    }

    async control(descriptor, executionId, action, requestId = randomUUID(), evidenceVersion) {
        const mapping = this.mapping(descriptor);
        const result = await this.runtime.send(this.route(mapping, 'works/' + encodeURIComponent(executionId) + '/' + action),
            { body: { requestId, ...(action === 'release' && { confirmed: true, evidenceVersion }) } });
        return { ...result, success: true, submitted: result.status === 'cancelling' || result.status === 'cancelled' };
    }

    steer(descriptor, workId, text, requestId) {
        const mapping = this.mapping(descriptor);
        return this.runtime.send(this.route(mapping, 'works/' + encodeURIComponent(workId) + '/steer'),
            { body: { requestId, text } });
    }

    async taskResult(descriptor, workId, taskId) {
        const mapping = this.mapping(descriptor);
        const result = await this.runtime.send(this.route(mapping,
            'works/' + encodeURIComponent(workId) + '/tasks/' + encodeURIComponent(taskId)));
        return { ...result, executionId: workId, task: { nativeTaskId: result.id }, topic: this.topic(mapping) };
    }

    async stopTask(descriptor, workId, taskId) {
        if (this.runtime.readOnly) throw fail('SHARED_READ_ONLY');
        const mapping = this.mapping(descriptor);
        const result = await this.runtime.send(this.route(mapping,
            'works/' + encodeURIComponent(workId) + '/tasks/' + encodeURIComponent(taskId) + '/stop'), { body: {} });
        return { ...result, success: true };
    }

    async setFlowlock(descriptor, action, options = {}) {
        if (this.runtime.readOnly) throw fail('SHARED_READ_ONLY');
        const mapping = this.mapping(descriptor);
        const response = await this.runtime.send(this.route(mapping, 'flowlock'), {
            body: { ...options, action, requestId: randomUUID() }
        });
        this.observe(mapping);
        return { ...response, success: true };
    }

    async timedTool(descriptor, { action, taskId }) {
        const route = this.route(this.mapping(descriptor), 'timed-tools');
        if (!/^core-timed-[a-f0-9]{64}$/.test(taskId || '')) throw fail('INVALID_CORE_TIMED_TASK');
        if (action === 'status') return this.runtime.send(route + '/' + taskId);
        if (action === 'cancel' && !this.runtime.readOnly) return this.runtime.send(route + '/' + taskId + '/cancel', { body: {} });
        throw fail('INVALID_CORE_TIMED_TASK');
    }

    async modelTrajectory(descriptor, limit, replyId) {
        const mapping = this.mapping(descriptor);
        const query = new URLSearchParams({ limit: String(Math.min(200, limit)) });
        let page = await this.runtime.send(this.route(mapping, 'model-trajectory?' + query));
        if (replyId && !page.records.some(record => record.replyMessageId === replyId)) {
            query.set('replyId', replyId);
            const focused = await this.runtime.send(this.route(mapping, 'model-trajectory?' + query));
            if (focused.records.length) page = focused;
        }
        this.runtime.assertSharedAccess();
        return page;
    }

    async status(descriptor, view) {
        const mapping = this.mapping(descriptor);
        if (!view) this.observe(mapping);
        else if (this.views.get(view) !== mapping.sharedId) throw fail('CORE_VIEW_CLOSED');
        else if (!this.observers.has(mapping.sharedId)) this.observe(mapping, false, view);
        const { works, flowlock, otherReviews, responsibilities, responsibilityUnavailable } = await this.runtime.send(this.route(mapping, 'works'));
        if (view && this.views.get(view) !== mapping.sharedId) throw fail('CORE_VIEW_CLOSED');
        const topic = this.topic(mapping);
        for (const work of works) if (!active.has(work.status)) this.previews.delete(work.id);
        for (const work of works.filter(work => active.has(work.status))) {
            const known = this.previews.get(work.id) || { executionId: work.id, sharedId: mapping.sharedId, text: '',
                connection: 'online', native: { kind: 'shared_session', state: work.status } };
            known.canCancel = !work.persistence && work.owner && ['queued', 'running', 'waiting_approval'].includes(work.status);
            this.previews.set(work.id, known);
        }
        return { enabled: true, core: true, readOnly: this.runtime.readOnly === true || this.runtime.canExecute?.() === false,
            connection: 'online', freshness: 'current', observedAt: Date.now(), topic, coreFlowlock: flowlock, otherReviews, ...(responsibilities && {responsibilities}), ...(responsibilityUnavailable && {responsibilityUnavailable}),
            executions: works.map(work => ({ ...work, shared: true, replyMessageId: work.replyId,
                toolInvocations: (work.tools || []).map(call => ({
                    invocationId: call.id, pluginName: call.name, state: call.status, errorCode: call.errorCode,
                })),
                nativeTasks: (work.tasks || []).map(task => ({ ...task, nativeTaskId: task.id, agentBaseName: task.agent,
                    stopAllowed: work.owner && ['accepted', 'waiting', 'running'].includes(task.state), resultRef: task.revision === 1 ? task.id : null })), state: work.status, requestId: work.id, canCancel: !work.persistence && work.owner && active.has(work.status),
                canAbandon: work.owner === true && work.status === 'review_required' && work.recovery?.canRelease === true && !!work.recovery.evidenceVersion })),
            serverSessions: [...this.previews.values()].filter(item => item.sharedId === mapping.sharedId) };
    }

    topic(mapping) {
        const local = mapping.local;
        return { ownerType: local.itemType, ownerId: local.itemId, topicId: local.topicId };
    }

    detach(view) {
        const key = this.views.get(view);
        this.views.delete(view);
        if (view === 'main') this.observer = null;
        if (!key || [...this.views.values()].includes(key)) return;
        this.observers.get(key)?.controller.abort();
        this.observers.delete(key);
        this.reportObservation();
        for (const [id, preview] of this.previews) if (preview.sharedId === key) this.previews.delete(id);
    }

    reportObservation() {
        if (!this.observation) return;
        const streams = [...this.observers.values()];
        const state = !streams.length ? 'idle' : streams.some(s => s.state === 'reconnecting') ? 'reconnecting'
            : streams.some(s => s.state === 'open') ? 'open' : 'connecting';
        this.runtime.connectionStatus?.observationChanged(this.observation, state);
        if (!streams.length) this.observation = null;
    }

    resumeObservation() {
        for (const current of [...this.observers.values()]) this.resumeStream(current);
    }

    resumeStream(current) {
        if (!current || current.controller.signal.aborted || this.runtime.closed) return;
        // Core sends a change_seq at least every 10s. Do not interrupt a
        // recently active stream or reissue any Work on a silent transport.
        clearTimeout(current.wakeTimer);
        const remaining = 12000 - (Date.now() - current.lastFrameAt);
        const restart = () => {
            if (this.observers.get(current.key) !== current || current.controller.signal.aborted || this.runtime.closed ||
                !this.runtime.connectionStatus?.snapshot().authenticated) return;
            this.observe(current.mapping, true, null);
        };
        if (remaining <= 0) return restart();
        // A short drop may precede the next heartbeat. Schedule a single
        // deadline, cancelled by the first fresh frame or a topic switch.
        current.wakeTimer = setTimeout(restart, Math.min(remaining, 12000));
        current.wakeTimer.unref?.();
    }

    observe(mapping, recovering = false, view = 'main') {
        const key = mapping.sharedId;
        if (view) {
            if (this.views.get(view) !== key) this.detach(view);
            this.views.set(view, key);
        }
        const existing = this.observers.get(key);
        if (existing && !recovering) {
            if (view === 'main') this.observer = existing;
            return;
        }
        existing?.controller.abort();
        const controller = new AbortController();
        const observer = { key: mapping.sharedId, controller, mapping, lastFrameAt: Date.now() };
        this.observers.set(key, observer);
        if (this.views.get('main') === key) this.observer = observer;
        for (const [id, preview] of this.previews) if (preview.sharedId === key) this.previews.delete(id);
        const r = this.runtime;
        this.observation ||= r.connectionStatus?.beginObservation();
        const signal = r.accessController ? AbortSignal.any([controller.signal, r.accessController.signal]) : controller.signal;
        const current = () => this.observers.get(key) === observer && !signal.aborted && !r.closed;
        const run = async () => {
            const { consumeSharedEvents } = await import('./sharedEventClient.mjs');
            const route = this.route(mapping, 'observe');
            while (!signal.aborted && !r.closed) {
                const frames = observeFrames((data, type) => this.onEvent(mapping, data, type, observer), current);
                try {
                    const response = await r.observeRequest(route, signal);
                    await consumeSharedEvents(response, (data, type) => {
                        if (!current()) return;
                        clearTimeout(observer.wakeTimer);
                        observer.lastFrameAt = Date.now();
                        if (observer.state !== 'open') {
                            observer.state = 'open';
                            this.reportObservation();
                        }
                        frames.write(data, type);
                    }, { signal, envelope: true }).finally(frames.flush);
                } catch (error) {
                    if (signal.aborted || r.closed || !current()) break;
                    // Core has no observable topic at this key anymore.
                    if (error.status === 404 && ['CORE_TOPIC_NOT_FOUND', 'CORE_CONVERSATION_DELETED'].includes(error.code)) break;
                    observer.state = 'reconnecting';
                    this.reportObservation();
                    if (error.code === 'SHARED_EVENT_PERMISSION_REQUIRED') break;
                    await require('node:timers/promises').setTimeout(1000, null, { signal }).catch(() => {});
                }
            }
        };
        observer.task = run().catch(() => {}).finally(() => {
            clearTimeout(observer.wakeTimer);
            if (this.observers.get(key) === observer) {
                this.observers.delete(key);
                if (this.observer === observer) this.observer = null;
                this.reportObservation();
            }
        });
    }

    onEvent(mapping, data, type, stream = this) {
        const r = this.runtime;
        const topic = this.topic(mapping);
        if (type === 'jev_session') {
            r.notifyGroupEvent?.({ ...data, session: this.presentJev(mapping, data.session),
                context: { ...data.context, groupId: topic.ownerId, topicId: topic.topicId } });
            return;
        }
        if (type === 'native_task' || type === 'flowlock_state' || type === 'persistence_error') { r.notifyExecutionStatus({ topic }); return; }
        if (type === 'change_seq') {
            if (data.topicRevision) r.onTopicRevision?.(data.topicRevision);
            if (data.topicRevision || data.seq !== stream.lastSeq)
                r.observeActivity?.();
            const local = mapping.local;
            if (data.seq !== stream.lastSeq) {
                stream.lastSeq = data.seq;
                if (stream === this.observer || stream === this) {
                    this.lastKey = mapping.sharedId;
                    this.lastSeq = data.seq;
                }
                r.notify({ ...topic, ...(local.itemType === 'group' ? { groupId: local.itemId } : { agentId: local.itemId }), revision: 'core:' + data.seq, source: 'native-sync' });
            }
            return;
        }
        if (!data.workId) return;
        const id = data.workId;
        const preview = this.previews.get(id) || { executionId: id, sharedId: mapping.sharedId, text: '',
            connection: 'online', native: { kind: 'shared_session', state: 'running' } };
        if (type === 'work_preview') {
            preview.text = data.text;
            if (data.speaker) {
                preview.speaker = data.speaker;
                preview.speakerName = data.speakerName;
                preview.step = data.step;
            }
        }
        if (type === 'delta') preview.text = (preview.text + data.text).slice(-256 * 1024);
        if (type === 'work_state') {
            preview.native.state = data.status;
            if (!active.has(data.status)) this.previews.delete(id);
            else this.previews.set(id, preview);
        } else {
            if (type === 'approval_requested' || type === 'approval_settled') {
                preview.activity = { type: 'approval', state: type === 'approval_requested' ? 'waiting_approval' : 'running' };
                r.notifyTrustedApproval?.(type, data);
            }
            if (type === 'tool') preview.activity = { type: 'tool', state: data.status === 'dispatched' ? 'started' : 'settled' };
            if (type === 'resident_presentation') { const { workId, ...presentation } = data; preview.presentation = presentation; }
            this.previews.set(id, preview);
        }
        if (type === 'work_state') r.notifyExecutionStatus({ topic });
        if (active.has(preview.native.state)) r.notifyExecutionStatus({ topic, serverSession: structuredClone(preview) });
    }

    async close() {
        const pending = [...this.observers.values()].map(stream => stream.task);
        for (const view of this.views.keys()) this.detach(view);
        await Promise.all(pending);
    }
}

module.exports = { CoreSingleClient };
