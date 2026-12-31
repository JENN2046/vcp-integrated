'use strict';

const { DatabaseSync } = require('node:sqlite');
const { randomUUID, createHash } = require('node:crypto');
const { stable } = require('../Plugin/NativeSync/sync/protocol');

const failure = (code, status = 409) => Object.assign(new Error(code), { code, status });
const active = new Set(['queued', 'running', 'waiting_approval', 'cancelling']);
// Snapshot budget includes attribution, checkpoint metadata and extracted text.
// Blobs stay in the existing attachment store and are linked transactionally.
const branchRows = 12, branchBytes = 48 * 1024;
const json = JSON.stringify;
const parse = JSON.parse;
const digest = value => createHash('sha256').update(stable(value)).digest('hex');

// Both admission and dispatch keep the usual topic review fence. A sealed
// coordination response failure has no history composition, tools or pending
// reply to reconcile before an independently-authorized matter can run.
const isolatedStudioResponseReview = `b.principal='jsostudio:coordination'
    AND b.dispatched=1 AND b.group_ordinal IS NULL AND b.reply_message_id IS NULL AND b.pending_final_json IS NULL
    AND (COALESCE(b.error_code,'')='UPSTREAM_INCOMPLETE' OR COALESCE(b.error_code,'') GLOB 'UPSTREAM_NONSTREAM_*')
    AND COALESCE(json_extract(b.frozen_config_json,'$.executionPolicy.enableVcpToolInjection'),'')=0
    AND COALESCE(json_extract(b.frozen_config_json,'$.executionPolicy.enableContextCompaction'),'')=0
    AND NOT EXISTS (SELECT 1 FROM work_invocations i WHERE i.work_id=b.id)`;

class CoreStore {
    constructor(filename, workspace) {
        this.db = new DatabaseSync(filename);
        this.pendingRecovery = new Map();
        if (workspace !== undefined) {
            try {
                const tables = new Set(this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name));
                const metadata = tables.has('core_metadata') ? this.db.prepare('SELECT value FROM core_metadata WHERE key=?') : null;
                const authority = metadata?.get('authority')?.value;
                if ((authority && authority !== 'local') || (!metadata && tables.size) ||
                    (!authority && tables.has('conversations') && this.db.prepare('SELECT 1 FROM conversations LIMIT 1').get())) {
                    throw failure('CORE_EXISTING_AUTHORITY_REQUIRED');
                }
                const bound = metadata?.get('local_workspace')?.value;
                if (bound && bound !== workspace || tables.has('conversations') &&
                    this.db.prepare('SELECT 1 FROM conversations WHERE workspace IS NOT ? LIMIT 1').get(workspace)) {
                    throw failure('CORE_DATABASE_WORKSPACE_MISMATCH');
                }
            } catch (error) {
                this.db.close();
                throw error;
            }
        }
        this.db.exec(`
            PRAGMA busy_timeout = 5000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA foreign_keys = ON;
            CREATE TABLE IF NOT EXISTS core_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY, workspace TEXT NOT NULL, owner_id TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
                created_seq INTEGER NOT NULL UNIQUE, ordinal INTEGER NOT NULL,
                role TEXT NOT NULL CHECK (role IN ('user','assistant')),
                content TEXT NOT NULL, attachments_json TEXT NOT NULL DEFAULT '[]',
                rev INTEGER NOT NULL DEFAULT 1, deleted INTEGER NOT NULL DEFAULT 0, source_work_id TEXT, checkpoint_json TEXT, desktop_refs_json TEXT, sender_name TEXT,
                last_change_seq INTEGER NOT NULL, created_at INTEGER NOT NULL,
                UNIQUE(conversation_id, ordinal)
            );
            CREATE TABLE IF NOT EXISTS change_log (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                conversation_id TEXT NOT NULL REFERENCES conversations(id),
                message_id TEXT NOT NULL, action TEXT NOT NULL CHECK (action IN ('upsert','delete')),
                rev INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS core_changes_conversation ON change_log(conversation_id, seq);
            CREATE TABLE IF NOT EXISTS works (
                id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
                principal TEXT NOT NULL, request_id TEXT NOT NULL, status TEXT NOT NULL,
                admitted_seq INTEGER NOT NULL, user_message_id TEXT REFERENCES messages(id),
                reply_message_id TEXT REFERENCES messages(id), frozen_config_json TEXT NOT NULL,
                dispatched INTEGER NOT NULL DEFAULT 0, steering_count INTEGER NOT NULL DEFAULT 0, pending_final_json TEXT, error_code TEXT,
                created_at INTEGER NOT NULL, UNIQUE(principal, request_id)
            );
            CREATE INDEX IF NOT EXISTS core_works_conversation ON works(conversation_id, admitted_seq);
            CREATE TABLE IF NOT EXISTS work_invocations (
                id TEXT PRIMARY KEY, work_id TEXT NOT NULL REFERENCES works(id),
                plugin_name TEXT NOT NULL, record_id TEXT, status TEXT NOT NULL,
                result_json TEXT, error_code TEXT
            );
            CREATE INDEX IF NOT EXISTS core_invocations_work ON work_invocations(work_id);
            CREATE TABLE IF NOT EXISTS core_topic_reads (
                topic_id TEXT NOT NULL, principal TEXT NOT NULL, read_seq INTEGER NOT NULL,
                PRIMARY KEY(topic_id,principal)
            );
            CREATE TABLE IF NOT EXISTS idempotency_receipts (
                principal TEXT NOT NULL, op_id TEXT NOT NULL, request_hash TEXT NOT NULL,
                result_json TEXT NOT NULL, PRIMARY KEY(principal, op_id)
            );
        `);
        if (!this.db.prepare('PRAGMA table_info(work_invocations)').all().some(column => column.name === 'effect_evidence')) {
            this.db.exec('ALTER TABLE work_invocations ADD COLUMN effect_evidence INTEGER');
        }
        if (!this.db.prepare('PRAGMA table_info(work_invocations)').all().some(column => column.name === 'effect_scope_json')) {
            this.db.exec('ALTER TABLE work_invocations ADD COLUMN effect_scope_json TEXT');
        }
        if (!this.db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'checkpoint_json')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN checkpoint_json TEXT');
        }
        if (!this.db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'desktop_refs_json')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN desktop_refs_json TEXT');
        }
        if (!this.db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'sender_name')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN sender_name TEXT');
        }
        if (!this.db.prepare('PRAGMA table_info(messages)').all().some(column => column.name === 'history_metadata_json')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN history_metadata_json TEXT');
        }
        const workColumns = this.db.prepare('PRAGMA table_info(works)').all();
        if (!workColumns.some(column => column.name === 'group_step')) {
            this.db.exec('ALTER TABLE works ADD COLUMN group_step INTEGER NOT NULL DEFAULT 0');
        }
        if (!workColumns.some(column => column.name === 'group_plan_json')) {
            this.db.exec('ALTER TABLE works ADD COLUMN group_plan_json TEXT');
        }
        if (!workColumns.some(column => column.name === 'group_ordinal')) {
            this.db.exec('ALTER TABLE works ADD COLUMN group_ordinal INTEGER');
        }
        if (workColumns.find(column => column.name === 'user_message_id').notnull) this.allowWorkWithoutUserMessage();
        // Existing databases can expose recovery status to readers under a
        // WAL writer lock. Only genuine schema upgrades require a write here.
        const externalColumns=['external_source_json','external_delivery_json'];
        if (externalColumns.some(name=>!workColumns.some(c=>c.name===name)) ||
            !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='core_external_request'").get()) {
            this.transaction(() => {
                for (const column of externalColumns) {
                    if (!workColumns.some(entry => entry.name === column)) this.db.exec('ALTER TABLE works ADD COLUMN ' + column + ' TEXT');
                }
                this.db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS core_external_request ON works(request_id)
                    WHERE external_source_json IS NOT NULL`);
            });
        }
        if (!this.db.prepare("SELECT 1 FROM core_metadata WHERE key='storage_id'").get())
            this.db.prepare("INSERT OR IGNORE INTO core_metadata VALUES('storage_id',?)").run(randomUUID());
        this.storageId = this.db.prepare("SELECT value FROM core_metadata WHERE key='storage_id'").get().value;
    }

    allowWorkWithoutUserMessage() {
        const { sql } = this.db.prepare("SELECT sql FROM sqlite_master WHERE name='works' AND type='table'").get();
        const definition = sql.replace('CREATE TABLE works', 'CREATE TABLE works_next')
            .replace(/user_message_id TEXT NOT NULL(\s+REFERENCES messages\(id\))/, 'user_message_id TEXT$1');
        if (!definition.startsWith('CREATE TABLE works_next') || !definition.includes('user_message_id TEXT REFERENCES messages(id)')) {
            throw failure('CORE_WORK_SCHEMA_MISMATCH');
        }
        this.db.exec('PRAGMA foreign_keys=OFF');
        try {
            this.transaction(() => {
                this.db.exec(`${definition};
                    INSERT INTO works_next(rowid, id, conversation_id, principal, request_id, status, admitted_seq, user_message_id,
                        reply_message_id, frozen_config_json, dispatched, steering_count, pending_final_json, error_code, created_at,
                        group_step, group_plan_json, group_ordinal)
                    SELECT rowid, id, conversation_id, principal, request_id, status, admitted_seq, user_message_id, reply_message_id,
                        frozen_config_json, dispatched, steering_count, pending_final_json, error_code, created_at,
                        group_step, group_plan_json, group_ordinal FROM works;
                    DROP TABLE works;
                    ALTER TABLE works_next RENAME TO works;
                    CREATE INDEX core_works_conversation ON works(conversation_id, admitted_seq)`);
                if (this.db.prepare('PRAGMA foreign_key_check').get()) throw failure('CORE_WORK_SCHEMA_MISMATCH');
            });
        } finally {
            this.db.exec('PRAGMA foreign_keys=ON');
        }
    }

    transaction(fn) {
        this.db.exec('BEGIN IMMEDIATE');
        try {
            const result = fn();
            this.db.exec('COMMIT');
            return result;
        } catch (error) {
            if (this.db.isTransaction) this.db.exec('ROLLBACK');
            throw error;
        }
    }

    // Compose two existing Core commands in one durable operation. Nested
    // commands run under a savepoint, keeping their own rollback boundaries.
    batch(fn) {
        if (this.batchActive) throw failure('CORE_NESTED_BATCH_UNSUPPORTED');
        return this.transaction(() => {
            this.batchActive = true;
            try { return fn(); }
            finally { this.batchActive = false; }
        });
    }

    commandReceipt(principal, requestId) {
        if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) {
            throw failure('INVALID_REQUEST_ID', 400);
        }
        return this.db.prepare('SELECT * FROM idempotency_receipts WHERE principal=? AND op_id=?').get(principal, requestId);
    }

    replay(principal, requestId, data) {
        const prior = this.commandReceipt(principal, requestId);
        if (!prior) return null;
        if (prior.request_hash !== digest(data)) throw failure('REQUEST_ID_REUSED');
        return parse(prior.result_json);
    }

    command(principal, requestId, data, apply, { nested = false } = {}) {
        const execute = () => {
            const prior = this.replay(principal, requestId, data);
            if (prior) return prior;
            const result = apply();
            // SQLite can roll back the whole transaction even inside a savepoint.
            // Never let a receipt autocommit after its state change was lost.
            if (!this.db.isTransaction) throw failure('CORE_TRANSACTION_LOST', 503);
            this.db.prepare('INSERT INTO idempotency_receipts VALUES(?,?,?,?)').run(principal, requestId, digest(data), json(result));
            return result;
        };
        if (!this.batchActive && !nested) return this.transaction(execute);
        this.db.exec('SAVEPOINT core_command');
        try {
            const result = execute();
            this.db.exec('RELEASE core_command');
            return result;
        } catch (error) {
            if (this.db.isTransaction) this.db.exec('ROLLBACK TO core_command; RELEASE core_command');
            throw error;
        }
    }

    ensureConversation({ workspace, key, ownerId }) {
        this.db.prepare('INSERT INTO conversations VALUES(?,?,?) ON CONFLICT(id) DO NOTHING').run(key, workspace, ownerId);
        const row = this.db.prepare('SELECT * FROM conversations WHERE id=?').get(key);
        if (row.workspace !== workspace || row.owner_id !== ownerId) throw failure('CORE_CONVERSATION_IDENTITY_CONFLICT');
    }

    appendChange(key, id, action, rev) {
        return this.db.prepare('INSERT INTO change_log(conversation_id,message_id,action,rev) VALUES(?,?,?,?)')
            .run(key, id, action, rev).lastInsertRowid;
    }

    insertMessage({ id, key, role, content, attachments = [], after, sourceWorkId = null, checkpoint = null,
        desktopReferences = null, senderName = null, createdAt = Date.now(), deleted = false, historyMetadata = null }) {
        const seq = this.appendChange(key, id, deleted ? 'delete' : 'upsert', 1);
        this.db.prepare(`INSERT INTO messages
            (id,conversation_id,created_seq,ordinal,role,content,attachments_json,last_change_seq,created_at,source_work_id,
                checkpoint_json,desktop_refs_json,sender_name,deleted,history_metadata_json)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, key, seq, after ?? seq * 1024, role, content, json(attachments), seq, createdAt,
            sourceWorkId, checkpoint ? json(checkpoint) : null, desktopReferences?.length ? json(desktopReferences) : null, senderName,
            Number(deleted), historyMetadata ? json(historyMetadata) : null);
        return seq;
    }

    nextGroupOrdinal(key) {
        return this.db.prepare(`SELECT max(
            coalesce((SELECT max(ordinal) FROM messages WHERE conversation_id=?),0),
            coalesce((SELECT max(group_ordinal)+1023 FROM works WHERE conversation_id=?),0)
        ) AS value`).get(key, key).value + 1024;
    }

    // Reuse the original user row. Only status notices belonging to that
    // exact failed work may follow it, never a newer question or real reply.
    unanswered(key, target, principal) {
        const source=this.db.prepare("SELECT * FROM messages WHERE conversation_id=? AND id=? AND deleted=0")
            .get(key,target.id);
        if (source?.role!=='user') return null;
        if (!principal.startsWith('desktop:') || source.rev!==target.revision || source.checkpoint_json ||
            !target.expectedTail?.length || target.speaker) throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
        const tail=this.db.prepare('SELECT * FROM messages WHERE conversation_id=? AND deleted=0 AND ordinal>? ORDER BY ordinal')
            .all(key,source.ordinal);
        if (tail.length!==target.expectedTail.length) throw failure('CORE_REGENERATION_HISTORY_CHANGED');
        let original;
        for (const [index,row] of tail.entries()) {
            const expected=target.expectedTail[index];
            const meta=row.history_metadata_json && parse(row.history_metadata_json);
            const id=meta?.workId || row.source_work_id;
            if (row.id!==expected.id || row.rev!==expected.revision || row.role!=='assistant' || row.checkpoint_json ||
                !meta?.missingReplyNotice || !id || (original && original!==id))
                throw failure('CORE_REGENERATION_HISTORY_CHANGED');
            original=id;
        }
        const work=this.work(original);
        if (!work || work.conversation_id!==key || work.user_message_id!==source.id || work.principal!==principal ||
            work.group_ordinal!==null || work.external_source_json || !['failed','review_released'].includes(work.status))
            throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
        const previous=parse(work.frozen_config_json);
        if (previous.game || previous.sponsoredByWorkId || previous.privateResult || previous.regenerateReply ||
            this.db.prepare("SELECT 1 FROM works WHERE user_message_id=? AND status='completed'").get(source.id))
            throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
        return {source, textOnly:work.status==='review_released'||this.hasEffects(original)||Boolean(previous.reviewDiscussion)};
    }

    regenerationAnchor(key, { id, revision, speaker, expectedTail }) {
        const latest = expectedTail
            ? this.db.prepare('SELECT * FROM messages WHERE conversation_id=? AND id=? AND deleted=0').get(key, id)
            : this.db.prepare('SELECT * FROM messages WHERE conversation_id=? AND deleted=0 ORDER BY ordinal DESC LIMIT 1').get(key);
        if (!latest || latest.id !== id || latest.role !== 'assistant' || latest.checkpoint_json ||
            (latest.history_metadata_json && parse(latest.history_metadata_json).missingReplyNotice)) {
            throw failure(expectedTail ? 'CORE_REGENERATION_HISTORY_CHANGED' : 'CORE_REGENERATION_LATEST_REPLY_REQUIRED');
        }
        if (latest.rev !== revision) throw failure('MESSAGE_REVISION_CONFLICT');
        if (expectedTail) {
            const suffix = this.db.prepare(`SELECT id,rev,checkpoint_json FROM messages
                WHERE conversation_id=? AND deleted=0 AND ordinal>? ORDER BY ordinal`).all(key, latest.ordinal);
            if (suffix.some(row => row.checkpoint_json)) throw failure('CORE_CHECKPOINT_IMMUTABLE');
            if (suffix.length !== expectedTail.length ||
                suffix.some((row, index) => row.id !== expectedTail[index].id || row.rev !== expectedTail[index].revision)) {
                throw failure('CORE_REGENERATION_HISTORY_CHANGED');
            }
        }
        if (speaker && this.message(latest).agentId !== speaker) throw failure('GROUP_REDO_SPEAKER_MISMATCH');
        const work = latest.source_work_id && this.work(latest.source_work_id);
        if (work?.status !== 'completed' || work.reply_message_id !== id &&
            !(speaker && work.group_ordinal !== null)) throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
        if (parse(work.frozen_config_json).reviewDiscussion) throw failure('WORK_REVIEW_REQUIRED');
        if (!work.user_message_id && speaker && work.group_ordinal !== null) return null;
        const anchor = this.db.prepare('SELECT * FROM messages WHERE conversation_id=? AND id=? AND deleted=0 AND ordinal<?')
            .get(key, work.user_message_id, latest.ordinal);
        if (!anchor) throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
        // An invitation without a user message is anchored to the preceding assistant reply.
        if (speaker) return anchor;
        const preceding = this.db.prepare(`SELECT id FROM messages WHERE conversation_id=? AND deleted=0 AND ordinal<?
            AND (?=0 OR coalesce(json_extract(history_metadata_json,'$.missingReplyNotice'),0)=0) ORDER BY ordinal DESC LIMIT 1`)
            .get(key, latest.ordinal, Number(Boolean(parse(work.frozen_config_json).answerOriginal)));
        if (anchor.role !== 'user' || preceding?.id !== anchor.id) throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
        return anchor;
    }

    settleRegeneration(topic, principal, requestId, target) {
        return this.command(principal, requestId, { key: topic.key, op: 'send', input: { regenerateReply: target } },
            () => ({ redoSettled: true }));
    }

    admit(topic, principal, requestId, input, prepare, allowDiscussion = false) {
        const command={key:topic.key,op:'send',input};
        if (this.pendingRecovery.has(null) || this.pendingRecovery.has(topic.key)) {
            const prior=this.replay(principal,requestId,command);
            if (prior) return prior;
            throw failure('WORK_PERSISTENCE_PENDING');
        }
        return this.command(principal, requestId, command, () => {
            this.ensureConversation(topic);
            if (this.db.prepare("SELECT 1 FROM works WHERE conversation_id=? AND pending_final_json IS NOT NULL").get(topic.key))
                throw failure('WORK_PERSISTENCE_PENDING');
            if (this.db.prepare(`SELECT 1 FROM works WHERE conversation_id=?
                AND status IN ('queued','running','waiting_approval','cancelling')
                AND json_type(frozen_config_json,'$.regenerateReply')='object'`).get(topic.key)) {
                throw failure('CORE_REGENERATION_IN_PROGRESS');
            }
            // Do not queue a replacement behind a cancellation whose effect
            // still needs review. A later release must not activate it.
            const cancelling=this.db.prepare("SELECT id FROM works WHERE conversation_id=? AND status='cancelling'").all(topic.key);
            if (cancelling.some(work=>this.hasEffects(work.id,true))) throw failure('WORK_REVIEW_REQUIRED');
            const blocked = this.db.prepare(`SELECT 1 FROM works b WHERE b.conversation_id=? AND b.status='review_required'
                AND NOT (?='jsostudio:coordination' AND (${isolatedStudioResponseReview}))`).get(topic.key,principal);
            if (blocked && (!allowDiscussion || topic.ownerType!=='agent' ||
                !/^(desktop|mobile):/.test(principal))) throw failure('WORK_REVIEW_REQUIRED');
            if (this.db.prepare('SELECT count(*) AS n FROM works WHERE principal=? AND created_at>?').get(principal, Date.now() - 60000).n >= 20) {
                throw failure('SUBMISSION_RATE_LIMIT', 429);
            }
            const { attachments, config, link, recovery, desktopReferences, senderName, senderRole, historyMetadata, externalSource, sourceMessageId } = prepare();
            if (Object.hasOwn(config,'reviewDiscussion') || Object.hasOwn(config,'answerOriginal')) throw failure('INVALID_CORE_SUBMISSION',400);
            if (blocked && (config.game || config.group || config.sponsoredByWorkId || config.regenerateReply ||
                externalSource || sourceMessageId || desktopReferences?.length || attachments?.length))
                throw failure('WORK_REVIEW_REQUIRED');
            const frozen = blocked ? {reviewDiscussion:1,model:config.model} : {...config};
            if (!blocked) frozen.toolBindings = this.captureToolBindings?.(principal,
                topic.ownerType === 'agent' ? topic.ownerId : null, frozen);
            const group = topic.ownerType === 'group';
            const ordinal = group ? this.nextGroupOrdinal(topic.key) : null;
            if (input.redo && !config.regenerateReply) {
                const { id, revision } = input.redo;
                const target = this.db.prepare('SELECT * FROM messages WHERE id=? AND conversation_id=? AND deleted=0').get(id, topic.key);
                if (!target) throw failure('MESSAGE_NOT_FOUND', 404);
                if (target.role !== 'assistant' || this.message(target).agentId !== input.inviteAgentId) throw failure('GROUP_REDO_SPEAKER_MISMATCH');
                this.applyMessageMutation(topic.key, id, { revision, delete: true });
            }
            const regeneration = config.regenerateReply;
            if (regeneration) this.requireIdleCompaction(topic.key);
            const invitation = Boolean(input.inviteAgentId);
            const retry = regeneration && !group && this.unanswered(topic.key,regeneration,principal);
            if (retry) {
                frozen.answerOriginal=true;
                if (retry.textOnly) frozen.reviewDiscussion=1;
            }
            const anchor = retry ? retry.source : regeneration ? this.regenerationAnchor(topic.key, regeneration) : invitation && this.db.prepare(`SELECT id FROM messages
                WHERE conversation_id=? AND deleted=0 ORDER BY role='user' DESC,ordinal DESC LIMIT 1`).get(topic.key);
            // A signed follow-up references an existing message. Never synthesize
            // another user utterance or insert the result beside an old reply.
            if (sourceMessageId !== undefined && (group || invitation || regeneration ||
                !principal.startsWith('r3:') || !this.db.prepare(
                    "SELECT 1 FROM messages WHERE id=? AND conversation_id=? AND role='user' AND deleted=0")
                    .get(sourceMessageId,topic.key))) throw failure('INVALID_FOLLOWUP_SOURCE');
            // Only the in-process authority can supply an activity actor.
            // An ordinary submission cannot opt into message-free Work.
            const personal=topic.actor?.kind==='activity';
            if(personal || config.activity || principal.startsWith('r3:activity:')){
                if(!personal || !config.activity || principal!=='r3:activity:'+config.activity ||
                    topic.actor.principal!==principal || topic.ownerId!==config.owner || !config.privateResult ||
                    !topic.key.startsWith('private_') || input.event!==requestId || group || invitation ||
                    sourceMessageId!==undefined || externalSource || regeneration || config.game)
                    throw failure('INVALID_ACTIVITY_SOURCE');
            }
            const existingUser = personal || invitation || Boolean(regeneration) || sourceMessageId !== undefined;
            const userId = existingUser ? sourceMessageId ?? anchor?.id ?? null : randomUUID();
            const workId = randomUUID();
            const seq = existingUser ? this.head(topic.key) : this.insertMessage({
                id: userId, key: topic.key, role: senderRole || 'user', content: input.text,
                attachments, desktopReferences, senderName, after: ordinal,
                historyMetadata: group ? { groupId: topic.ownerId, topicId: topic.topicId, isGroupMessage: true, ...historyMetadata } : historyMetadata
            });
            if (!existingUser) link?.(userId);
            this.db.prepare(`INSERT INTO works
                (id,conversation_id,principal,request_id,status,admitted_seq,user_message_id,frozen_config_json,created_at,group_ordinal,external_source_json)
                VALUES(?,?,?,?,'queued',?,?,?,?,?,?)`).run(workId, topic.key, principal, requestId, seq, userId, json(frozen), Date.now(), ordinal, externalSource ? json(externalSource) : null);
            return { workId, messageId: userId, seq, ...(recovery && { recovery }) };
        });
    }

    work(id) { return this.db.prepare('SELECT * FROM works WHERE id=?').get(id); }

    message(row, includeAttachmentText = false) {
        const attachments = parse(row.attachments_json);
        if (!includeAttachmentText) {
            for (const attachment of attachments) delete attachment.extractedText;
        }
        const refs = row.desktop_refs_json && parse(row.desktop_refs_json);
        const metadata = row.history_metadata_json && parse(row.history_metadata_json);
        const { agentId, groupId, topicId, isGroupMessage, finishReason, gameEvent, gameEventId, externalSpeaker } = metadata || {};
        const desktopReferences = includeAttachmentText ? refs : refs?.map(({ sourceId, ...reference }) => reference);
        return { agentId, groupId, topicId, isGroupMessage, finishReason,
            ...(includeAttachmentText && metadata?.inheritedOrigins && (metadata.inheritedFrom || row.checkpoint_json) &&
                { inheritedOrigins: metadata.inheritedOrigins }),
            ...(metadata?.inheritedFrom && { isInherited: true, sourceMessageId: metadata.inheritedFrom.messageId,
                inheritedFrom: metadata.inheritedFrom }),
            ...(metadata?.missingReplyNotice === true && {missingReplyNotice:true}), ...(externalSpeaker && { externalSpeaker }), ...(gameEvent && { gameEvent, gameEventId }), id: row.id, role: row.role, content: row.content, timestamp: row.created_at,
            ordinal: row.ordinal, ...(row.sender_name && { name: row.sender_name }), ...(desktopReferences && { desktopReferences }), ...(row.checkpoint_json && { contextCompaction: parse(row.checkpoint_json) }), ...(row.source_work_id && { sourceWorkId: row.source_work_id }), revision: row.rev, attachments };
    }

    history(work) {
        return this.db.prepare(`SELECT m.* FROM messages m WHERE conversation_id=? AND deleted=0 AND (
            created_seq<=? OR source_work_id IN (
                SELECT id FROM works WHERE conversation_id=? AND admitted_seq<=?
            )) ORDER BY ordinal`).all(work.conversation_id, work.admitted_seq, work.conversation_id, work.admitted_seq)
            .map(row => this.message(row, true));
    }

    // Only the outbound model view changes. An interrupted user's input is still
    // visible in chat, searchable by the owner and available to an explicit redo.
    modelHistory(key, work, { resumeResults = false } = {}) {
        const history = work ? this.history(work) : this.compactionHistory(key);
        // Completed FC turns keep only the final answer. Preserve evidence of a
        // read in the same caller's model view, without replaying a tool frame,
        // its arguments or its output. Edited messages lose the association.
        if (resumeResults && work && /^(desktop|mobile):/.test(work.principal) && work.group_ordinal == null) {
            const reads = new Map(this.db.prepare(`SELECT w.reply_message_id, w.id FROM works w
                JOIN messages u ON u.id=w.user_message_id AND u.conversation_id=w.conversation_id
                WHERE w.conversation_id=? AND w.principal=? AND w.admitted_seq<?
                AND w.status='completed' AND w.group_ordinal IS NULL AND w.external_source_json IS NULL
                AND u.role='user' AND u.deleted=0 AND u.rev=1 AND u.created_seq=w.admitted_seq
                AND EXISTS (SELECT 1 FROM work_invocations i WHERE i.work_id=w.id
                    AND i.status='returned' AND i.effect_evidence=1 AND i.error_code='TOOL_READ_RETURNED')`)
                .all(key,work.principal,work.admitted_seq).map(r => [r.reply_message_id,r.id]));
            for (const m of history) {
                if (m.role === 'assistant' && m.revision === 1 && m.sourceWorkId && reads.get(m.id) === m.sourceWorkId)
                    m.content += '\n[该轮有已完成的只读工具调用，原始回执已省略。]';
            }
        }
        const closed = new Map(), inputs = new Map();
        // A regeneration or follow-up reuses a user ID. Only the original admission
        // created that row, and a later completed answer restores its context.
        const interrupted = this.db.prepare(`SELECT w.id,w.user_message_id,w.status,w.principal
            FROM works w JOIN messages m ON m.id=w.user_message_id AND m.created_seq=w.admitted_seq
            WHERE w.conversation_id=? AND w.admitted_seq<=? AND w.group_ordinal IS NULL
            AND (w.principal GLOB 'desktop:*' OR w.principal GLOB 'mobile:*')
            AND w.status IN ('failed','cancelled','review_required','review_released')
            AND w.pending_final_json IS NULL`).all(key, work?.admitted_seq ?? Number.MAX_SAFE_INTEGER);
        if (!interrupted.length) return history;
        for (const row of interrupted) {
            row.messages = [];
            closed.set(row.id, row);
            inputs.set(row.user_message_id, row);
        }
        for (const row of this.db.prepare(`SELECT user_message_id FROM works
            WHERE conversation_id=? AND admitted_seq<=? AND status='completed'
            AND (principal GLOB 'desktop:*' OR principal GLOB 'mobile:*')`).iterate(
                key, work?.admitted_seq ?? Number.MAX_SAFE_INTEGER)) {
            inputs.delete(row.user_message_id);
        }
        // Keep the original position in the native history window. The original
        // and its steering form one historical note, never two active commands.
        for (const message of history) {
            if (message.role !== 'user' || message.contextCompaction) continue;
            const source = inputs.get(message.id) || closed.get(message.sourceWorkId);
            if (source) source.messages.push(message);
        }
        // Only the immediately preceding request can contribute result text.
        // Older history and compaction keep progress, never the tool body.
        const previous = resumeResults && work && history.findLast(m => m.role === 'user' &&
            !m.sourceWorkId && !m.contextCompaction && m.id !== work.user_message_id);
        const { interruptedTurn } = require('./workRecovery');
        return history.flatMap(m => {
            if (m.role !== 'user' || m.contextCompaction || m.id === work?.user_message_id) return [m];
            const source = inputs.get(m.id);
            if (source) return [interruptedTurn(this, source, source.messages, work?.principal, previous === m ? work : null)];
            return closed.has(m.sourceWorkId) ? [] : [m];
        });
    }

    requireIdleCompaction(key) {
        if (this.db.prepare(`SELECT 1 FROM works WHERE conversation_id=?
            AND status IN ('queued','running','waiting_approval','cancelling','review_required')`).get(key)) {
            throw failure('WORK_SAFE_BOUNDARY_PENDING');
        }
    }

    compactionHistory(key) {
        return this.db.prepare('SELECT * FROM messages WHERE conversation_id=? AND deleted=0 ORDER BY ordinal')
            .all(key).map(row => this.message(row, true));
    }

    cdsHistory(key) {
        return this.db.prepare(`SELECT id, role, content, created_at AS timestamp, sender_name, history_metadata_json
            FROM messages WHERE conversation_id=? AND deleted=0
            AND json_extract(history_metadata_json,'$.inheritedFrom') IS NULL ORDER BY ordinal`).all(key)
            .map(({ id, role, content, timestamp, sender_name, history_metadata_json }) => {
                const agentId = history_metadata_json && parse(history_metadata_json).agentId;
                return { id, role, content, timestamp, ...(sender_name && { name: sender_name }), ...(agentId && { agentId }) };
            });
    }

    // Reuse the exact effective rows already selected for compression. Keep
    // only whole, one-way event references, newest first within the byte budget.
    // A previous checkpoint contributes its own proof, never a parent lookup.
    checkpointOrigins(key, history, budget = branchBytes - 2) {
        const { originHash } = require('../modules/requestExecutionContext');
        const refs = new Set();
        for (let i = history.length - 1; i >= 0; i--) {
            const m = history[i];
            const origins = m.inheritedOrigins || (m.contextCompaction || m.inheritedFrom ? [] :
                [originHash({topic:key}, m.role, m.role === 'assistant' ? m.sourceWorkId : m.id)]);
            for (let j = origins.length - 1; j >= 0; j--) {
                const ref = origins[j];
                if (!ref || refs.has(ref)) continue;
                // The caller already accounted for the empty JSON array.
                budget -= Buffer.byteLength(json(ref)) + (refs.size ? 1 : 0);
                if (budget < 0) return [...refs].reverse();
                refs.add(ref);
            }
        }
        return [...refs].reverse();
    }

    copyTopicPrefix(sourceKey, key, nativeTopic, { messageId, revision }, copyAttachments) {
        // Same transaction as the definition, attachment links and creation receipt.
        // Bound the source read as well as the retained tail. Never split a message
        // or silently jump over a missing, live or oversized anchor.
        const anchor = this.db.prepare('SELECT ordinal,rev FROM messages WHERE conversation_id=? AND id=? AND deleted=0')
            .get(sourceKey, messageId);
        if (!anchor) throw failure('MESSAGE_NOT_FOUND', 404);
        if (anchor.rev !== revision) throw failure('MESSAGE_REVISION_CONFLICT');
        const { effectiveContextHistory, isContextCheckpoint } = require('@vcp/native-history-window');
        const { compactionPrefix } = require(require('node:path').resolve(
            require.resolve('@vcp/native-history-window'), '../../contextCompactionState.js'));
        const rows = this.db.prepare(`SELECT * FROM messages WHERE conversation_id=? AND deleted=0
            AND ordinal<=? ORDER BY ordinal DESC LIMIT ?`).all(sourceKey, anchor.ordinal, branchRows + 1);
        const recent = rows.slice(0, branchRows).reverse().map(row => this.message(row, true));
        const effective = effectiveContextHistory(compactionPrefix(recent, messageId));
        const { requiresDesktopContext } = require('../Plugin/NativeSync/mobile/effectiveContext');
        if (effective.at(-1)?.id !== messageId) throw failure('CORE_BRANCH_SOURCE_NOT_PORTABLE');
        const selected = [];
        let bytes = 2; // JSON array delimiters
        for (const message of effective.reverse()) {
            // Preserve the original tail and checkpoint before spending spare
            // bytes on coverage. Older checkpoints only have the bounded prefix.
            const checkpoint = isContextCheckpoint(message);
            const evidence = checkpoint && !message.inheritedOrigins
                ? recent.slice(0, recent.indexOf(message)) : [message];
            const id = randomUUID();
            const inheritedFrom = {key:sourceKey, messageId:message.id, revision:message.revision};
            // Budget the child's attribution too. Its eventual ordinal is assigned
            // at insertion, so reserve a full safe integer for it.
            const projected = {...message, id, ordinal:Number.MAX_SAFE_INTEGER, sourceWorkId:undefined,
                ...(message.topicId && { topicId:nativeTopic }), isInherited:true,
                sourceMessageId:message.id, inheritedFrom, inheritedOrigins:[]};
            const base = (selected.length ? 1 : 0) + Math.max(Buffer.byteLength(json(projected)),
                Buffer.byteLength(json({...message,inheritedOrigins:[]})));
            const inheritedOrigins = this.checkpointOrigins(sourceKey, evidence,
                checkpoint ? branchBytes - bytes - base : branchBytes);
            const size = base + Buffer.byteLength(json(inheritedOrigins)) - 2;
            if (bytes + size > branchBytes) {
                if (!selected.length) throw failure('CORE_BRANCH_SOURCE_TOO_LARGE');
                break;
            }
            if (requiresDesktopContext([message]) || message.missingReplyNotice || message.gameEvent ||
                message.content.includes('{{VCP_ASYNC_RESULT::')) throw failure('CORE_BRANCH_SOURCE_NOT_PORTABLE');
            bytes += size;
            selected.push({message,id,inheritedFrom,inheritedOrigins});
        }
        selected.reverse();
        for (const {message:m,id,inheritedFrom,inheritedOrigins} of selected) {
            const checkpoint = isContextCheckpoint(m) ? m.contextCompaction : null;
            // No source Work, sponsor, pending command, or executable reference
            // belongs to the child. Preserve only attribution and bound media.
            this.insertMessage({ id, key, role: m.role, content: m.content, attachments: m.attachments,
                senderName: m.name, createdAt: m.timestamp, checkpoint, historyMetadata: {
                    agentId: m.agentId, groupId: m.groupId, isGroupMessage: m.isGroupMessage,
                    ...(m.topicId && { topicId: nativeTopic }),
                    inheritedOrigins, inheritedFrom
                } });
            if (m.attachments.length) copyAttachments(m.id, id, m.attachments);
        }
        const first = selected[0].message;
        return { sourceKey, messageId, revision, sourceSeq: this.head(sourceKey),
            startMessageId: first.id, count: selected.length, bounded: rows.length > selected.length,
            ...(isContextCheckpoint(first) && { checkpointId: first.id }) };
    }

    snapshot(key, before, limit) {
        return this.db.prepare('SELECT * FROM messages WHERE conversation_id=? AND deleted=0 AND ordinal<? ORDER BY ordinal DESC LIMIT ?')
            .all(key, before, limit).map(row => this.message(row)).reverse();
    }

    changes(key, after, limit) {
        const events = this.db.prepare(`SELECT c.seq, c.message_id AS messageId, c.action, c.rev AS change_rev, m.*
            FROM change_log c JOIN messages m ON m.id=c.message_id
            WHERE c.conversation_id=? AND c.seq>? ORDER BY c.seq LIMIT ?`).all(key, after, limit);
        return events.map(row => ({
            seq: row.seq, messageId: row.messageId, action: row.action, revision: row.change_rev,
            ...(row.last_change_seq === row.seq && { message: row.deleted ? null : this.message(row) })
        }));
    }

    head(key) {
        return this.db.prepare('SELECT coalesce(max(seq),0) AS seq FROM change_log WHERE conversation_id=?').get(key).seq;
    }

    mutateMessage(key, principal, requestId, id, input) {
        return this.command(principal, requestId, { key, id, op: 'message', input },
            () => this.applyMessageMutation(key, id, input));
    }

    applyMessageMutation(key, id, input, finishingRegeneration = false) {
        const row = this.db.prepare('SELECT * FROM messages WHERE id=? AND conversation_id=? AND deleted=0').get(id, key);
        if (!row) throw failure('MESSAGE_NOT_FOUND', 404);
        if (row.rev !== input.revision) throw failure('MESSAGE_REVISION_CONFLICT');
        if (row.checkpoint_json) throw failure('CORE_CHECKPOINT_IMMUTABLE');
        if (this.db.prepare(`SELECT 1 FROM works
            WHERE (user_message_id=? OR id=? OR (?=0 AND conversation_id=? AND json_extract(frozen_config_json,'$.regenerateReply.id')=?))
            AND status IN ('queued','running','waiting_approval','cancelling')`).get(id, row.source_work_id || '', Number(finishingRegeneration), key, id)) {
            throw failure('MESSAGE_IN_ACTIVE_WORK');
        }
        const rev = row.rev + 1;
        const seq = this.appendChange(key, id, input.delete ? 'delete' : 'upsert', rev);
        this.db.prepare('UPDATE messages SET content=?, deleted=?, rev=?, last_change_seq=? WHERE id=?')
            .run(input.delete ? row.content : input.text, Number(input.delete), rev, seq, id);
        return { id, revision: rev, seq };
    }

    control(key, principal, requestId, id, action, evidenceVersion, tasks, signedRelease) {
        const input = {key,id,action,...(action==='release' && {evidenceVersion:evidenceVersion??null})};
        return this.command(principal, requestId, input, () => {
            const work = this.work(id);
            if (!work || work.conversation_id !== key) throw failure('WORK_NOT_FOUND', 404);
            if (work.principal !== principal) throw failure('WORK_CONTROL_FORBIDDEN', 403);
            if (action === 'cancel' && active.has(work.status)) {
                if (work.pending_final_json || this.pendingRecovery.has(null) || this.pendingRecovery.has(key))
                    throw failure('WORK_PERSISTENCE_PENDING');
                return work.status==='queued' ? this.finishCancellation(id) : this.setState(id,'cancelling');
            }
            if (action === 'release' && work.status === 'review_required') {
                if (work.pending_final_json || this.pendingRecovery.has(null) || this.pendingRecovery.has(key))
                    throw failure('WORK_PERSISTENCE_PENDING');
                // Same transaction as the transition and command receipt. Idempotent
                // repeats of a successful command return before rechecking live facts.
                if (typeof evidenceVersion!=='string'||!/^[a-f0-9]{64}$/.test(evidenceVersion))
                    throw failure('WORK_REVIEW_VERSION_REQUIRED',400);
                if (require('./workRecovery').reviewVersion(this,work,undefined,tasks)!==evidenceVersion)
                    throw failure('WORK_REVIEW_STALE',409);
                const released = this.setState(id, 'review_released', work.error_code);
                const explained = this.reviewNotice?.(id, evidenceVersion);
                return { ...released, ...(signedRelease && principal.startsWith('r3:') && {signedRelease}),
                    ...(explained === false && { releaseNoticeDeferred:true }),
                    evidenceVersion, actorType:principal.split(':')[0], reviewedAt:Date.now() };
            }
            return { workId: id, status: work.status };
        });
    }

    steer(key, principal, requestId, id, text) {
        return this.command(principal, requestId, { key, id, action: 'steer', text }, () => {
            const work = this.work(id);
            if (!work || work.conversation_id !== key) throw failure('WORK_NOT_FOUND', 404);
            const config = parse(work.frozen_config_json);
            // Cross-device steering is valid for ordinary turns. A signed
            // background goal can only be revised through its own authority.
            if (work.principal.startsWith('r3:')) throw failure('WORK_CONTROL_FORBIDDEN',403);
            if (config.reviewDiscussion) throw failure('WORK_REVIEW_REQUIRED');
            if (this.pendingRecovery.has(null) || this.pendingRecovery.has(key)) throw failure('WORK_PERSISTENCE_PENDING');
            if (active.has(work.status) && config.regenerateReply) {
                throw failure('CORE_REGENERATION_STEERING_FORBIDDEN');
            }
            if (!['queued', 'running', 'waiting_approval'].includes(work.status) || work.pending_final_json) {
                throw failure('WORK_STEERING_WINDOW_CLOSED');
            }
            if (config.game || !work.user_message_id) throw failure('WORK_STEERING_WINDOW_CLOSED');
            if (work.steering_count >= 8) throw failure('WORK_STEERING_LIMIT', 429);
            const { ordinal } = this.db.prepare('SELECT ordinal FROM messages WHERE id=?').get(work.user_message_id);
            const messageId = randomUUID();
            // Group replies occupy integer speaker slots. Insert steering
            // before the current speaker without shifting committed messages.
            const position = work.group_ordinal === null
                ? ordinal + work.steering_count + 1
                : work.group_ordinal + work.group_step + (work.steering_count + 1) / 16;
            const seq = this.insertMessage({ id: messageId, key, content: text, role: 'user',
                after: position, sourceWorkId: id });
            this.db.prepare('UPDATE works SET steering_count=steering_count+1 WHERE id=?').run(id);
            return { workId: id, messageId, seq };
        });
    }

    steeringReceipt(key, principal, requestId, workId) {
        const record = this.commandReceipt(principal, requestId);
        if (!record) return null;
        const result = parse(record.result_json);
        if (result.workId !== workId || typeof result.messageId !== 'string' || !Number.isSafeInteger(result.seq)) return null;
        // Steering creates a user message sourced from this Work in the same
        // transaction. Ordinary admission and other commands don't have that link.
        const message = this.db.prepare(`SELECT 1 FROM messages
            WHERE id=? AND conversation_id=? AND source_work_id=? AND created_seq=? AND role='user'`)
            .get(result.messageId, key, workId, result.seq);
        return message ? { requestId, workId, messageId: result.messageId, seq: result.seq } : null;
    }

    setState(id, status, errorCode = null) {
        this.db.prepare('UPDATE works SET status=?, error_code=? WHERE id=?').run(status, errorCode, id);
        return { workId: id, status, errorCode };
    }

    // The cancellation intent stops further execution. It does not settle
    // an already dispatched effect. Only a proven independent handoff can
    // leave the parent cancellation domain without a review.
    finishCancellation(id) {
        return this.finishIncomplete(id,'WORK_CANCELLED_AFTER_TOOL',{cancelled:true});
    }

    hasEffects(id,excludeHandoffs=false) {
        const calls=this.db.prepare('SELECT id,status,effect_evidence FROM work_invocations WHERE work_id=?').all(id);
        return calls.some(call=>{
            // Versioned evidence is written only by the host settlement bridge.
            // Historical plugin errors and matching error strings are insufficient.
            if (call.effect_evidence === 1 &&
                ['returned','error'].includes(call.status)) return false;
            return !excludeHandoffs || call.status!=='returned' || !this.independentHandoff?.(id,call.id);
        });
    }

    finishIncomplete(id,code,{cancelled=false,stagingFailed=false}={}) {
        if (this.unresolved(id)) return this.review(id,'TOOL_EXECUTION_UNCONFIRMED');
        if (this.hasEffects(id,cancelled)) {
            return this.review(id,stagingFailed?'CORE_FINAL_NOT_STORED':code);
        }
        return cancelled ? this.setState(id,'cancelled') : this.setState(id,'failed',code);
    }

    unresolved(id) {
        return this.db.prepare("SELECT 1 FROM work_invocations WHERE work_id=? AND status IN ('dispatched','unknown')").get(id);
    }

    review(id, code) {
        // A private assent has no tools, public reply or signed responsibility
        // to release. Use the existing lost text-response outcome. The dispatch
        // and Work stay unknown to the proposal, preventing any resubmission.
        const lostDecision=this.db.prepare(`SELECT 1 FROM works w WHERE id=?
            AND status='running' AND dispatched=1 AND principal GLOB 'r3:assent:*'
            AND group_ordinal IS NULL AND reply_message_id IS NULL AND pending_final_json IS NULL
            AND json_extract(frozen_config_json,'$.phase')='assent'
            AND json_extract(frozen_config_json,'$.privateResult')=1
            AND json_extract(frozen_config_json,'$.assent.request.operationId')=request_id
            AND NOT EXISTS (SELECT 1 FROM work_invocations WHERE work_id=w.id)`).get(id);
        if(lostDecision)return this.setState(id,'failed','EXECUTION_UNCONFIRMED');
        this.db.prepare("UPDATE work_invocations SET status='unknown' WHERE work_id=? AND status='dispatched'").run(id);
        const held = this.setState(id, 'review_required', code);
        this.reviewNotice?.(id);
        return held;
    }

    // Called only inside the original settlement transaction. A public notice
    // is not an execution verdict and never releases an unknown tool outcome.
    publishMissingReply(id, authorize, signed, diagnostic) {
        const work = this.work(id);
        const deadline = signed?.issue.category === 'local_grant_deadline';
        const preDispatchNotice = deadline || signed?.issue.category === 'local_context_budget';
        if (!this.db.isTransaction || !work || work.conversation_id.startsWith('side_') || (!work.dispatched && !preDispatchNotice) || work.reply_message_id ||
            work.pending_final_json || !['review_required', 'failed', ...(deadline ? ['cancelled'] : [])].includes(work.status) || work.group_ordinal !== null ||
            work.external_source_json || work.external_delivery_json) return;
        // R1.1 owns the review notice and its replay protection.
        if (!signed && work.status === 'review_required' && this.reviewNotice) return;
        const config = parse(work.frozen_config_json);
        const daily = !signed && config.replyRecovery === 'daily-receipt-notice-v1';
        if (daily && this.unresolved(id)) return;
        if (signed ? !work.principal.startsWith('r3:') || !config.privateResult || config.r3ProviderReceipt !== 1
            : !/^(desktop|mobile):/.test(work.principal) || (!daily && config.replyRecovery !== 'receipt-notice-v1') ||
                config.privateResult || config.game || config.regenerateReply || config.sponsoredByWorkId) return;
        if (!authorize(work)) return;
        const user = this.db.prepare("SELECT ordinal FROM messages WHERE id=? AND conversation_id=? AND role='user' AND deleted=0")
            .get(work.user_message_id, work.conversation_id);
        if (!user) return;
        // An accepted child already has a native outcome path. Do not turn
        // active delegation into a final notice or poll it from here. A
        // signed deadline is an explicit stop; its notice claims no outcome.
        if (daily && this.db.prepare('SELECT 1 FROM core_aa_tasks WHERE work_id=?').get(id)) return;
        if (!signed?.scopeEnded && this.db.prepare(`SELECT 1 FROM core_aa_tasks WHERE work_id=?
            AND state IN ('accepted','waiting','running','cancelling')`).get(id)) return;
        const replyId = 'reply_' + id;
        if (this.db.prepare('SELECT 1 FROM messages WHERE id=?').get(replyId)) return;
        let content;
        if (daily) {
            // Only the categorical Core receipt ledger; don't load plugin output
            // or infer success from a returned effect.
            const receipts = this.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').all(id);
            // No new reply is inferred for ownership handoffs, an unavailable
            // transport, or any other tool-free turn with no positive evidence.
            const { bodyGap, describeReply } = require('./replyNoticeDiagnostics');
            if (!receipts.length && !bodyGap(diagnostic)) return;
            const returned = receipts.filter(row => row.status === 'returned').length;
            const details = returned
                ? `收到 ${returned} 条原工具回执。仅凭回执不能确认业务是否办成。`
                : receipts.length ? '有原工具调用记录，但没有返回回执。' : '没有可核实的执行结果。';
            content = '这次没有收到可确认的最终答复。' + (diagnostic?.hostToolLimit ? '工具轮数已达上限。' : '') + describeReply(diagnostic) + details + '我不会自动重做。';
        } else {
            const receipts = require('./workRecovery').readEvidence(this, id);
            const returned = receipts.filter(row => row.state === 'returned').length;
            const details = returned
                ? `收到 ${returned} 条原工具回执。${receipts.length > returned ? '还有调用结果待核对。' : ''}仅凭回执不能确认业务是否办成。`
                : receipts.length ? '还没有可确认的工具回执，操作结果未知。' : '没有可核实的执行结果。';
            content = signed
                ? require('../modules/providerFailure').explain(signed.issue) +
                    (signed.unknown ? '原操作结果仍待核对。'
                     : signed.applied ? '已确认这次有一笔整组写入，但尚未完成交付。'
                     : details) + '我不会自动重做。'
                : '这次没有收到可确认的最终答复。' + details + '我不会自动重做。';
        }
        const seq = this.insertMessage({ id: replyId, key: work.conversation_id, role:'assistant',
            content, ...(signed ? {} : {after: user.ordinal + 1023}), sourceWorkId: id,
            historyMetadata: { missingReplyNotice: true } });
        const saved = this.db.prepare(`UPDATE works SET reply_message_id=? WHERE id=? AND status=?
            AND reply_message_id IS NULL AND pending_final_json IS NULL`).run(replyId, id, work.status);
        if (saved.changes !== 1) throw failure('WORK_FINAL_FENCED');
        return { workId:id, status:work.status, errorCode:work.error_code, replyId, seq };
    }

    providerIssue(work) {
        return this.replay(work.principal, 'provider_failure_' + work.id, { work: work.id, source: work.user_message_id });
    }

    recordProviderIssue(work, issue) {
        if (parse(work.frozen_config_json).r3ProviderReceipt !== 1 || !work.principal.startsWith('r3:')) return;
        const record=()=>{
            const prior=this.providerIssue(work);
            if(prior)return prior;
            this.db.prepare('INSERT INTO idempotency_receipts VALUES(?,?,?,?)').run(
                work.principal,'provider_failure_'+work.id,digest({work:work.id,source:work.user_message_id}),json(issue));
            return issue;
        };
        return this.db.isTransaction ? record() : this.transaction(record);
    }

    saveFinal(work, content) {
        if(work.principal.startsWith('r3:activity:')){
            // Final staging is already durable. Reject any payload other than
            // the canonical receipt produced by the private turn.
            const {choice,at,next}=parse(content);
            if(!['quiet','done','rest','invalid'].includes(choice)||!Number.isSafeInteger(at)||
                (choice==='rest'?(!Number.isSafeInteger(next)||next<=at):next!==undefined)||
                content!==json({choice,at,next}))throw failure('INVALID_ACTIVITY_RESULT');
        }
        const result = this.db.prepare(`UPDATE works SET pending_final_json=? WHERE id=? AND status='running' AND dispatched=1
            AND pending_final_json IS NULL AND group_step=?`).run(json({
                id: work.id, principal: work.principal, key: work.conversation_id, requestId: work.request_id,
                userId: work.user_message_id, content, ...(work.group_ordinal !== null && { step: work.group_step })
            }), work.id, work.group_step ?? 0);
        if (result.changes !== 1) throw failure('WORK_FINAL_FENCED');
    }

    // An intermediate result is a private Core receipt, not conversation
    // history. Only an authenticated follow-up can request this output mode.
    privateOutput(work) {
        if(!work || work.status!=='completed' || !work.principal.startsWith('r3:') ||
            !parse(work.frozen_config_json).privateResult) throw failure('PRIVATE_RESULT_NOT_READY');
        const result=this.replay(work.principal,'output_'+work.id,
            {work:work.id,request:work.request_id,topic:work.conversation_id});
        if(!result || result.hash!==digest(result.content))throw failure('PRIVATE_RESULT_UNCONFIRMED');
        return result;
    }

    publishResult({principal,topic,workId,reviewId,output,verdict,content,operation},authorize) {
        const input={topic,workId,reviewId,output,verdict,contentHash:digest(content)};
        return this.command(principal,operation,input,()=>{
            const work=this.work(workId), review=this.work(reviewId);
            if (!work || !review || workId===reviewId || work.principal!==principal ||
                review.principal!==principal || work.conversation_id!==topic || review.conversation_id!==topic ||
                work.reply_message_id || review.reply_message_id || this.privateOutput(work).hash!==output ||
                this.privateOutput(review).hash!==verdict || !content?.trim()) throw failure('PUBLICATION_MISMATCH');
            authorize();
            const replyId='reply_'+workId, at=Date.now();
            const seq=this.insertMessage({id:replyId,key:topic,role:'assistant',content,sourceWorkId:workId,createdAt:at});
            const saved=this.db.prepare("UPDATE works SET reply_message_id=? WHERE id=? AND status='completed' AND reply_message_id IS NULL")
                .run(replyId,workId);
            if(saved.changes!==1)throw failure('PUBLICATION_MISMATCH');
            return {workId,reviewId,replyId,seq,contentHash:input.contentHash,at};
        });
    }

    finish(id) {
        const work = this.work(id);
        const final = work?.pending_final_json && parse(work.pending_final_json);
        const config = work && parse(work.frozen_config_json);
        if (!final || work.status !== 'running' || !work.dispatched || this.unresolved(id) ||
            final.id !== id || final.principal !== work.principal || final.key !== work.conversation_id ||
            final.requestId !== work.request_id || final.userId !== work.user_message_id ||
            (config.game ? final.content !== null : typeof final.content !== 'string' || !final.content.trim())) {
            throw failure('WORK_FINAL_UNSETTLED');
        }
        const user = this.db.prepare("SELECT ordinal FROM messages WHERE id=? AND conversation_id=? AND deleted=0")
            .get(work.user_message_id, work.conversation_id);
        const personal=config.activity && work.principal==='r3:activity:'+config.activity &&
            work.conversation_id.startsWith('private_') && config.privateResult===true &&
            work.user_message_id===null && work.group_ordinal===null;
        if (!user && !personal && !(work.user_message_id === null && work.group_ordinal !== null && config.inviteAgentId)) {
            throw failure('WORK_FINAL_UNSETTLED');
        }
        if (config.regenerateReply) {
            const { id: targetId, revision, expectedTail } = config.regenerateReply;
            if (expectedTail && this.head(work.conversation_id) !== work.admitted_seq) {
                this.db.prepare('UPDATE works SET pending_final_json=NULL WHERE id=?').run(id);
                return this.finishIncomplete(id, 'CORE_REGENERATION_HISTORY_CHANGED');
            }
            if (config.answerOriginal) {
                const retry=this.unanswered(work.conversation_id,config.regenerateReply,work.principal);
                if (retry?.source.id!==work.user_message_id) throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
            } else {
                const anchor = this.regenerationAnchor(work.conversation_id, config.regenerateReply);
                if ((anchor?.id ?? null) !== work.user_message_id) throw failure('CORE_REGENERATION_SOURCE_REQUIRED');
                this.applyMessageMutation(work.conversation_id, targetId, { revision, delete: true }, true);
                for (const row of expectedTail || []) {
                    this.applyMessageMutation(work.conversation_id, row.id, { revision: row.revision, delete: true }, true);
                }
            }
        }
        if (work.group_ordinal !== null) {
            const plan = work.group_plan_json && parse(work.group_plan_json);
            const member = config.agents?.find(agent => agent.id === plan?.[work.group_step]);
            if (!member || final.step !== work.group_step) throw failure('WORK_FINAL_UNSETTLED');
            if (config.game) {
                const { game, ...settledConfig } = config;
                this.db.prepare(`UPDATE works SET status='completed',pending_final_json=NULL,
                    frozen_config_json=?,group_step=group_step+1,dispatched=0 WHERE id=?`)
                    .run(json({ ...settledConfig, game: { matchId: game.matchId, decisionId: game.decisionId, revision: game.revision } }), id);
                return { workId: id, seq: this.head(work.conversation_id), status: 'completed' };
            }
            const replyId = 'reply_' + id + '_' + work.group_step;
            const seq = this.insertMessage({ id: replyId, key: work.conversation_id, role: 'assistant',
                content: final.content, after: work.group_ordinal + work.group_step + 1, sourceWorkId: id,
                senderName: member.name || member.id, historyMetadata: {
                    agentId: member.id, groupId: config.groupId, topicId: config.topicId, isGroupMessage: true
                }
            });
            const status = work.group_step + 1 === plan.length ? 'completed' : 'running';
            this.db.prepare(`UPDATE works SET status=?,reply_message_id=?,pending_final_json=NULL,error_code=NULL,
                group_step=group_step+1,dispatched=0 WHERE id=?`).run(status, replyId, id);
            return { workId: id, replyId, seq, status, step: work.group_step, speaker: member.id };
        }
        if(config.privateResult===true && work.principal.startsWith('r3:')){
            const target={work:id,request:work.request_id,topic:work.conversation_id};
            const output={content:final.content,hash:digest(final.content)};
            this.db.prepare('INSERT INTO idempotency_receipts VALUES(?,?,?,?)')
                .run(work.principal,'output_'+id,digest(target),json(output));
            this.db.prepare("UPDATE works SET status='completed',pending_final_json=NULL,error_code=NULL WHERE id=?").run(id);
            return {workId:id,status:'completed'};
        }
        // Regeneration creates a new Work-bound reply; the old row retains its ordinal.
        const after = config.regenerateReply || work.principal.startsWith('r3:') ? undefined : user.ordinal + 1023;
        const replyId = 'reply_' + id;
        const seq = this.insertMessage({ id: replyId, key: work.conversation_id, role: 'assistant',
            content: final.content, after, sourceWorkId: id });
        this.db.prepare("UPDATE works SET status='completed', reply_message_id=?, pending_final_json=NULL, error_code=NULL WHERE id=?")
            .run(replyId, id);
        return { workId: id, replyId, seq, status: 'completed' };
    }

    // A loss of authority can occur between staging a private draft and
    // archiving it. Keep the exact sealed bytes in the original Core ledger.
    // No message, successful Work or new dispatch can result from this receipt.
    preserveFencedDraft(work) {
        if (!work.pending_final_json || !work.dispatched || work.reply_message_id) return;
        const config = parse(work.frozen_config_json);
        if (work.principal.startsWith('r3:') ? config.privateResult !== true :
            !require('./workRecovery').removedDeviceDraft(this, work, config)) return;
        const draft = parse(work.pending_final_json);
        if (draft.id !== work.id || draft.principal !== work.principal || draft.key !== work.conversation_id ||
            draft.requestId !== work.request_id || draft.userId !== work.user_message_id ||
            typeof draft.content !== 'string' || !draft.content.trim()) return;
        const input = { work:work.id, request:work.request_id, topic:work.conversation_id, hash:digest(work.pending_final_json) };
        this.command(work.principal, 'fenced_draft_'+work.id, input, () => {
            const result = this.db.prepare('UPDATE works SET pending_final_json=NULL WHERE id=? AND pending_final_json=?')
                .run(work.id, work.pending_final_json);
            if (result.changes !== 1) throw failure('WORK_FINAL_FENCED');
            return { staged:work.pending_final_json };
        }, { nested:true });
    }

    recover(isValid, onFinal, shouldRecover = () => true, onInterrupted, onMissingReply) {
        const reviews = [];
        const candidates = `status IN ('queued','running','waiting_approval','cancelling') OR
            (status='review_required' AND pending_final_json IS NOT NULL AND
             (principal GLOB 'r3:*' OR principal GLOB 'desktop:*' OR principal GLOB 'mobile:*'))`;
        if (!this.db.prepare('SELECT 1 FROM works WHERE '+candidates+' LIMIT 1').get()) return reviews;
        this.transaction(() => {
            for (const work of this.db.prepare('SELECT * FROM works WHERE '+candidates+' ORDER BY admitted_seq,rowid').all()) {
                if (!shouldRecover(work)) continue;
                if (work.status === 'cancelling') {
                    onInterrupted?.(work);
                    this.finishCancellation(work.id);
                    continue;
                }
                const valid = isValid(work);
                if (valid === false) this.preserveFencedDraft(work);
                if (work.status === 'review_required') continue;
                if (work.status==='running' && work.dispatched && !work.pending_final_json &&
                    work.principal.startsWith('r3:') && parse(work.frozen_config_json).r3ProviderReceipt===1)
                    this.recordProviderIssue(work,require('../modules/providerFailure').interrupted());
                if (valid === undefined) {
                    if (!work.pending_final_json && (this.unresolved(work.id) || work.dispatched)) {
                        this.review(work.id, 'EXECUTION_UNCONFIRMED');
                    } else if (work.status === 'running' || work.status === 'waiting_approval') {
                        if (!work.pending_final_json) this.setState(work.id, 'queued');
                    }
                    continue;
                }
                if (valid && work.error_code==='UPSTREAM_RATE_WAIT' && require('./workRecovery').pendingRefusal(this,work)) {
                    this.setState(work.id,'queued',work.error_code);
                    continue;
                }
                if (valid && work.status === 'running' && work.pending_final_json) {
                    try {
                        const result = this.finish(work.id);
                        if (result.status === 'running') this.setState(work.id, 'queued');
                        else if (result.status === 'completed' && !parse(work.frozen_config_json).game) onFinal?.(work, parse(work.pending_final_json).content);
                        continue;
                    }
                    catch (error) { if (error.code !== 'WORK_FINAL_UNSETTLED') throw error; }
                }
                if (work.dispatched || !valid || this.hasEffects(work.id)) onInterrupted?.(work);
                if (valid && work.dispatched && !work.pending_final_json && work.group_ordinal === null &&
                    /^(desktop|mobile):/.test(work.principal) && !this.hasEffects(work.id)) {
                    this.setState(work.id, 'failed', 'EXECUTION_UNCONFIRMED');
                    if (work.status === 'running') onMissingReply?.(work.id);
                } else if (this.unresolved(work.id) || work.dispatched || this.hasEffects(work.id)) {
                    this.review(work.id, 'EXECUTION_UNCONFIRMED');
                    if (valid) {
                        if (work.status === 'running' && !work.pending_final_json) onMissingReply?.(work.id);
                        reviews.push(work.id);
                    }
                } else if (!valid) {
                    this.finishCancellation(work.id);
                } else {
                    this.setState(work.id, 'queued');
                }
            }
        });
        return reviews;
    }
}

module.exports = { CoreStore, failure, isolatedStudioResponseReview };
