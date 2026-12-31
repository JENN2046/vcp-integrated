'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const express = require('express');
const { CoreStore, failure } = require('./store');
const { nativeGamePrompts } = require('../modules/nativeGamePrompts');
const { CoreJev, configuredJev } = require('./jev');
const { CoreCdsIndex } = require('./cdsIndex');
const { CoreRunner } = require('./runner');
const { describeRecovery, canDiscuss } = require('./workRecovery');
const { createGrantReader, desktopTargets, denied } = require('./nativeCapabilityGrants');
const native = require('../modules/requestExecutionContext');
const memoryQuery = require('./memoryQuery');
const { isCoreGroupMode } = require('./group');
const { DesktopContext } = require('./desktopContext');
const { CoreCompaction } = require('./compaction');
const { openTrajectory } = require('../modules/nativeModelTrajectory');
const { fieldsFrom } = require('../Plugin/NativeSync/sync/metadata');
const { filterChatModels } = require('../Plugin/NativeSync/sync/contracts.generated.cjs');
const { AttachmentStore, isPlaybackMedia } = require('../Plugin/NativeSync/mobile/attachments');
const { attachmentRoutes } = require('../Plugin/NativeSync/mobile/attachmentRoutes');
const { projectMessage, desktopStickerReferences, projectPreview, readSticker } = require('../modules/nativeStickers');
const { effectiveRequest } = require('../Plugin/NativeSync/mobile/effectiveContext');
const { sanitize, assertPortableContext } = require('../Plugin/NativeSync/mobile/groupRequest');
const { payloadHash, sessionMarker } = require('../Plugin/NativeSync/mobile/submissionRecovery');
const { nativePacket } = require('../Plugin/NativeSync/mobile/nativePacket');

const capability = 'core-single-v1';
const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);
const requireText = value => {
    if (typeof value !== 'string' || value.length > 12000) throw failure('INVALID_MESSAGE_TEXT', 400);
    return value;
};
const integer = (value, defaultValue, min, max) => {
    const result = value === undefined ? defaultValue : Number(value);
    if (!Number.isSafeInteger(result) || result < min || result > max) throw failure('INVALID_CORE_CURSOR', 400);
    return result;
};

function regenerationTarget(id, revision, body) {
    if (!Number.isSafeInteger(revision) || revision < 1) throw failure('MESSAGE_REVISION_CONFLICT', 400);
    const { expectedTail } = body;
    if (Object.keys(body).some(key => key !== 'requestId' && key !== 'expectedTail') ||
        (expectedTail !== undefined && (!Array.isArray(expectedTail) ||
            !expectedTail.length || expectedTail.some(row => typeof row?.id !== 'string' || !row.id ||
                !Number.isSafeInteger(row.revision) || row.revision < 1 ||
                Object.keys(row).some(key => key !== 'id' && key !== 'revision'))))) {
        throw failure('INVALID_CORE_SUBMISSION', 400);
    }
    return { id, revision, ...(expectedTail && { expectedTail }) };
}

class CoreService {
    constructor({ directory, workspace, chat, agentManager, remoteConfig, orderChat, studioCoordination, dwsEmployee, jsoDingTalk, modelCatalog, defaultAgentModel, nativeStickers, recoveryAdvice = false, continuity = false, delegateHighlights = false, cdsBinary = process.env.VCP_CORE_CDS_BINARY, jevService = configuredJev(), gameEnabled = process.env.VCP_CORE_ENABLE_GAME === '1' }) {
        if (!path.isAbsolute(directory) || directory === path.parse(directory).root) throw failure('CORE_DATA_DIRECTORY_REQUIRED');
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        directory = fs.realpathSync(directory);
        const filename = path.join(directory, 'core.sqlite');
        const existing = fs.lstatSync(filename, { throwIfNoEntry: false });
        if (existing && (!existing.isFile() || existing.nlink !== 1)) {
            throw failure('CORE_DATA_FILE_ALIAS');
        }
        this.workspace = workspace;
        this.gameEnabled = gameEnabled;
        this.modelCatalog = modelCatalog;
        this.nativeStickers = nativeStickers && { ...nativeStickers, publicOrigin: remoteConfig?.publicOrigin };
        this.defaultAgentModel = defaultAgentModel?.trim() || null;
        this.observers = new Set();
        this.store = new CoreStore(filename, workspace);
        this.store.captureToolBindings = (principal, agentId, frozen) => {
            const paired = remoteConfig && /^(desktop|mobile):/.test(principal);
            const devices = paired && agentId ? desktopTargets(this.readNativeGrants(workspace,agentId)) : undefined;
            // Capture the requirement from the very same read as the bindings.
            // Never persist the whole grant or let a retry refresh it.
            if (frozen && devices !== undefined) frozen.deviceScopeRequired = true;
            return chat?.config?.pluginManager?.captureToolBindings?.(paired ? {
                deviceId: principal.startsWith('desktop:') ? principal.slice(8) : null,
                workspace, storageId: this.store.storageId, devices
            } : undefined, agentId);
        };
        try {
            this.local = new (require('./localWorkspace').LocalWorkspace)(this.store, workspace, agentManager);
            if (remoteConfig) {
                const bound = this.store.db.prepare("SELECT value FROM core_metadata WHERE key='remote_origin'").get();
                if (bound && bound.value !== remoteConfig.origin) throw failure('CORE_REMOTE_ORIGIN_CHANGED');
                this.remote = new (require('./remoteAccess').RemoteAccess)(this, remoteConfig);
                this.local.remote = this.remote;
                if (!bound) this.store.db.prepare("INSERT OR IGNORE INTO core_metadata VALUES('remote_origin',?)").run(remoteConfig.origin);
            }
            this.jsoDingTalk = jsoDingTalk && new (require('./jsoDingTalk').JsoDingTalk)(this, jsoDingTalk);
        } catch (error) {
            this.store.db.close();
            throw error;
        }
        this.orderChat = orderChat ? new (require('./orderChat').OrderChat)(this, orderChat) : null;
        this.studioCoordination = studioCoordination ? new (require('./studioCoordination').StudioCoordination)(this, studioCoordination) : null;
        this.desktopContext = new DesktopContext(this.local, workspace, chat.config?.webSocketServer);
        this.cds = new CoreCdsIndex(directory, cdsBinary);
        const { db } = this.store;
        const attachmentsStore = {
            db,
            findMessage: db.prepare(`SELECT m.* FROM messages m JOIN conversations c ON c.id=m.conversation_id
                WHERE ? IN ('agent','group') AND c.owner_id=? AND c.id=? AND m.id=?`),
            readSnapshot: fn => fn(),
            readProjected: fn => fn(db).map(row => ({ row, message: this.store.message(row) })),
            projectMessage: row => this.store.message(row)
        };
        this.attachments = new AttachmentStore({ store: attachmentsStore, root: directory, topics: [] });
        this.readNativeGrants = createGrantReader(directory, id => {
            const owner = this.local.ownerRecord('agent', id);
            return Boolean(owner && !owner.deleted);
        });
        try { this.trajectory = openTrajectory(directory, this.store.storageId); }
        catch { console.warn('[Core] Native model trajectory storage unavailable'); }
        this.dws = null;
        if (dwsEmployee) {
            try { this.dws = new (require('./dwsEmployee').DwsEmployee)(this, dwsEmployee); }
            catch (error) { console.warn('[Core] DWS entry unavailable', error.code || error.name); }
        }
        this.runner = new CoreRunner({
            recoveryAdvice, continuity, delegateHighlights,
            recoverAuthority: work => this.recoverAuthority(work),
            isExternalWork: work => work.principal.startsWith('dws:') || work.principal.startsWith('r3:'),
            followup: () => this.commitments?.progress,
            grantsForTopic: topic => this.grantsForTopic(topic),
            trajectory: this.trajectory,
            store: this.store, chat, readNativeGrants: this.readNativeGrants, resolveAgentAlias: alias => this.local.configValidator.resolveAgentAlias(alias), memoryTool: (...args) => this.memoryTool(...args), attachments: this.attachments, desktopContext: this.desktopContext,
            resolveAcceptedTopic: (work, speaker) => this.resolveAcceptedTopic(work, speaker),
            buildPacket: (...args) => this.buildPacket(...args),
            sponsor: (...args) => this.deliverSponsoredMessage(...args),
            send: (...args) => this.send(...args),
            automaticCompaction: (...args) => this.compaction.automatic(...args),
            isCompacting: key => this.compaction.running.has(key),
            authorizeProvider: (topic, work, signal) => {
                if (topic.actor.kind === 'jsoDingTalk') return this.jsoDingTalk.authorize(topic.actor, work, signal);
                if (topic.actor.kind === 'studioCoordination') return this.studioCoordination.authorize(work.request_id, signal);
                return this.orderChat.authorize(topic.actor, work.request_id, signal);
            }
        });
        this.jev = jevService && new CoreJev(this, jevService, topic => this.configuration(topic));
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history_import_deletions'").get()) {
            this.historyDeleted = db.prepare(`SELECT 1 FROM history_import_deletions
                WHERE conversation_id=? AND kind IN ('owner','topic') LIMIT 1`);
        }
        this.compaction = new CoreCompaction({ store: this.store, chat, trajectory: this.trajectory,
            sourceHash: (...args) => this.compactionSource(...args),
            publish: (key, type, event) => this.runner.publish(key, type, event),
            onBusy: () => this.runner.flowlock.schedule() });
        if (this.runner.advice) {
            this.runner.advice.visibleTopic = work => {
                const topic = this.resolveAcceptedTopic(work);
                if (topic) this.topic(topic.actor, topic.workspace, topic.key, 'read');
                return topic;
            };
            this.store.reviewNotice = (id, version) => this.runner.advice?.notice(id, version);
        }
        this.runner.recover();
    }

    configuration(topic) {
        return this.local.configuration(topic);
    }

    async prepareAdmissionConfiguration(topic) {
        const coordination = topic.actor?.kind === 'studioCoordination';
        const current = () => {
            const value = this.configuration(topic);
            return value && coordination ? { ...value, tavernRules: [],
                executionPolicy: { enableVcpToolInjection: false, enableContextCompaction: false } } : value;
        };
        const source = current();
        if (!source) throw failure('CORE_CONFIG_PENDING', 503);
        const definition = JSON.stringify(source);
        const config = await this.local.configValidator.refreshNativePersonas(source);
        if (coordination && config.agentAlias !== 'Kaka') throw failure('STUDIO_COORDINATION_TOPIC_INVALID', 503);
        if (topic.originSource.startsWith('order:') && config.agentAlias !== 'JSOBoard') throw failure('ORDER_CHAT_NATIVE_OWNER_REQUIRED', 503);
        if (topic.originSource.startsWith('jso-dingtalk:') && config.agentAlias !== 'JSOBoard') throw failure('JSO_DINGTALK_NATIVE_OWNER_REQUIRED', 503);
        return { config, assertCurrent: () => {
            // Native reads yield. Recheck the effective owner/topic/member/rule inputs
            // inside the new-admission transaction, after its idempotency lookup.
            if (JSON.stringify(current()) !== definition) throw failure('CORE_DEFINITION_CHANGED');
        } };
    }

    groupMode(row) {
        return row.owner_type === 'group' ? this.local.groupMode(row) : undefined;
    }

    supportsGroup(config) {
        const mode = config?.mode;
        return isCoreGroupMode(mode) || mode === 'jev' && Boolean(this.jev) || this.gameEnabled && nativeGamePrompts().isSupportedGame(config);
    }

    topic(actor, workspace, key, permission) {
        if (workspace !== this.workspace) throw failure('CORE_WORKSPACE_NOT_ENABLED', 404);
        if (actor?.kind === 'dws') this.dws.assertActor(actor);
        const delegated=actor?.kind==='commitment';
        if(delegated && (permission!=='read' || this.liveActor(actor.principal,'read').ownerId!==actor.ownerId))throw denied();
        const row=delegated?this.local.row(workspace,key):this.local.topic(actor,workspace,key,permission);
        if(delegated && (row.owner_type!=='agent'||row.owner_id!==actor.ownerId||
            /^(?:dws|order|jso-dingtalk):/.test(row.origin_source)))throw denied();
        if (row.id !== key) throw failure('CORE_CONVERSATION_MOVED');
        const topicGame = this.groupMode(row) === 'game';
        if (topicGame && (actor.kind !== 'desktop' || actor.sourceId !== row.origin_source)) {
            throw failure('CORE_GAME_ORIGIN_REQUIRED', 403);
        }
        if (this.historyDeleted?.get(key)) throw failure('CORE_CONVERSATION_DELETED', 404);
        const topic = { key, workspace, sharedSpaceId: workspace, ownerType: row.owner_type, ownerId: row.owner_id, topicId: row.topic_id, originSource: row.origin_source, ...(topicGame && { game: true }) };
        this.attachments.topics.set(key, topic);
        return topic;
    }

    recoverAuthority(work) {
        if (work.principal.startsWith('r3:')) return this.commitments?.progress?.authority(work);
        if (!work.principal.startsWith('dws:')) return Boolean(this.resolveAcceptedTopic(work));
        if (!this.dws) return undefined;
        const state = this.dws.authority(work);
        return state === true ? Boolean(this.resolveAcceptedTopic(work)) : state;
    }

    grantsForTopic(topic) {
        return topic.actor?.kind === 'dws'
            ? require('./nativeCapabilityGrants').restrictGrantReader(this.readNativeGrants, () => this.dws.resources(topic.actor))
            : this.readNativeGrants;
    }

    liveActor(principal, permission = 'execute') {
        if(principal.startsWith('r3:')){
            const w=this.store.work(native.currentWork());
            if(principal.startsWith('r3:activity:') && permission==='read' && w?.principal===principal &&
                native.currentResearch()?.ownerAuthority && native.currentResearch().ownerAuthority===native.currentCoreNativeAuthority()){
                native.assertWorkCurrent();
                const {item}=this.commitments.progress.activity.load(w);
                if(!item.policy.nativeOwner || item.owner!==native.currentCoreNativeAuthority().agentId)throw denied();
                return {kind:'commitment',principal,ownerId:item.owner};
            }
            if(!w || w.principal!==principal || !native.currentDelegation())throw denied();
            native.assertWorkCurrent();
            return this.commitments.progress.load(w).topic.actor;
        }
        if (principal === this.local.actor.principal) return this.local.actor;
        if (principal.startsWith('jso-dingtalk:')) {
            const actor = this.jsoDingTalk?.actor(principal);
            if (!actor) throw failure('WORK_AUTHORITY_REVOKED', 403);
            return actor;
        }
        if (this.studioCoordination?.actor.principal === principal) return this.studioCoordination.actor;
        if (this.orderChat && principal.startsWith('order:')) return this.orderChat.actor(principal.slice(6));
        if (principal.startsWith('dws:') && this.dws) return this.dws.liveActor(principal);
        if (this.remote) return this.remote.live(principal, permission);
        throw failure('WORK_AUTHORITY_REVOKED', 403);
    }

    resolveAcceptedTopic(work, speaker) {
        if (work.principal.startsWith('r3:')) return this.commitments?.progress?.topic(work) ?? null;
        try {
            if (speaker && this.local.ownerRecord('agent', speaker)?.deleted) return null;
            const actor = work.principal.startsWith('dws:') ? this.dws?.acceptedActor(work) : this.liveActor(work.principal);
            if (!actor) return null;
            if (work.conversation_id.startsWith('side_')) return null; // Legacy connection-bound Work cannot resume.
            if (actor.kind === 'studioCoordination') {
                const target = this.studioCoordination.topic();
                return target.key === work.conversation_id ? target : null;
            }
            if (actor.kind === 'jsoDingTalk') {
                return { ...this.jsoDingTalk.topic(actor, work.conversation_id, 'execute'), actor };
            }
            const topic = actor.kind === 'order' ? this.orderChat.topic(actor, work.conversation_id, 'execute')
                : this.topic(actor, this.workspace, work.conversation_id, 'execute');
            return { ...topic, actor };
        } catch (error) {
            if (error.status >= 400 && error.status < 500) return null;
            throw error;
        }
    }

    async buildPacket(topic, work, config, previousTurn) {
        if (topic.actor.kind === 'studioCoordination') return this.studioCoordination.packet(work, config);
        const delegated=topic.actor.kind==='commitment' && config.nativeWorkspace===true;
        const duty=delegated && this.commitments.progress.load(work);
        const rows = delegated ? [{id:work.user_message_id,role:'user',content:
            require('../modules/commitments/nativeWork').context(this.commitments.progress,work,duty)}] : this.store.modelHistory(work.conversation_id, work, {
                resumeResults: !config.regenerateReply && !config.game && !config.sponsoredByWorkId
            });
        if (['order', 'jsoDingTalk'].includes(topic.actor.kind)) {
            return {
                requestId: work.id, model: config.model, stream: false,
                max_tokens: Math.min(config.maxOutputTokens ?? 500, 1000),
                messages: [{ role: 'system', content: config.systemPrompt },
                    ...rows.filter(m => ['user','assistant'].includes(m.role) && typeof m.content === 'string')
                        .slice(-16).map(m => ({ role: m.role, content: m.content }))]
            };
        }
        const regeneration = config.regenerateReply;
        let history = rows;
        if (regeneration?.expectedTail) {
            const targetIndex = rows.findIndex(message => message.id === regeneration.id);
            if (targetIndex < 0 || this.store.head(work.conversation_id) !== work.admitted_seq) {
                throw failure('CORE_REGENERATION_HISTORY_CHANGED');
            }
            history = rows.slice(0, targetIndex + (config.answerOriginal ? 1 : 0));
        } else if (regeneration) {
            history = rows.filter(message => message.id !== regeneration.id);
        }
        if (previousTurn) {
            const indices = history.flatMap((message, index) => message.sourceWorkId === work.id ? [index] : []);
            const insertAt = indices[previousTurn.includedCount];
            if (insertAt !== undefined) {
                history.splice(insertAt, 0, { id: 'draft_' + work.id, role: 'assistant',
                    content: previousTurn.content, timestamp: Date.now() });
            }
        }
        const latest = history.filter(message => message.sourceWorkId === work.id && !message.contextCompaction).at(-1)?.id || work.user_message_id;
        const input = history.find(m => m.id === latest && m.role === 'user' && !m.contextCompaction);
        const ownerChat = !config.sponsoredByWorkId && !config.game && /^(desktop|mobile):/.test(work.principal);
        const origin = ownerChat && !delegated && native.isPrivateOwnerTurn()
            ? { topic: work.conversation_id, user: input?.id, assistant: work.id,
                inherited: history.some(m => m.inheritedFrom) } : null;
        // Bind identity before any guide can cache this turn's resource view.
        // The checkpoint callback below fills the same admitted origin object.
        native.bindCurrentOwnerInput(work.id, ownerChat && !regeneration ? input?.content : null, origin);
        const budget = { bytes: 0 };
        const view = require('../modules/nodeToolScope').withToolGuides(config, this.runner.chat.config?.pluginManager);
        const messages = await effectiveRequest(history, view, latest, async message => {
            // A previous self-post is already in History. Do not repeatedly
            // send the asset or its source to the model on every chat turn.
            const posted=message.role==='assistant' && message.id?.startsWith('note_');
            const parts = !posted && message.attachments?.length
                ? await this.attachments.content(topic.key, message, budget)
                : [{ type: 'text', text: message.content }];
            if (message.role === 'user' && message.externalSpeaker) {
                const { id, name } = message.externalSpeaker;
                // Display names are user-controlled data. Keep attribution
                // inside the user message for Providers that discard name.
                const attribution = '[钉钉群发言者] ' + JSON.stringify({ id, name }) + '\n';
                if (parts[0]?.type === 'text') parts[0] = { ...parts[0], text: attribution + parts[0].text };
                else parts.unshift({ type: 'text', text: attribution });
            }
            return this.desktopContext.appendReferences(message, parts);
        }, undefined, checkpoint => {
            // Reuse the exact admission snapshot and boundary chosen for this packet.
            if (!origin) return;
            const prefix = history.slice(0, history.indexOf(checkpoint) + 1);
            origin.inheritedCoverage = new Set(prefix.flatMap(m => m.inheritedOrigins || []));
            origin.covered = prefix.filter(m => !m.contextCompaction && !m.isThinking)
                .map(({ role, id, sourceWorkId, timestamp, content }) =>
                    ({ role, id, sourceWorkId, timestamp, sameText: text => text === content }));
        });
        if (this.clientEnvironment && topic.actor.kind==='desktop' && topic.ownerType==='agent' &&
            !config.proposalOnly && !config.sponsoredByWorkId && !config.game) {
            const data=this.clientEnvironment({agentId:topic.ownerId,deviceId:topic.actor.deviceId,history,work,config});
            require('./clientEnvironment').addToChat(messages,data,topic.ownerId);
        }
        if (config.sponsoredByWorkId) messages.push({ role: 'user', content: '[系统提示:] 本话题收到伙伴留言。请结合上下文回应。' });
        if(!delegated){
            await this.desktopContext.prompt(topic, messages);
            this.runner.agentAssistant.expandResults(topic.key, messages);
        }
        if (!delegated && this.commitments && !config.sponsoredByWorkId && !config.game && !config.regenerateReply) {
            try {
                const note=this.commitments.context(topic,work);
                const current=messages.at(-1);
                if (note && current?.role==='user' && Array.isArray(current.content)) {
                    messages.unshift({role:'system',content:note.instruction});
                    if (note.excerpt) current.content.push({type:'text',text:note.excerpt});
                }
            } catch { /* A domain outage must not prevent normal conversation. */ }
        }
        if(delegated){
            const phase=require('../modules/commitments/nativeWork').phase(this.commitments.progress,work);
            if(phase)messages.splice(Math.max(0,messages.length-1),0,{role:'system',content:phase});
        }
        if(config.proposalOnly && !this.commitments)messages.unshift({role:'system',
            content:'[[VCPToolUse=Forbidden]] 本轮仅确认意图。请用户在长期责任区核对签署身份，不访问文件，不执行工作，不声称已接纳。'});
        const prepared = sanitize(messages, config.executionPolicy, true);
        assertPortableContext(prepared);
        // A queued turn keeps its real model even if the preset is disabled or edited.
        const usePreset = config.effortPreset && config.effortPreset ===
            this.runner.chat?.config?.semanticModelRouter?.effortPresetForAgent?.(topic.ownerId, config.model);
        const effort=config.reasoningEffort || (duty && !duty.p.policy.providerChain &&
            await require('../modules/chatReasoningEffort').ownerEffort(this.runner.chat.config,topic.ownerId,config.model,duty.goal));
        return nativePacket(prepared, { agentId: topic.ownerId, agentName: config.name, topicId: topic.key }, work.id, {
            model: usePreset ? config.effortPreset : config.model, stream: config.streamOutput,
            ...(effort && {reasoning_effort: effort}),
            ...require('./executionConfiguration').tokenLimits(config),
            ...(config.temperature !== undefined && { temperature: config.temperature })
        });
    }

    async send(topic, principal, body, reauthorize, actor, options = {}) {
        if (this.runner.draining) throw failure('HOST_DRAINING', 503);
        const { requestId, attachments = [], desktopReferences = [], model } = body;
        const hasModel = Object.hasOwn(body, 'model');
        const text = requireText(body.text);
        if (!Array.isArray(attachments) ||
            (!text.trim() && !attachments.length && !desktopReferences?.length) || Object.keys(body).some(k => !['requestId','text','attachments','desktopReferences','model'].includes(k))) {
            throw failure('INVALID_CORE_SUBMISSION', 400);
        }
        if (!Array.isArray(desktopReferences) || desktopReferences.length > 8 ||
            desktopReferences.some(ref => ref?.kind !== 'workspace') || desktopReferences.length && actor?.kind !== 'desktop') {
            throw failure('INVALID_DESKTOP_REFERENCE', 400);
        }
        if (hasModel && (topic.ownerType !== 'agent' ||
            typeof model !== 'string' || !model || model.length > 256 || model.trim() !== model)) {
            throw failure('INVALID_CORE_MODEL_OVERRIDE', 400);
        }
        const override = hasModel ? { model } : {};
        const refs = desktopReferences.length ? fieldsFrom({ desktopReferences }).desktopReferences : [];
        const input = { text, attachments, ...override, ...(options.flowlock && { flowlock: true }), ...(refs.length && { desktopReferences: refs }) };
        const prior = this.store.replay(principal, requestId, { key: topic.key, op: 'send', input });
        if (prior) return prior;
        if (hasModel) {
            if (this.store.db.prepare("SELECT 1 FROM works WHERE conversation_id=? AND status='review_required'").get(topic.key))
                throw failure('WORK_REVIEW_REQUIRED');
            const ids = await this.availableChatModelIds();
            reauthorize();
            if (!ids.includes(model)) throw failure('CORE_MODEL_NOT_ALLOWED', 409);
        }
        const prepared = await this.prepareAdmissionConfiguration(topic);
        const config = hasModel ? { ...prepared.config, model } : prepared.config;
        Object.assign(config, require('../modules/chatReasoningEffort').chatReasoningEffort({
            topic, actor, config, options, text
        }, this.runner.chat?.config));
        if (topic.ownerType === 'group') {
            if (!this.supportsGroup(config.group) || topic.game) throw failure('CORE_GROUP_MODE_NOT_MIGRATED');
            Object.assign(config, { groupId: topic.ownerId, topicId: topic.topicId });
        }
        reauthorize();
        if (this.store.pendingRecovery.size && ['desktop','mobile'].includes(actor.kind))
            this.runner.recheckPersistence(topic.key);
        let admitted = false;
        const result = this.store.admit(topic, principal, requestId, input, () => {
            prepared.assertCurrent();
            admitted = true;
            const admittedAt = actor.kind === 'mobile' && attachments.length ? Date.now() : undefined;
            const files = this.attachments.claim(principal, topic.key, attachments, admittedAt);
            const imageSend = admittedAt !== undefined && files.some(file => file.type.startsWith('image/'));
            for (const file of files) {
                if (!file.type.startsWith('image/') && !isPlaybackMedia(file.type) && !file.extractedText?.trim()) {
                    throw failure('ATTACHMENT_TEXT_UNAVAILABLE', 422);
                }
            }
            let frozen = config;
            if (actor.kind === 'dws') frozen = { ...config, externalActor: actor.identity };
            else if (topic.ownerType === 'agent' && ['desktop', 'mobile'].includes(actor.kind) &&
                !options.externalSource && !options.flowlock && !config.game && !config.sponsoredByWorkId) {
                frozen = { ...config };
                // An interrupted ordinary stream keeps its unverified preview out of the reply slot.
                const applies=!this.dailyResponsibilityOwner || topic.ownerId===this.dailyResponsibilityOwner;
                if (this.commitments && applies) frozen.replyRecovery = 'receipt-notice-v1';
                else if (!config.streamOutput) frozen.replyRecovery = 'daily-receipt-notice-v1';
                if (applies && (this.commitments || this.remote?.isolatedEnrollment || this.commitmentUnavailable)) {
                    const { isProposal, readOnlyNow } = require('../modules/commitments');
                    if (isProposal(text)) frozen.proposalOnly = true;
                    if (readOnlyNow(text)) frozen.readOnlyNow = true;
                }
            }
            return {
                config: frozen,
                ...(options.externalSource && { externalSource: options.externalSource }),
                ...(actor.kind === 'dws' && options.externalSpeaker && {
                    senderName: options.externalSpeaker.name, historyMetadata: { externalSpeaker: options.externalSpeaker }
                }),
                attachments: files, ...(config.group && { senderName: config.executionPolicy?.userName || '用户' }), ...(options.flowlock && { senderName: 'Flowlock' }), desktopReferences: refs.map(ref => ({ ...ref, sourceId: actor.sourceId })),
                ...(principal.startsWith('mobile:') && { recovery: {
                    version: 1, kind: 'message', sessionMarker: sessionMarker(principal.slice(7)),
                    payloadHash: payloadHash({ topicKey: topic.key, kind: 'message', payload: { requestId, text, attachments, ...override } })
                } }),
                link: id => {
                    if (imageSend) {
                        files.forEach((file, index) => this.attachments.linkClaimedUpload(
                            principal, topic.key, attachments[index], id, file, admittedAt));
                    } else {
                        this.attachments.associate({ ...topic, msgId: id }, { attachments: files }, principal);
                    }
                }
            };
        }, canDiscuss(topic, actor) && !hasModel && !attachments.length && !refs.length && !Object.keys(options).length);
        this.runner.publish(topic.key, 'change_seq', { seq: result.seq });
        if (admitted && config.group?.mode === 'jev') this.jev.input(topic, actor, config, { id: result.messageId, content: text });
        this.runner.wake();
        return result;
    }

    async regenerate(topic, actor, requestId, target, reauthorize) {
        if (this.runner.draining) throw failure('HOST_DRAINING', 503);
        const input = { regenerateReply: target };
        const prior = this.store.replay(actor.principal, requestId, { key: topic.key, op: 'send', input });
        if (prior?.redoSettled) throw failure('CORE_REGENERATION_REQUEST_SETTLED');
        if (prior) return prior;
        const prepared = await this.prepareAdmissionConfiguration(topic);
        const config = prepared.config;
        reauthorize();
        const receipt = this.store.admit(topic, actor.principal, requestId, input, () => {
            prepared.assertCurrent();
            return { config: { ...config, regenerateReply: target } };
        });
        // Admission and settlement share one serialized receipt reservation.
        if (receipt.redoSettled) throw failure('CORE_REGENERATION_REQUEST_SETTLED');
        this.runner.wake();
        return receipt;
    }

    settleRegeneration(topic, actor, requestId, target) {
        const result = this.store.settleRegeneration(topic, actor.principal, requestId, target);
        if (result.redoSettled) return { state: 'settled', requestId };
        const receipt = this.receipt(topic, actor.principal, requestId);
        if (!receipt?.id || receipt.id !== result.workId) throw failure('CORE_REGENERATION_RECEIPT_UNAVAILABLE', 503);
        return { state: 'accepted', requestId, receipt };
    }

    async invite(topic, actor, body, reauthorize, redo, { internal = false, game } = {}) {
        if (this.runner.draining) throw failure('HOST_DRAINING', 503);
        if (topic.ownerType !== 'group' || typeof body.agentId !== 'string' ||
            Object.keys(body).some(key => !['requestId', 'agentId'].includes(key))) throw failure('INVALID_GROUP_INVITATION', 400);
        const input = { inviteAgentId: body.agentId, ...(redo && { redo }), ...(game && { game }) };
        const prior = this.store.replay(actor.principal, body.requestId, { key: topic.key, op: 'send', input });
        if (prior) return prior;
        const prepared = await this.prepareAdmissionConfiguration(topic);
        const config = prepared.config;
        if (!this.supportsGroup(config.group) || topic.game && !game) throw failure('CORE_GROUP_MODE_NOT_MIGRATED');
        if (config.group.mode === 'jev' && !internal) throw failure('CORE_JEV_USE_SESSION_COMMAND');
        if (!config.group.members.includes(body.agentId) || !config.agents.some(agent => agent.id === body.agentId && !agent.unavailable)) {
            throw failure('GROUP_MEMBER_UNAVAILABLE', 403);
        }
        reauthorize();
        const result = this.store.admit(topic, actor.principal, body.requestId, input, () => {
            prepared.assertCurrent();
            return {
                config: { ...config, inviteAgentId: body.agentId, groupId: topic.ownerId, topicId: topic.topicId,
                    ...(redo?.deferred && { regenerateReply: { id: redo.id, revision: redo.revision, speaker: body.agentId, expectedTail: redo.expectedTail } }),
                    ...(game && { game }) },
                ...(actor.kind === 'mobile' && !internal && { recovery: {
                    version: 1, kind: 'invitation', sessionMarker: sessionMarker(actor.principal.slice(7)),
                    payloadHash: payloadHash({ topicKey: topic.key, kind: 'invitation', payload: body })
                } })
            };
        });
        if (redo && !redo.deferred) this.runner.publish(topic.key, 'change_seq', { seq: result.seq });
        this.runner.wake();
        return result;
    }

    gameEvent(topic, actor, body) {
        if (!this.gameEnabled || !topic.game) throw failure('CORE_GAME_TOPIC_REQUIRED');
        if (this.runner.draining) throw failure('HOST_DRAINING', 503);
        const { id, event, seats } = body;
        if (typeof id !== 'string' || !id || id.length > 240 || !event || !Array.isArray(seats) || seats.length !== 3 ||
            typeof event.id !== 'string' && !Number.isSafeInteger(event.id) || Buffer.byteLength(JSON.stringify(body)) > 24 * 1024) {
            throw failure('INVALID_CORE_GAME_EVENT', 400);
        }
        const digest = createHash('sha256').update(id).digest('hex');
        const msgId = 'game_' + digest;
        const result = this.store.command(actor.principal, msgId, { key: topic.key, op: 'gameEvent', id, event, seats }, () => {
            this.store.ensureConversation(topic);
            const seq = this.store.insertMessage({ id: msgId, key: topic.key, role: 'user',
                content: nativeGamePrompts().formatPublicEvent({ event, seats }), senderName: '游戏事件', after: this.store.nextGroupOrdinal(topic.key),
                historyMetadata: { gameEvent: event, gameEventId: id, groupId: topic.ownerId, topicId: topic.key, isGroupMessage: true } });
            return { messageId: msgId, seq };
        });
        this.runner.publish(topic.key, 'change_seq', { seq: result.seq });
        return result;
    }

    async gameTurn(topic, actor, body, authorize) {
        if (!this.gameEnabled || !topic.game) throw failure('CORE_GAME_TOPIC_REQUIRED');
        const { requestId, agentId, observation, reminder = false, model } = body;
        if (typeof reminder !== 'boolean' || model !== undefined && (typeof model !== 'string' || !model.trim() || model.length > 200) ||
            Buffer.byteLength(JSON.stringify(body)) > 64 * 1024) throw failure('INVALID_CORE_GAME_DECISION', 400);
        const { gameDecision, formatInvite } = nativeGamePrompts();
        const game = { ...gameDecision(observation), reminder, ...(model && { model }),
            invitePrompt: formatInvite({ observation, reminder }) };
        return this.invite(topic, actor, { requestId, agentId }, authorize, null, { internal: true, game });
    }

    async deliverSponsoredMessage(work, invocation, args, agent, timedFence) {
        const { formatTopicRiverQuote } = require('../Plugin/NativeSync/sync/topicRiverQuote');
        const liveSource = () => {
            timedFence?.();
            const topic = this.resolveAcceptedTopic(work, agent?.id);
            const invocationRow = this.store.db.prepare("SELECT 1 FROM work_invocations WHERE id=? AND work_id=? AND plugin_name='TopicSponsor' AND status='dispatched'")
                .get(invocation?.invocationId, work.id);
            const status = this.store.work(work.id)?.status;
            if (!topic || !invocationRow || status !== 'running' && !(timedFence && status === 'completed') || this.runner.draining) {
                throw failure('TOPIC_SPONSOR_SOURCE_REQUIRED', 403);
            }
            return topic;
        };
        const source = liveSource(), senderName = agent?.name || JSON.parse(work.frozen_config_json).name;
        const senderId = agent?.id || source.ownerId;
        const command = args.command || args.tool_name;
        // A self-post is a final attachment, never a new sponsored user turn.
        if (args.project_file!==undefined) {
            return require('../modules/projectArtwork').post(this,work,invocation,args,source,liveSource);
        }
        if (command === 'ListAgents' || command === 'ListGroups') {
            const kind = command === 'ListAgents' ? 'agent' : 'group';
            const found = this.local.allTopicRows().filter(row => row.owner_type === kind && !this.historyDeleted?.get(row.id));
            const owners = new Map();
            for (const row of found) {
                try { this.topic(source.actor, source.workspace, row.id, 'read'); }
                catch (error) { if ([403, 404].includes(error.status)) continue; throw error; }
                owners.set(row.owner_id, { id: row.owner_id, name: this.local.definition(row).config.name, type: kind });
            }
            return { status: 'success', result: [...owners.values()] };
        }
        if (command === 'ListRecentTopics' || command === 'CheckNewTopics' || command === 'CheckUnreadMessages') {
            const query = args.query || args.maid;
            if (typeof query !== 'string' || !query.trim() || query.length > 200 ||
                ![undefined,'agent','group'].includes(args.target_type)) throw failure('INVALID_TOPIC_SPONSOR_TARGET', 400);
            // An exact ID is never a name search, even when its only match
            // is hidden, retired or of a different type. Empty results stay opaque.
            const byId = this.local.hasOwnerId(query);
            const owners = new Map();
            for (const row of this.local.allTopicRows()) {
                if (byId && row.owner_id !== query) continue;
                if (args.target_type && row.owner_type !== args.target_type) continue;
                try { this.topic(source.actor, source.workspace, row.id, 'read'); }
                catch (error) { if ([403, 404].includes(error.status)) continue; throw error; }
                const key = JSON.stringify([row.owner_type, row.owner_id]);
                const def = this.local.definition(row);
                const owner = owners.get(key) || { name: def.config.name, id: row.owner_id, type: row.owner_type, topics: [] };
                owner.topics.push({ topic_id: row.id, title: def.name, created_at: row.created_at,
                    ...(command === 'CheckUnreadMessages' && { unread: Boolean(this.store.db.prepare(
                        `SELECT 1 FROM works w JOIN messages m ON m.id=w.user_message_id
                        WHERE w.conversation_id=? AND m.deleted=0 AND
                        json_extract(w.frozen_config_json, '$.sponsoredByWorkId') IS NOT NULL
                        AND m.created_seq > coalesce((SELECT read_seq FROM core_topic_reads WHERE topic_id=? AND principal=?), 0)`
                    ).get(row.id, row.id, work.principal)) }) });
                owners.set(key, owner);
            }
            const found = [...owners.values()];
            const name = found.filter(owner => owner.name === query);
            const matches = byId ? found : name.length ? name :
                found.filter(owner => owner.name.toLowerCase().includes(query.toLowerCase()));
            if (matches.length !== 1) return { status: 'success', result: {
                candidates: matches.map(({ id, name, type }) => ({ id, name, type })), total: matches.length
            } };
            const { topics, ...owner } = matches[0];
            if (command === 'CheckUnreadMessages') {
                const unread = topics.filter(topic => topic.unread);
                return { status: 'success', result: { agent_name: owner.name, has_unread: unread.length > 0, unread_topics: unread } };
            }
            const visible = command === 'CheckNewTopics'
                ? topics.filter(item => item.created_at >= Date.now() - integer(args.days, 3, 1, 30) * 86400000)
                : topics;
            visible.sort((left, right) => (right.created_at || 0) - (left.created_at || 0));
            return { status: 'success', result: { owner, topics: visible.slice(0, 5), total: visible.length } };
        }
        if (command === 'CheckTopicOwnership') {
            if (typeof args.topic_id !== 'string' || !args.topic_id) throw failure('INVALID_TOPIC_SPONSOR_TARGET', 400);
            const [target] = this.local.publicTopicMatches(args.topic_id, args);
            if (!target) throw failure('TOPIC_SPONSOR_TARGET_NOT_BOUND', 404);
            const row = this.topic(source.actor, source.workspace, target.id, 'read');
            const creator = this.store.db.prepare(`SELECT sender_name, history_metadata_json FROM messages
                WHERE conversation_id=? AND deleted=0 AND role='assistant' ORDER BY ordinal LIMIT 1`).get(row.key);
            const sponsorId = creator?.history_metadata_json && JSON.parse(creator.history_metadata_json).sponsorId;
            return { status: 'success', result: { is_owner: sponsorId === senderId,
                creator_name: sponsorId ? creator.sender_name : 'unknown',
                topic_name: this.local.definition(this.local.row(source.workspace, row.key)).name } };
        }
        if (command === 'CreateTopic' || command === 'CreateFlowlockTopic' || command === 'ReplyToTopic' && args.mode === 'new_topic') {
            const dispatch = command === 'ReplyToTopic';
            // For new_topic, maid/valet are trace signatures, never recipients.
            // For CreateTopic (including Flowlock), maid names the destination.
            const recipients = [args.target_agent, args.target_maid];
            if (!dispatch) recipients.push(args.maid);
            const title = args.topic_name ?? (dispatch ? senderName + '的留言' : undefined);
            const body = args.initial_message || args.message;
            if (args.target_agent === undefined && (dispatch || args.maid === undefined) ||
                recipients.some(id => id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 200)) ||
                args.group !== undefined || args.target_group !== undefined || args.topic_id !== undefined ||
                ![undefined,'agent'].includes(args.target_type) ||
                args.source_topic_id !== undefined && ![source.key, this.local.row(source.workspace, source.key).native_topic].includes(args.source_topic_id) ||
                typeof title !== 'string' || !title.trim() || title.length > 100 ||
                typeof body !== 'string' || !body.trim() || body.length > 12000 ||
                args.sender_id !== undefined && args.sender_id !== senderId ||
                args.sender_name !== undefined && args.sender_name !== senderName ||
                args.flowlock !== undefined && ![false, 'false', ...(dispatch ? [true, 'true'] : [])].includes(args.flowlock)) {
                throw failure('INVALID_TOPIC_SPONSOR_OPERATION', 400);
            }
            const requestFlowlock = command === 'CreateFlowlockTopic' || dispatch && [true, 'true'].includes(args.flowlock);
            const sponsoredFlowlock = requestFlowlock ? {
                delaySeconds: integer(args.flowlock_heartbeat === undefined ? undefined : Number(args.flowlock_heartbeat), 5, 1, 86400),
                ...(typeof args.flowlock_prompt === 'string' && { prompt: args.flowlock_prompt.slice(0, 12000) })
            } : undefined;
            const requestId = 'sponsor_' + invocation.invocationId.replaceAll('-', '');
            const select = actor => {
                const [match, ...others] = recipients.filter(id => id !== undefined).map(id => {
                    const owner = this.local.findAgent(id, this.historyDeleted);
                    if (owner && owner.uuid !== id && this.local.hasOwnerId(id, 'group')) return null;
                    return owner;
                });
                if (!match?.topics.length || others.some(other => other?.uuid !== match.uuid) ||
                    args.target_id !== undefined && args.target_id !== match.uuid)
                    throw failure('TOPIC_SPONSOR_TARGET_NOT_BOUND', 404);
                const prior = this.store.commandReceipt(work.principal, requestId + '_topic');
                const createdKey = prior && JSON.parse(prior.result_json).key;
                const baseTopic = match.topics.find(item => item.id !== createdKey);
                if (!baseTopic) throw failure('TOPIC_SPONSOR_TARGET_NOT_BOUND', 404);
                return this.topic(actor, this.workspace, baseTopic.id, 'execute');
            };
            const base = select(source.actor);
            const prepared = await this.prepareAdmissionConfiguration(base);
            const current = liveSource();
            if (select(current.actor).key !== base.key) throw failure('TOPIC_SPONSOR_TARGET_CHANGED');
            const result = this.store.batch(() => {
                const created = this.local.createMobileTopic(current.actor, requestId + '_topic',
                    { name: title.trim(), sourceKey: base.key, sponsoredFlowlock },
                    () => this.local.row(this.workspace, base.key));
                const target = this.topic(current.actor, this.workspace, created.key, 'execute');
                const text = '[' + senderName + '的发言]:\n' + body;
                const receipt = this.store.admit(target, work.principal, requestId, { text, source: work.id }, () => {
                    prepared.assertCurrent();
                    return { config: { ...prepared.config, sponsoredByWorkId: work.id, sponsoredFlowlock }, attachments: [],
                        senderName, senderRole: 'assistant', historyMetadata: { sponsorId: senderId } };
                });
                return { ...receipt, ...created };
            });
            if (sponsoredFlowlock && this.store.work(work.id)?.status === 'completed') this.runner.activateSponsored(work);
            this.runner.publish(result.key, 'change_seq', { seq: result.seq });
            this.runner.wake();
            return { status: 'success', result: { ...result, topic_id: result.key } };
        }
        const resolve = topic => this.local.resolveSponsor(topic, senderName, args, senderId);
        const initial = resolve(source);
        const target = this.topic(source.actor, this.workspace, initial.target.id, 'execute');
        const quote = formatTopicRiverQuote(args.river_context);
        const prefix = '[' + senderName + '的发言]';
        const message = quote ? args.message.trimEnd() : args.message;
        const text = [message.startsWith(prefix) ? message : prefix + ':\n' + message, quote,
            args.source_topic_id && '[该发言发送自' + source.key + '话题]'].filter(Boolean).join('\n\n');
        const operationId = 'sponsor_' + invocation.invocationId.replaceAll('-', '');
        const input = { text, source: work.id };
        let result = this.store.replay(work.principal, operationId, { key: target.key, op: 'send', input });
        if (!result) {
            const prepared = await this.prepareAdmissionConfiguration(target);
            const current = liveSource();
            const verified = resolve(current);
            if (target.key !== verified.target.id) throw failure('TOPIC_SPONSOR_TARGET_CHANGED');
            this.topic(current.actor, current.workspace, target.key, 'execute');
            result = this.store.admit(target, work.principal, operationId, input, () => {
                prepared.assertCurrent();
                return { config: { ...prepared.config, sponsoredByWorkId: work.id }, attachments: [], senderName, senderRole: 'assistant' };
            });
        }
        this.runner.publish(target.key, 'change_seq', { seq: result.seq });
        this.runner.wake();
        return { status: 'success', result: { ...result, operationId, topic_id: target.key, targetSharedId: target.key, sourceSharedId: source.key } };
    }

    receipt(topic, principal, requestId) {
        const work = this.store.db.prepare('SELECT * FROM works WHERE conversation_id=? AND principal=? AND request_id=?')
            .get(topic.key, principal, requestId);
        if (!work) return null;
        const { result_json } = this.store.db.prepare('SELECT result_json FROM idempotency_receipts WHERE principal=? AND op_id=?')
            .get(principal, requestId);
        const { recovery, ...result } = JSON.parse(result_json);
        const message = JSON.parse(work.frozen_config_json).inviteAgentId ? undefined : this.store.message(this.store.db.prepare('SELECT * FROM messages WHERE id=?').get(work.user_message_id));
        return { ...result, id: work.id, topicKey: topic.key, requestId, state: work.status, ...(message && { message }), ...(recovery && { recovery }) };
    }

    compactionSource(topic, principal, id, head = this.store.head(topic.key)) {
        const { hash } = this.local.freeze(this.local.row(topic.workspace, topic.key));
        return createHash('sha256').update(JSON.stringify([principal, topic.workspace, topic.key, id, head, hash])).digest('hex');
    }

    memoryAgent(query, authority, capability, actor) {
        memoryQuery.selector(query, capability);
        if (actor.kind === 'dws') {
            const topic = this.topic(actor, authority.workspace, actor.topicKey, 'read');
            const name = this.configuration(topic).name;
            if (query !== topic.ownerId && !name.includes(query)) throw denied();
            authority.assert(capability, topic.ownerId);
            return { uuid: topic.ownerId, name, topics: [{ id: topic.key, name: this.local.definition(this.local.row(topic.workspace, topic.key)).name }] };
        }
        const agents = this.local.findAgents(query, this.historyDeleted);
        if (agents.length > 1 && !agents.some(agent => authority.allows(capability, agent.uuid, {track:false}))) throw denied();
        if (agents.length > 1) memoryQuery.reject(capability,'名称对应多个主体，请使用准确 ID。','CORE_MEMORY_TARGET_AMBIGUOUS');
        const [agent] = agents;
        if (!agent) throw denied();
        authority.assert(capability, agent.uuid);
        return { ...agent, topics: agent.topics.filter(({ id }) => {
            try { this.topic(actor, authority.workspace, id, 'read'); return true; }
            catch (error) { if (error.status === 403 || error.status === 404) return false; throw error; }
        }) };
    }

    async memoryTool(topic, name, args, config) {
        const authority = native.currentCoreNativeAuthority();
        if (!authority) throw denied();
        authority.beginResourceRead();
        const caller = () => this.liveActor(topic.actor.principal, 'read');
        const actor = caller();
        const authorized = this.topic(actor, topic.workspace, topic.key, 'read');
        const desktop = path.resolve(path.dirname(require.resolve('@vcp/native-history-window')), '../../..');
        const plugins = path.join(desktop, 'VCPDistributedServer', 'Plugin');
        if (name === 'DeepMemo') {
            const { processToolCall } = require(path.join(plugins, 'DeepMemo/DeepMemoService'));
            const query = memoryQuery.deepRequest(args,config);
            if (query === undefined && (native.isInlineAssistant() || native.isAssistantRound()))
                memoryQuery.reject(name,'委派查询请明确指定已授权的 maid。');
            const selected = query === undefined ? authorized : {
                ...authorized, ownerType: 'agent', ownerId: this.memoryAgent(query, authority, name, actor).uuid
            };
            if (selected.ownerType !== 'group') authority.assert(name, selected.ownerId);
            // A host without CDS cannot even dispatch the search. Attest this
            // before calling DeepMemo, never infer it from a plugin exception.
            if (!this.cds.binaryPath) throw native.notSent(name,
                '当前主机未配置中央聊天检索服务，本次未搜索。可通过 TopicMemo 核对本人话题。');
            const sharedHistory = selected.ownerType === 'agent' && authority.usesWorkspaceHistory(name, selected.ownerId);
            const result = await processToolCall(sharedHistory ? { ...args, rerank: false } : args, { vcpContext: {
                agentId: selected.ownerId, ownerType: selected.ownerType, topicId: topic.key
            } }, { config, search: request => {
                const currentActor = caller();
                this.topic(currentActor, topic.workspace, topic.key, 'read');
                return this.searchMemories(selected, currentActor, request);
            } });
            this.topic(caller(), topic.workspace, topic.key, 'read');
            authority.assertCurrent();
            return result;
        }
        const { processToolCall } = require(path.join(plugins, 'TopicMemo/TopicMemo'));
        args = memoryQuery.topicRequest(args, authorized, authority);
        const result = await processToolCall(args, { vcpContext: { topicId: authorized.key, agentId: authorized.ownerId } }, {
            userName: '用户',
            findAgent: query => this.memoryAgent(query,authority,name,caller()),
            unavailable: () => memoryQuery.reject(name,'话题不可用，请先用 ListTopics 核对可读 ID。','CORE_MEMORY_TOPIC_UNAVAILABLE'),
            history: ({ agentId, topicId }) => {
                authority.assert(name, agentId);
                const owner = this.topic(caller(), topic.workspace, topicId, 'read');
                if (owner.ownerType !== 'agent' || owner.ownerId !== agentId) throw failure('CORE_TOPIC_OWNER_MISMATCH', 403);
                return this.store.compactionHistory(topicId);
            }
        });
        authority.assertCurrent();
        return result;
    }

    async searchMemories(topic, actor, request) {
        const query = request?.query;
        if (typeof query !== 'string' || !query.trim() || query.length > 4096) throw failure('INVALID_MEMORY_QUERY', 400);
        const readTopics = () => {
            actor = this.liveActor(actor.principal, 'read');
            if(actor.kind==='commitment' && (topic.ownerId!==actor.ownerId || topic.ownerType!=='agent'))throw denied();
            const rows = actor.kind==='commitment' ? this.local.topicRows(topic.ownerType,topic.ownerId) : actor.kind === 'dws'
                ? [this.local.topic(actor, topic.workspace, actor.topicKey, 'read')]
                : (this.local.authorize(actor, topic.workspace, 'read'), this.local.topicRows(topic.ownerType, topic.ownerId));
            return rows.flatMap(row => {
                try { this.topic(actor, topic.workspace, row.id, 'read'); }
                catch (error) { if (error.status === 403 || error.status === 404) return []; throw error; }
                return [{ id: row.id, name: this.local.definition(row).name,
                    sequence: this.store.head(row.id), readMessages: () => {
                        this.topic(this.liveActor(actor.principal, 'read'), topic.workspace, row.id, 'read');
                        return this.store.cdsHistory(row.id);
                    } }];
            });
        };
        const params = {
            query,
            excludeCurrentTopic: request.excludeCurrentTopic === true,
            windowBefore: integer(request.windowBefore, 2, 0, 50),
            windowAfter: integer(request.windowAfter, 2, 0, 50),
            candidateLimit: integer(request.candidateLimit, 50, 1, 500),
            resultLimit: integer(request.resultLimit, 8, 1, 100),
            maxChars: integer(request.maxChars, 60000, 1, 1000000)
        };
        const result = await this.cds.search(topic, readTopics, params, actor.kind === 'dws' ? topic.key : undefined);
        const currentActor = this.liveActor(actor.principal, 'read');
        for (const window of result.windows || []) {
            const owner = this.topic(currentActor, topic.workspace, window.topicId, 'read');
            if (owner.ownerId !== topic.ownerId || owner.ownerType !== topic.ownerType) {
                throw failure('CORE_TOPIC_OWNER_MISMATCH', 403);
            }
            // DeepMemo links to the native topic on every paired surface. The
            // mobile HTTP projection below still returns only shared addresses.
            if (actor.kind !== 'dws')
                window.nativeTopicId = this.local.row(topic.workspace, window.topicId).native_topic;
        }
        return result;
    }

    async availableChatModelIds() {
        if (!this.modelCatalog) throw failure('CORE_MODEL_CATALOG_UNAVAILABLE', 503);
        let result;
        try { result = await this.modelCatalog({ signal: AbortSignal.timeout(10000), chatOnly: true }); }
        catch { throw failure('CORE_MODEL_CATALOG_UNAVAILABLE', 502); }
        if (!result || !Number.isInteger(result.status) || result.status < 200 || result.status >= 300 ||
            !Array.isArray(result.data?.data)) throw failure('CORE_MODEL_CATALOG_UNAVAILABLE', 502);
        const { data, purpose } = result.data;
        const rows = purpose === 'chat' ? data : filterChatModels(data);
        return [...new Set(rows.map(row => row?.id)
            .filter(id => typeof id === 'string' && id && id.length <= 256 && id.trim() === id))];
    }

    async createMobileAgent(actor, body, reauthorize) {
        const { requestId, name, instructions = '', model = '' } = body || {};
        if (!body || Object.keys(body).some(key => !['requestId', 'name', 'instructions', 'model'].includes(key)) ||
            typeof name !== 'string' || !name.trim() || name.length > 100 ||
            typeof instructions !== 'string' || instructions.length > 1000 ||
            typeof model !== 'string' || model.length > 200) throw failure('INVALID_CORE_AGENT_CREATION', 400);
        // This surface accepts plain instructions, without native prompt references.
        if (/\{\{|\}\}|\[\[|\]\]/.test(name + '\n' + instructions)) throw failure('CORE_AGENT_INSTRUCTIONS_PLAIN_TEXT', 400);
        const input = { name: name.trim(), instructions: instructions.trim(), model: model.trim() };
        const command = { op: 'createAgent', ...input };
        const prior = this.store.replay(actor.principal, requestId, command);
        if (prior) return prior;
        // The client submits the exact model shown in the form, including a
        // preselected default. The current catalog can reject that choice.
        if (!input.model) throw failure('CORE_AGENT_MODEL_REQUIRED', 400);
        const { models } = await this.agentCreationModels();
        if (!models.includes(input.model)) {
            reauthorize();
            const settled = this.store.replay(actor.principal, requestId, command);
            if (settled) return settled;
            throw failure('CORE_MODEL_NOT_ALLOWED', 409);
        }
        const config = await this.local.configValidator.normalize(
            { ownerType: 'agent' },
            { name: input.name, systemPrompt: input.instructions || `你是 ${input.name}。\n{{toolbox:VCPDailyNoteGuide}}\n{{toolbox:VCPMemoToolBox}}\n在正式个人记忆域记录或检索自己的日记时，可省略 folder；新建和整理时可省略 maid。`, model: input.model, streamOutput: true }
        );
        reauthorize();
        return this.local.createMobileAgent(actor, requestId, input, config);
    }

    createMobileTopic(actor, workspace, body) {
        const { requestId, name, sourceKey, branchFrom, resumeFrom } = body || {};
        if (!body || Object.keys(body).some(key => !['requestId', 'name', 'sourceKey', 'branchFrom', 'resumeFrom'].includes(key)) ||
            typeof name !== 'string' || !name.trim() || name.length > 100 ||
            typeof sourceKey !== 'string' || !/^local_[a-f0-9]{64}$/.test(sourceKey)) {
            throw failure('INVALID_CORE_TOPIC_CREATION', 400);
        }
        if (branchFrom !== undefined && (!branchFrom || Object.keys(branchFrom).some(key => !['messageId', 'revision'].includes(key)) ||
            typeof branchFrom.messageId !== 'string' || !branchFrom.messageId || branchFrom.messageId.length > 200 ||
            !Number.isSafeInteger(branchFrom.revision) || branchFrom.revision < 1)) {
            throw failure('INVALID_CORE_TOPIC_CREATION', 400);
        }
        const input = { name: name.trim(), sourceKey, ...(branchFrom && { branchFrom }) };
        if (resumeFrom !== undefined && (!branchFrom || typeof resumeFrom !== 'string' ||
            !/^(desktop|mobile):[a-zA-Z0-9_-]{1,100}$/.test(resumeFrom) || resumeFrom === 'desktop:personal'))
            throw failure('INVALID_CORE_TOPIC_CREATION', 400);
        // A handoff reads the exact original operation. Never retry creation as
        // another principal, even if the receipt is lost or the author revoked.
        const principal = resumeFrom ?? actor.principal;
        if (branchFrom) {
            const original = resumeFrom === undefined ? actor : this.liveActor(principal, 'execute');
            const prior = this.store.replay(principal, requestId, { op: 'createTopic', ...input });
            if (prior) {
                for (const caller of new Set([actor, original])) {
                    this.topic(caller, workspace, prior.key, 'read');
                    this.topic(caller, workspace, prior.key, 'execute');
                }
                return { ...prior, resumeFrom: principal };
            }
            if (resumeFrom !== undefined) throw failure('CORE_BRANCH_RECEIPT_UNAVAILABLE', 404);
            this.topic(actor, workspace, sourceKey, 'read');
        }
        const created = this.local.createMobileTopic(actor, requestId, input, () => {
            this.topic(actor, workspace, sourceKey, 'execute');
            const source = this.local.row(workspace, sourceKey);
            if (branchFrom && this.groupMode(source) === 'game')
                throw failure('CORE_BRANCH_SOURCE_NOT_PORTABLE');
            if (source.owner_type === 'group' && !this.supportsGroup(this.local.definition(source).config.group)) {
                throw failure('CORE_GROUP_MODE_NOT_MIGRATED');
            }
            return source;
        }, (sourceId, target, targetId, files) => this.attachments.copyMessageLinks(sourceKey, sourceId, target, targetId, files));
        return branchFrom ? { ...created, resumeFrom: principal } : created;
    }

    async agentCreationModels() {
        const models = (await this.availableChatModelIds()).filter(model => model.length <= 200);
        return { models, defaultModel: models.includes(this.defaultAgentModel) ? this.defaultAgentModel : null };
    }

    checkStorage(req) {
        const expected = req.get('x-vcp-core-storage-id');
        if (expected !== undefined && expected !== this.store.storageId) throw failure('CORE_DATABASE_IDENTITY_MISMATCH');
    }

    router(resolveActor) {
        const router = express.Router({ mergeParams: true });
        const scope = (req, permission) => {
            const actor = resolveActor(req, req.params.workspace, permission);
            return { actor, topic: this.topic(actor, req.params.workspace, req.params.key, permission) };
        };
        router.post('/:workspace/resource-node', route((req, res) => {
            if (req.params.workspace !== this.workspace) throw failure('CORE_WORKSPACE_NOT_ENABLED', 404);
            const actor = resolveActor(req, this.workspace, 'execute');
            this.desktopContext.announce(actor, req.body?.routeHash);
            res.json({ success: true });
        }));
        router.get('/:workspace/identity', route((req, res) => {
            const actor = resolveActor(req, req.params.workspace, 'read');
            this.local.authorize(actor, req.params.workspace);
            res.set('Cache-Control', 'no-store').json({ workspace: this.workspace, storageId: this.store.storageId });
        }));
        router.get('/:workspace/models', route(async (req, res) => {
            const actor = resolveActor(req, req.params.workspace, 'read');
            this.local.authorize(actor, req.params.workspace, 'read');
            if (actor.kind !== 'desktop') throw failure('CORE_DESKTOP_REQUIRED', 403);
            const ids = await this.availableChatModelIds();
            this.local.authorize(actor, req.params.workspace, 'read');
            res.set('Cache-Control', 'no-store').json({ object: 'list', purpose: 'chat', data: ids.map(id => ({ id })) });
        }));
        router.get('/:workspace/memo-agent', route((req, res) => {
            const actor = resolveActor(req, req.params.workspace, 'read');
            this.local.authorize(actor, req.params.workspace);
            if (typeof req.query.name !== 'string' || !req.query.name.trim() || req.query.name.length > 200) throw failure('INVALID_MEMORY_QUERY', 400);
            res.json({ agent: this.local.findAgent(req.query.name, this.historyDeleted) });
        }));
        const mutationActor = req => {
            if (this.runner.draining) throw failure('HOST_DRAINING', 503);
            const actor = resolveActor(req, req.params.workspace, 'config');
            this.local.authorize(actor, req.params.workspace, 'config');
            return actor;
        };
        router.post('/:workspace/topic-creation', route((req, res) => {
            if (this.runner.draining) throw failure('HOST_DRAINING', 503);
            const actor = resolveActor(req, req.params.workspace, 'execute');
            if (actor.kind !== 'desktop') throw failure('CORE_DESKTOP_REQUIRED', 403);
            res.json(this.createMobileTopic(actor, req.params.workspace, req.body));
        }));
        router.put('/:workspace/:key/definition', route(async (req, res) => {
            const actor = mutationActor(req);
            if (req.body && Object.keys(req.body).every(k => k === 'name' || k === 'version')) {
                this.topic(actor, req.params.workspace, req.params.key, 'read');
                return res.json(this.local.rename(req.params.key, req.body.name, req.body.version));
            }
            res.json(await this.local.define(req.params.key, req.body, config => this.supportsGroup(config), actor, () => mutationActor(req)));
        }));
        router.get('/:workspace/rule-authoring', route((req, res) => {
            const actor = resolveActor(req, req.params.workspace, 'read');
            this.local.authorize(actor, req.params.workspace, 'read');
            let canConfigure = true;
            try { this.local.authorize(actor, req.params.workspace, 'config'); }
            catch (error) {
                if (error.status !== 403) throw error;
                canConfigure = false;
            }
            res.set('Cache-Control', 'no-store').json(this.local.ruleAuthoring.snapshot(canConfigure));
        }));
        router.post('/:workspace/rule-authoring', route((req, res) => {
            mutationActor(req);
            res.json(this.local.ruleAuthoring.apply(req.body, () => mutationActor(req), this.historyDeleted));
        }));
        router.post('/:workspace/execution-rules', route((req, res) => {
            mutationActor(req);
            throw failure('CORE_RULE_AUTHORING_REQUIRED');
        }));
        router.put('/:workspace/agents/:id', route(async (req, res) => {
            mutationActor(req);
            res.json(await this.local.defineAgent(req.params.id, req.body, () => mutationActor(req)));
        }));
        router.post('/:workspace/remove-definition', route((req, res) => {
            const actor = mutationActor(req);
            const { kind, id, topicId, requestId } = req.body || {};
            if (topicId !== undefined && (typeof topicId !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(topicId))) throw failure('INVALID_CORE_TOPIC', 400);
            const key = topicId === undefined ? null : require('./localWorkspace').localTopicKey(kind, id, topicId);
            const result = this.local.remove(kind, id, key, actor, requestId, topicKey => {
                const work = this.store.db.prepare(`SELECT 1 FROM works WHERE conversation_id=? AND
                    status IN ('queued','running','waiting_approval','cancelling','review_required') LIMIT 1`).get(topicKey);
                if (work || this.compaction.running.has(topicKey)) throw failure('CORE_TOPIC_BUSY');
            });
            for (const topic of result.removed) {
                this.runner.publish(topic.id, 'change_seq', { seq: this.store.head(topic.id) });
                this.attachments.topics.delete(topic.id);
            }
            this.runner.flowlock.schedule();
            res.json(result);
        }));
        router.get('/:workspace/desktop-directory', route((req, res) => {
            const actor = resolveActor(req, req.params.workspace, 'read');
            this.local.authorize(actor, req.params.workspace, 'read');
            if (actor.kind !== 'desktop') throw failure('CORE_DESKTOP_REQUIRED', 403);
            let canConfigure = true;
            try { this.local.authorize(actor, req.params.workspace, 'config'); }
            catch (error) {
                if (error.status !== 403) throw error;
                canConfigure = false;
            }
            res.set('Cache-Control', 'no-store');
            if (req.query.activity === '1')
                return res.json(this.local.desktopActivity(this.historyDeleted,req.query.activitySince));
            if (req.query.since && req.query.since === this.local.desktopTopicRevision(this.historyDeleted))
                return res.json({ unchanged: true, topicRevision: req.query.since });
            res.json(this.local.desktopDirectory(this.historyDeleted, canConfigure));
        }));
        router.get('/:workspace/directory', route((req, res) => {
            const { workspace } = req.params;
            if (workspace !== this.workspace) throw failure('CORE_WORKSPACE_NOT_ENABLED', 404);
            const actor = resolveActor(req, workspace, 'read');
            const directory = this.local.directory(actor, { sharedSpaceId: workspace, after: req.query.after, limit: 128 });
            res.json({ ...directory, objects: directory.objects.filter(object => !this.historyDeleted?.get(object.id) &&
                (object.kind === 'agent' || object.topic?.ownerType === 'agent' || object.coreGroup))
                .map(({ id, kind, parentId, deleted, config, name }) => ({ id, kind, parentId, deleted, name: name ?? config?.name })) });
        }));
        const compactionScope = req => {
            const value = scope(req, 'execute');
            if (value.topic.game) throw failure('CORE_GAME_HISTORY_IMMUTABLE', 403);
            this.local.authorize(value.actor, value.topic.workspace, 'config');
            return value;
        };
        router.get('/:workspace/:key/compact', route((req, _res) => {
            compactionScope(req);
            throw failure('CORE_COMPACTION_EXECUTION_MOVED');
        }));
        router.post(['/:workspace/:key/compact', '/:workspace/:key/compact/through'], route(async (req, res) => {
            const { actor, topic } = compactionScope(req);
            if (this.runner.draining) throw failure('HOST_DRAINING', 503);
            if (req.path.endsWith('/through') && !req.body?.throughMessageId) throw failure('COMPACTION_FLOOR_MISSING', 400);
            res.json(await this.compaction.manual(topic, actor, req.body || {}, () => compactionScope(req)));
        }));
        router.post('/:workspace/:key/compact/cancel', route((req, res) => {
            const { actor, topic } = compactionScope(req);
            res.json(this.compaction.cancel(topic, actor, req.body?.requestId));
        }));
        router.post('/:workspace/:key/game-event', route((req, res) => {
            const { topic, actor } = scope(req, 'execute');
            res.json(this.gameEvent(topic, actor, req.body || {}));
        }));
        router.post('/:workspace/:key/game-turn', route(async (req, res) => {
            const { topic, actor } = scope(req, 'execute');
            await this.gameTurn(topic, actor, req.body || {}, () => scope(req, 'execute'));
            res.status(202).json(this.receipt(topic, actor.principal, req.body.requestId));
        }));
        router.post('/:workspace/:key/memories', route(async (req, res) => {
            const { actor, topic } = scope(req, 'read');
            const result = await this.searchMemories(topic, actor, req.body);
            scope(req, 'read');
            if (actor.kind !== 'mobile') return res.json(result);
            // Mobile opens hits through the existing, projected history endpoint.
            // CDS also returns raw message bodies and unprojected formatted text.
            const windows = result.windows.filter(window => {
                try { this.topic(actor, topic.workspace, window.topicId, 'read'); return true; }
                catch (error) {
                    if (error.status !== 403 && error.status !== 404) throw error;
                    return false;
                }
            }).map(({ topicId, messages }) => ({
                topicId, messages: messages.map(({ msgId, ordinal }) => ({ msgId, ordinal }))
            }));
            res.json({ windows });
        }));
        router.post('/:workspace/:key/read-marker', route((req, res) => {
            const { actor, topic } = scope(req, 'read');
            const { seq } = req.body || {};
            if (!Number.isSafeInteger(seq) || seq < 0 || seq > this.store.head(topic.key)) {
                throw failure('INVALID_CORE_CURSOR', 400);
            }
            this.store.db.prepare(`INSERT INTO core_topic_reads(topic_id,principal,read_seq) VALUES(?,?,?)
                ON CONFLICT(topic_id,principal) DO UPDATE SET read_seq=max(read_seq,excluded.read_seq)`).run(topic.key, actor.principal, seq);
            res.json({ success: true });
        }));
        router.get('/:workspace/:key/model-trajectory', route(async (req, res) => {
            const { actor, topic } = scope(req, 'read');
            if (actor.kind !== 'desktop') throw failure('CORE_TRAJECTORY_DESKTOP_REQUIRED', 403);
            if (!this.trajectory) throw failure('CORE_TRAJECTORY_STORAGE_UNAVAILABLE', 503);
            const limit = integer(req.query.limit, 200, 1, 200);
            const replyId = req.query.replyId;
            if (replyId !== undefined && (typeof replyId !== 'string' || !replyId || replyId.length > 300)) {
                throw failure('INVALID_CORE_TRAJECTORY_REPLY', 400);
            }
            const owners = () => this.remote?.trajectoryOwners(actor) || [];
            const grants = owners();
            const peers = grants.map(x => x.principal).filter(id => id !== actor.principal);
            const { earliestAt, ...page } = await this.trajectory.list(topic, actor, limit, replyId, peers, grants.length > 0);
            scope(req, 'read');
            if (grants.length && JSON.stringify(grants) !== JSON.stringify(owners()))
                throw failure('CORE_TRAJECTORY_GRANT_CHANGED', 403);
            const missingHistoricalTraces = Boolean(this.store.db.prepare(`
                SELECT 1 FROM messages m LEFT JOIN works w ON w.id=m.source_work_id
                WHERE m.conversation_id=? AND m.role='assistant' AND m.deleted=0
                  AND (m.source_work_id IS NULL OR w.principal IN (SELECT value FROM json_each(?)))
                  AND (? IS NULL OR m.id=?)
                  AND m.created_at < ? LIMIT 1`)
                .get(topic.key, JSON.stringify([actor.principal, ...peers]), replyId ?? null, replyId ?? null, earliestAt ?? Number.MAX_SAFE_INTEGER));
            res.set('Cache-Control', 'no-store').json({ ...page, missingHistoricalTraces });
        }));
        router.get('/:workspace/:key/messages', route((req, res) => {
            const { actor, topic } = scope(req, 'read');
            const limit = integer(req.query.limit, 100, 1, 500);
            const before = req.query.before === undefined ? Number.MAX_SAFE_INTEGER : Number(req.query.before);
            if (!Number.isFinite(before) || before < 1 || before > Number.MAX_SAFE_INTEGER ||
                !Number.isInteger((before % 1) * 16)) throw failure('INVALID_CORE_CURSOR', 400);
            if (req.query.before === undefined) this.runner.advice?.resume(actor.principal, topic.key);
            // snapshot returns the newest matching rows in chronological order.
            const rows = this.store.snapshot(topic.key, before, limit + 1);
            const hasMore = rows.length > limit;
            if (hasMore) rows.shift();
            const messages = actor.kind === 'mobile' ? rows.map(message => projectMessage(message, this.nativeStickers))
                : actor.kind === 'desktop' && this.nativeStickers?.root ? rows.map(desktopStickerReferences) : rows;
            res.json({ messages, seq: this.store.head(topic.key), nextBefore: messages[0]?.ordinal, hasMore });
        }));
        router.get('/:workspace/:key/changes', route((req, res) => {
            const { actor, topic } = scope(req, 'read');
            const after = integer(req.query.after, 0, 0, Number.MAX_SAFE_INTEGER);
            const limit = integer(req.query.limit, 100, 1, 500);
            const rows = this.store.changes(topic.key, after, limit);
            const project = actor.kind === 'mobile' ? message => projectMessage(message, this.nativeStickers)
                : actor.kind === 'desktop' && this.nativeStickers?.root ? desktopStickerReferences : null;
            const changes = project ? rows.map(change => change.message
                ? { ...change, message: project(change.message) } : change) : rows;
            res.json({ changes, next: changes.at(-1)?.seq ?? after, head: this.store.head(topic.key) });
        }));
        router.get('/:workspace/:key/works/:id/tasks', route(async (req, res) => {
            const { topic } = scope(req, 'read');
            const work = this.store.work(req.params.id);
            if (!work || work.conversation_id !== topic.key) throw failure('WORK_NOT_FOUND', 404);
            const tasks = await this.runner.agentAssistant.list(work,{verify:!!this.runner.continuity});
            scope(req, 'read');
            res.json({ tasks });
        }));
        router.get('/:workspace/:key/works/:id/tasks/:taskId', route((req, res) => {
            const { topic } = scope(req, 'read');
            const work = this.store.work(req.params.id);
            if (!work || work.conversation_id !== topic.key) throw failure('WORK_NOT_FOUND', 404);
            res.json(this.runner.agentAssistant.result(work, req.params.taskId));
        }));
        router.post('/:workspace/:key/works/:id/tasks/:taskId/stop', route(async (req, res) => {
            const { actor, topic } = scope(req, 'execute');
            const work = this.store.work(req.params.id);
            if (!work || work.conversation_id !== topic.key) throw failure('WORK_NOT_FOUND', 404);
            if (work.principal !== actor.principal) throw failure('WORK_CONTROL_FORBIDDEN', 403);
            res.json(await this.runner.agentAssistant.stop(work, req.params.taskId));
        }));
        router.post('/:workspace/:key/activity', route((req,res)=>{
            const {actor,topic}=scope(req,'execute');
            const activity=this.commitments?.progress?.activity;
            if (!activity || this.runner.draining || actor.kind!=='desktop' ||
                req.get('x-vcp-core-storage-id')!==this.store.storageId)
                throw failure('ACTIVITY_UNAVAILABLE',403);
            this.remote.live(actor.principal,'config');
            this.local.authorize(actor,topic.workspace,'config');
            res.json(activity.toggle(actor,topic,req.body));
        }));
        router.post('/:workspace/:key/responsibility-request', route((req,res)=>{
            const {actor,topic}=scope(req,'execute');
            if(actor.kind!=='mobile'||!this.commitments||this.runner.draining)
                throw failure('RESPONSIBILITY_UNAVAILABLE',403);
            this.remote.requireSubmissionContext(req);
            res.json(this.commitments.controlRequest(actor,topic,req.body));
        }));
        router.post('/:workspace/:key/responsibilities', route(async (req,res)=>{
            const {actor,topic}=scope(req,'execute');
            if (actor.kind!=='desktop'||!this.commitments||this.runner.draining ||
                (this.commitments.daily && req.get('host')!==new URL(this.commitments.daily.origin).host) ||
                req.get('x-vcp-core-storage-id')!==this.store.storageId)
                throw failure('RESPONSIBILITY_UNAVAILABLE',403);
            const path='/core/api/'+this.workspace+'/'+topic.key+'/responsibilities';
            if(req.originalUrl!==path) throw failure('TRUSTED_CLIENT_PATH_MISMATCH',403);
            res.json(await this.commitments.handle(actor,topic,req.body,path));
        }));
        router.get('/:workspace/:key/works', route(async (req, res) => {
            const { actor, topic } = scope(req, 'read');
            const aa=this.runner.agentAssistant,verify=!!this.runner.continuity;
            // The ordinary page is bounded by parent admission, not by the
            // lifetime of an independent delegate. Outside it return links only.
            const list = (refresh=false) => this.store.db.prepare(`WITH recent AS (
                SELECT id FROM works WHERE conversation_id=? ORDER BY admitted_seq DESC,rowid DESC LIMIT 100
            ) SELECT id,principal,status,reply_message_id AS replyId,created_at AS createdAt,
                user_message_id AS messageId,error_code AS errorCode,
                json_extract(frozen_config_json,'$.model') AS model,
                CASE WHEN principal GLOB 'r3:*' AND json_extract(frozen_config_json,'$.privateResult')=1
                    THEN json_extract(frozen_config_json,'$.phase') END AS internalPhase,
                (status IN ('review_required','running','waiting_approval','cancelling') OR id IN recent) AS fullPage
                FROM works WHERE conversation_id=? AND (
                    (NOT ? AND fullPage) OR EXISTS (
                        SELECT 1 FROM core_aa_tasks a WHERE a.work_id=works.id
                        AND (NOT ? OR a.revision=0)
                    )
                ) ORDER BY admitted_seq DESC,rowid DESC`).all(topic.key,topic.key,+refresh,+refresh);
            const failed=new Map(await Promise.all(list(true).map(async work=>
                [work.id,await aa.refreshTasks({id:work.id,conversation_id:topic.key},{verify,indexOnly:!work.fullPage})])));
            scope(req, 'read');
            let otherReviews=0;
            if (canDiscuss(topic,actor)) {
                // Project only counts for readable sibling topics of this agent.
                const held=this.store.db.prepare(`SELECT DISTINCT t.id FROM core_topics t JOIN works w ON w.conversation_id=t.id
                    WHERE t.owner_type='agent' AND t.owner_id=? AND t.deleted=0 AND t.id<>?
                    AND w.principal=? AND w.status='review_required'`).all(topic.ownerId,topic.key,actor.principal);
                for (const row of held) {
                    try { this.topic(actor,topic.workspace,row.id,'read'); otherReviews++; }
                    catch (error) { if (![403,404].includes(error.status)) throw error; }
                }
            }
            const responsibilities=this.commitments?.visible(actor,topic);
            res.json({ ...(otherReviews && {otherReviews}), ...(responsibilities && { responsibilities }),
                ...(this.commitmentUnavailable && (!this.dailyResponsibilityOwner || topic.ownerId===this.dailyResponsibilityOwner) && { responsibilityUnavailable:true }),
                works: list().map(({principal,internalPhase,fullPage,...work})=>{
                    const tasks=aa.taskSnapshot({...work,principal},{verify,indexOnly:!fullPage,failed:failed.get(work.id)});
                    const owner=principal===actor.principal;
                    if (!fullPage) return {id:work.id,status:work.status,createdAt:work.createdAt,
                        replyId:work.replyId,owner,tasks,tools:[]};
                    return {
                        ...work, ...(principal.startsWith('r3:') && { responsibilityWork:true }),
                        ...(internalPhase && { responsibilityPhase:internalPhase }),
                        owner,tasks,persistence:this.runner.persistenceStatus(topic.key,work),
                        continuity:this.runner.continuity?.describe(work,tasks),
                        recovery:describeRecovery(this,{...work,principal},actor,tasks,topic),
                        tools:this.store.db.prepare('SELECT id, plugin_name AS name, status, error_code AS errorCode FROM work_invocations WHERE work_id=?').all(work.id)
                    };
                }),
                flowlock: this.runner.flowlock.state(topic.key, actor.principal) });
        }));
        router.post('/:workspace/:key/flowlock', route((req, res) => {
            const { topic, actor } = scope(req, 'execute');
            if (topic.game) throw failure('CORE_GAME_HISTORY_IMMUTABLE', 403);
            if (this.runner.draining) throw failure('HOST_DRAINING', 503);
            res.json(this.runner.flowlock.control(topic, actor.principal, req.body || {}));
        }));
        if (this.timedTasks) {
            router.get('/:workspace/:key/timed-tools/:id', route(async (req, res) => {
                const { actor, topic } = scope(req, 'read');
                const result = await this.timedTasks.status(topic, actor, req.params.id);
                scope(req, 'read');
                res.json(result);
            }));
            router.post('/:workspace/:key/timed-tools/:id/cancel', route(async (req, res) => {
                const { actor, topic } = scope(req, 'execute');
                res.json(await this.timedTasks.cancel(topic, actor, req.params.id, () => scope(req, 'execute')));
            }));
        }
        router.get('/:workspace/:key/observe', route((req, res) => {
            const { actor, topic } = scope(req, 'read');
            if (this.runner.draining) throw failure('HOST_DRAINING', 503);
            this.runner.advice?.resume(actor.principal, topic.key);
            this.observers.add(res);
            res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
            res.flushHeaders();
            const write = (name, value) => {
                scope(req, 'read');
                if (!res.writableEnded && !res.write(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`)) res.end();
            };
            for (const approval of this.timedTasks?.pendingApprovals(topic.key) || []) {
                const projected = actor.kind === 'mobile' ? { workId: approval.workId, toolName: approval.toolName } : approval;
                write('approval_requested', projected);
            }
            let mobilePreview;
            const stop = this.runner.observe(topic.key, (name, value) => {
                try {
                    if (actor.kind === 'mobile' && (name === 'delta' || name === 'work_preview')) {
                        const running = this.runner.running.get(topic.key);
                        const raw = name === 'work_preview' ? value : running?.id === value.workId ? running : null;
                        if (raw) {
                            const text = projectPreview(raw.text);
                            const existing = mobilePreview?.workId === value.workId ? mobilePreview.text : '';
                            if (name === 'delta' && mobilePreview?.workId === value.workId && text.startsWith(existing)) {
                                if (text.length > existing.length) write('delta', { workId: value.workId, text: text.slice(existing.length) });
                            } else {
                                const { speaker, speakerName, step } = name === 'work_preview' ? value : raw.speaker || {};
                                write('work_preview', { workId: value.workId, text, speaker, speakerName, step });
                            }
                            mobilePreview = { workId: value.workId, text };
                        }
                    } else if (actor.kind === 'mobile' && name === 'tool_display') {
                        // The phone does not render native tool batches.
                        return;
                    } else if (actor.kind === 'mobile' && name === 'approval_requested') {
                        write(name, { workId: value.workId, toolName: value.toolName });
                    } else {
                        if (name === 'work_state' && mobilePreview?.workId === value.workId &&
                            ['completed','failed','cancelled','review_required'].includes(value.status)) mobilePreview = undefined;
                        write(name, value);
                    }
                } catch { res.end(); }
            });
            // Reconnect and heartbeat carry only a hint. Clients reread the authenticated directory.
            const checkpoint = () => write('change_seq', { seq: this.store.head(topic.key),
                ...(actor.kind === 'desktop' && { topicRevision: this.local.desktopTopicRevision(this.historyDeleted) }) });
            const timer = setInterval(() => {
                try { checkpoint(); } catch { res.end(); }
            }, 10000);
            res.once('close', () => { this.observers.delete(res); stop(); clearInterval(timer); });
            checkpoint();
        }));
        router.get('/:workspace/:key/models', route(async (req, res) => {
            const { topic } = scope(req, 'execute');
            if (topic.ownerType !== 'agent') throw failure('CORE_MODEL_OVERRIDE_UNAVAILABLE', 403);
            const models = await this.availableChatModelIds();
            scope(req, 'execute');
            res.set('Cache-Control', 'no-store').json({ models, purpose: 'chat' });
        }));
        router.get('/:workspace/:key/receipt', route((req, res) => {
            const { actor, topic } = scope(req, 'read');
            // An empty result used to release a rejected submission must be
            // read under the original Cookie binding, even across tab changes.
            if (actor.kind === 'mobile' && (req.get('x-nativesync-entry-id') !== undefined || req.get('x-nativesync-session-marker') !== undefined)) {
                this.remote.requireSubmissionContext(req);
            }
            if (typeof req.query.requestId !== 'string') throw failure('INVALID_REQUEST_ID', 400);
            const receipt = this.receipt(topic, actor.principal, req.query.requestId);
            res.json({ executions: receipt ? [receipt] : [] });
        }));
        router.post('/:workspace/:key/send', route(async (req, res) => {
            const { actor, topic } = scope(req, 'execute');
            // Configuration resolution may await native prompt templates. Recheck
            // before admitting if the session or its binding changed meanwhile.
            if (actor.kind === 'mobile') this.remote.requireSubmissionContext(req);
            await this.send(topic, actor.principal, req.body || {}, () => scope(req, 'execute'), actor);
            res.status(202).json(this.receipt(topic, actor.principal, req.body.requestId));
        }));
        const jevScope = (req, permission) => {
            const { actor, topic } = scope(req, permission);
            if (!this.jev || topic.ownerType !== 'group' ||
                this.groupMode(this.local.row(topic.workspace, topic.key)) !== 'jev') {
                throw failure('CORE_JEV_TOPIC_REQUIRED');
            }
            return { actor, topic };
        };
        router.get('/:workspace/:key/jev', route((req, res) => {
            const { topic } = jevScope(req, 'read');
            res.json(this.jev.native.getState(topic.ownerId, topic.key));
        }));
        router.post('/:workspace/:key/jev', route(async (req, res) => {
            const { actor, topic } = jevScope(req, 'execute');
            if (!['start','continue','invite','stop'].includes(req.body?.action)) throw failure('INVALID_JEV_COMMAND', 400);
            res.json(await this.jev.command(topic, actor, req.body.action, req.body.agentId));
        }));
        router.post('/:workspace/:key/invitations', route(async (req, res) => {
            const { actor, topic } = scope(req, 'execute');
            if (actor.kind === 'mobile') this.remote.requireSubmissionContext(req);
            await this.invite(topic, actor, req.body || {}, () => scope(req, 'execute'));
            res.status(202).json(this.receipt(topic, actor.principal, req.body.requestId));
        }));
        router.post('/:workspace/:key/messages/:id/redo/settle', route((req, res) => {
            const { actor, topic } = scope(req, 'execute');
            if (actor.kind !== 'desktop' || topic.ownerType !== 'agent') {
                throw failure('CORE_REGENERATION_SETTLEMENT_FORBIDDEN', 403);
            }
            const { revision, ...body } = req.body || {};
            const target = regenerationTarget(req.params.id, revision, body);
            res.json(this.settleRegeneration(topic, actor, body.requestId, target));
        }));
        router.post('/:workspace/:key/messages/:id/redo', route(async (req, res) => {
            const { actor, topic } = scope(req, 'execute');
            const { revision, ...body } = req.body || {};
            if (!Number.isSafeInteger(revision) || revision < 1) throw failure('MESSAGE_REVISION_CONFLICT', 400);
            if (topic.ownerType === 'agent') {
                const agentTarget = regenerationTarget(req.params.id, revision, body);
                if (actor.kind === 'mobile') this.remote.requireSubmissionContext(req);
                await this.regenerate(topic, actor, body.requestId, agentTarget, () => scope(req, 'execute'));
            } else {
                if (actor.kind === 'mobile') {
                    const target = regenerationTarget(req.params.id, revision, body);
                    this.remote.requireSubmissionContext(req);
                    const row = this.store.db.prepare('SELECT * FROM messages WHERE conversation_id=? AND id=?').get(topic.key, target.id);
                    const agentId = row && this.store.message(row).agentId;
                    if (!agentId || row.role !== 'assistant') throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
                    await this.invite(topic, actor, { requestId: body.requestId, agentId }, () => scope(req, 'execute'),
                        { ...target, deferred: true });
                } else {
                    if (actor.kind !== 'desktop') throw failure('CORE_GROUP_REDO_DESKTOP_REQUIRED', 403);
                    await this.invite(topic, actor, body, () => scope(req, 'execute'), { id: req.params.id, revision });
                }
            }
            res.status(202).json(this.receipt(topic, actor.principal, body.requestId));
        }));
        router.post('/:workspace/:key/messages/:id', route((req, res) => {
            const { actor, topic } = scope(req, 'execute');
            if (topic.game) throw failure('CORE_GAME_HISTORY_IMMUTABLE');
            const { requestId, revision, text, remove = false } = req.body || {};
            if (!Number.isSafeInteger(revision) || revision < 1 || typeof remove !== 'boolean') throw failure('INVALID_CORE_MUTATION', 400);
            const result = this.store.mutateMessage(topic.key, actor.principal, requestId, req.params.id, {
                revision, delete: remove, ...(!remove && { text: requireText(text) })
            });
            this.runner.publish(topic.key, 'change_seq', { seq: result.seq });
            res.json(result);
        }));
        router.get('/:workspace/:key/works/:id/steering-receipt', route((req, res) => {
            const { actor, topic } = scope(req, 'read');
            res.json({ receipt: this.store.steeringReceipt(topic.key, actor.principal, req.query.requestId, req.params.id) });
        }));
        router.post('/:workspace/:key/works/:id/:action', route(async (req, res) => {
            const { actor, topic } = scope(req, 'execute');
            const { id, action } = req.params;
            if (action === 'steer') {
                if (this.runner.draining) throw failure('HOST_DRAINING', 503);
                const text = requireText(req.body?.text);
                if (!text.trim()) throw failure('INVALID_MESSAGE_TEXT', 400);
                if (actor.kind === 'mobile' && (req.get('x-nativesync-entry-id') || req.get('x-nativesync-session-marker'))) {
                    this.remote.requireSubmissionContext(req);
                }
                const result = this.store.steer(topic.key, actor.principal, req.body?.requestId, id, text);
                this.runner.publish(topic.key, 'change_seq', { seq: result.seq });
                return res.status(202).json(result);
            }
            if (!['cancel', 'release'].includes(action)) throw failure('CORE_COMMAND_NOT_MIGRATED', 409);
            if (action === 'release' && req.body?.confirmed !== true) throw failure('WORK_REVIEW_CONFIRMATION_REQUIRED', 400);
            let tasks;
            if (action === 'release') {
                const work=this.store.work(id);
                if (work?.status==='review_required' && work.principal===actor.principal && work.conversation_id===topic.key) {
                    tasks=await this.runner.agentAssistant.list(work,{verify:!!this.runner.continuity});
                    const live=scope(req,'execute');
                    if(live.actor.principal!==actor.principal || live.topic.key!==topic.key)
                        throw failure('WORK_CONTROL_FORBIDDEN',403);
                }
            }
            const result = this.store.control(topic.key,actor.principal,req.body?.requestId,id,action,req.body?.evidenceVersion,tasks);
            if (result.status === 'review_released') {
                this.runner.advice?.cancel(id);
                this.runner.agentAssistant.highlights?.cancel(id);
            }
            if (result.status === 'cancelling') this.runner.cancel(topic.key, id);
            this.runner.publish(topic.key, 'work_state', result);
            this.runner.wake();
            res.json(result);
        }));
        router.use('/:workspace/:key/attachments', attachmentRoutes({
            storage: () => this.attachments,
            authorize: req => {
                if (req.method !== 'GET' && !/^\/uploads(?:\/[^/]+\/(?:chunks|finish))?$/.test(req.path)) {
                    throw failure('CORE_ATTACHMENT_COMMAND_NOT_MIGRATED', 409);
                }
                if (req.path === '/uploads' && ['messageId','attachmentId','frameIndex'].some(key => Object.hasOwn(req.body || {}, key))) {
                    throw failure('INVALID_ATTACHMENT_UPLOAD', 400);
                }
                req.coreActor = scope(req, req.method === 'GET' && !req.path.startsWith('/uploads') ? 'read' : 'execute').actor;
            },
            principal: req => req.coreActor.principal
        }));
        router.get('/:workspace/:key/stickers/:messageId/:index', route((req, res) => {
            const { actor, topic } = scope(req, 'read');
            if (!['desktop', 'mobile'].includes(actor.kind) || !/^\d{1,2}$/.test(req.params.index)) throw failure('STICKER_UNAVAILABLE', 404);
            this.attachments.spend(actor.principal);
            const message = this.store.db.prepare('SELECT content, role FROM messages WHERE conversation_id=? AND id=? AND deleted=0')
                .get(topic.key, req.params.messageId);
            const source = actor.kind === 'desktop' ? { root: this.nativeStickers?.root } : this.nativeStickers;
            const asset = readSticker(message?.content, Number(req.params.index), source, message?.role);
            if (!asset) throw failure('STICKER_UNAVAILABLE', 404);
            this.attachments.spend(actor.principal, asset.bytes.length);
            res.set({ 'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' }).end(asset.bytes);
        }));
        router.get('/:workspace/:key/messages/:id/charts/:chartId', route(async (req, res) => {
            const { topic } = scope(req, 'read');
            const { id, chartId } = req.params;
            if (!/^[a-z0-9][a-z0-9_-]{1,63}$/.test(chartId)) throw failure('CORE_RESOURCE_UNAVAILABLE', 409);
            const read = () => this.store.db.prepare(`SELECT content,rev FROM messages
                WHERE conversation_id=? AND id=? AND role='assistant' AND deleted=0`).get(topic.key, id);
            const message = read();
            if (!message) throw failure('MESSAGE_NOT_FOUND', 404);
            const { hasChartReference } = await import('../../desktop/modules/chat/chartEmbedTransform.js');
            if (!hasChartReference(message.content, chartId)) throw failure('CORE_RESOURCE_UNAVAILABLE', 409);
            const snapshot = await this.desktopContext.chart(topic, chartId);
            scope(req, 'read');
            const current = read();
            if (!current || current.rev !== message.rev) throw failure('MESSAGE_REVISION_CONFLICT');
            res.json(snapshot);
        }));
        router.get('/:workspace/:key/blob/:hash', route((req, res) => {
            const { actor, topic } = scope(req, 'read');
            const { hash } = req.params;
            const item = this.store.db.prepare(`SELECT b.* FROM attachment_blobs b WHERE b.hash=? AND b.state='ready' AND EXISTS (
                SELECT 1 FROM messages m JOIN json_each(m.attachments_json) a
                WHERE m.conversation_id=? AND m.deleted=0 AND json_extract(a.value,'$.hash')=b.hash)`).get(hash, topic.key);
            if (!item) throw failure('ATTACHMENT_NOT_FOUND', 404);
            const media = isPlaybackMedia(item.type);
            const ranges = media ? req.range(item.size) : undefined;
            res.set({
                'Content-Type': item.type, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
                ...(!item.type.startsWith('image/') && !media && { 'Content-Disposition': 'attachment' }),
                ...(media && { 'Accept-Ranges': 'bytes' })
            });
            if (ranges === -1) return res.status(416).set('Content-Range', 'bytes */' + item.size).end();
            this.attachments.spend(actor.principal, item.size);
            const bytes = this.attachments.readBlob(hash);
            if (ranges?.type === 'bytes' && ranges.length === 1) {
                const { start, end } = ranges[0];
                return res.status(206).set('Content-Range', 'bytes ' + start + '-' + end + '/' + item.size)
                    .end(bytes.subarray(start, end + 1));
            }
            res.end(bytes);
        }));
        router.use((error, _req, res, next) => {
            if (res.headersSent) return next(error);
            const known = Number.isInteger(error.status);
            if (!known) console.error('[Core] request failed', error.code || error.name);
            res.status(known ? error.status : 503).json({ error: { code: known ? error.code : 'CORE_UNAVAILABLE' } });
        });
        return router;
    }

    beginDrain() {
        this.jsoDingTalk?.close();
        this.dws?.beginDrain();
        this.commitments?.progress?.drain();
        this.compaction.beginDrain();
        this.runner.beginDrain();
        this.investigationsClosed ??= this.studioCoordination?.checks?.close();
        this.remote?.speech?.close();
        this.remote?.wsTickets.clear();
        for (const observer of this.observers) observer.end();
        this.observers.clear();
    }
    async close() {
        this.closeIsolatedStatus?.();
        this.beginDrain();
        this.unregisterTrustedHuman?.();
        await this.dws?.close();
        await this.compaction.close();
        const jev = this.jev?.close();
        await this.runner.close();
        await this.investigationsClosed;
        await this.timedTasks?.close();
        await jev;
        await this.cds.close();
        await this.attachments.close();
        this.commitments?.close();
        await this.trajectory?.flush?.();
        this.store.db.close();
    }
}

module.exports = { CoreService, capability };
