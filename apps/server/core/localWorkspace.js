'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { failure } = require('./store');
const { stable } = require('../Plugin/NativeSync/sync/protocol');
const { ExecutionConfiguration } = require('./executionConfiguration');
const { TavernAuthoring } = require('./tavernAuthoring');
const actor = Object.freeze({ kind: 'desktop', principal: 'desktop:personal', sourceId: 'personal', deviceId: 'personal' });
const localId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const localTopicKey = (ownerType, ownerId, topicId) => 'local_' +
    createHash('sha256').update(JSON.stringify([ownerType, ownerId, topicId])).digest('hex');
const signature = value => createHash('sha256').update(stable(value)).digest('hex');

// Native topic creation uses Unix milliseconds. Do not mistake legacy
// placeholders, seconds, invalid/future values, or an import time for creation.
const knownCreatedAt = (value, now) =>
    Number.isSafeInteger(value) && value >= 1_000_000_000_000 && value <= now ? value : null;
function nativeTopicCreatedAt(topicId, now) {
    // Matches the actual native Date.now() + randomUUID() writer. Default,
    // request-derived and UUID-only group topics carry no recoverable time.
    const match = /^topic_(\d{13})_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.exec(topicId);
    return match ? knownCreatedAt(Number(match[1]), now) : null;
}

class LocalWorkspace {
    constructor(store, workspace, agentManager) {
        const { db } = store;
        this.db = db;
        this.workspace = workspace;
        this.actor = actor;
        this.store = store;
        this.grants = new Set([workspace]);
        this.delegationAgents = require('../Plugin/NativeSync/sync/sharedControlledText').allowedAgents(process.env.VCP_CORE_DELEGATION_AGENTS);
        const imageModels = JSON.parse(process.env.VCP_CORE_IMAGE_MODELS || '[]');
        if (!Array.isArray(imageModels) || imageModels.some(model => typeof model !== 'string')) throw failure('INVALID_CORE_IMAGE_MODELS');
        this.imageModels = imageModels;
        this.configValidator = new ExecutionConfiguration(agentManager || require('../modules/agentManager'));
        db.exec(`CREATE TABLE IF NOT EXISTS core_topics (
            id TEXT PRIMARY KEY, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, native_topic TEXT NOT NULL,
            configuration TEXT NOT NULL, hash TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER,
            UNIQUE(owner_type, owner_id, native_topic)
        )`);
        const columns = db.prepare('PRAGMA table_info(core_topics)').all();
        if (!columns.some(column => column.name === 'deleted')) db.exec('ALTER TABLE core_topics ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
        if (!columns.some(column => column.name === 'origin_source')) db.exec("ALTER TABLE core_topics ADD COLUMN origin_source TEXT NOT NULL DEFAULT 'personal'");
        if (!columns.some(column => column.name === 'created_at')) {
            // Schema and backfill are one transaction. Never change hashes,
            // versions, tombstones or use the time of migration as creation.
            store.transaction(() => {
                db.exec('ALTER TABLE core_topics ADD COLUMN created_at INTEGER');
                const now = Date.now();
                const update = db.prepare('UPDATE core_topics SET created_at=? WHERE id=?');
                for (const row of db.prepare('SELECT id,native_topic FROM core_topics').all()) {
                    const createdAt = nativeTopicCreatedAt(row.native_topic, now);
                    if (createdAt !== null) update.run(createdAt, row.id);
                }
            });
        }
        db.exec(`CREATE TABLE IF NOT EXISTS core_owners (
            owner_type TEXT NOT NULL, id TEXT NOT NULL, configuration TEXT, version INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(owner_type,id)
        )`);
        db.prepare("INSERT OR IGNORE INTO core_metadata VALUES('authority','local')").run();
        db.prepare("INSERT OR IGNORE INTO core_metadata VALUES('local_workspace',?)").run(workspace);
        this.ruleAuthoring = new TavernAuthoring(this);
    }

    authorize(subject, workspace, permission = 'read') {
        if (workspace !== this.workspace) throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        if (subject === actor) return;
        if (!this.remote) throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        this.remote.live(subject?.principal || '', permission);
    }

    async define(key, body, supportsGroup, subject = actor, reauthorize = () => {}) {
        const { ownerType, ownerId, topicId, name, config } = body || {};
        if (!['agent', 'group'].includes(ownerType) || !localId(ownerId) || !localId(topicId) ||
            key !== localTopicKey(ownerType, ownerId, topicId) ||
            typeof name !== 'string' || !name.trim() || name.length > 200) throw failure('INVALID_CORE_TOPIC', 400);
        if (ownerType === 'group' && !supportsGroup(config?.group)) throw failure('CORE_GROUP_MODE_NOT_MIGRATED');
        const value = await this.configValidator.normalize({ ownerType, imageModels: this.imageModels }, config);
        reauthorize();
        if (this.ownerRecord(ownerType, ownerId)?.deleted) throw failure('CORE_OWNER_DELETED', 404);
        const previous = this.db.prepare('SELECT * FROM core_topics WHERE id=?').get(key);
        if (previous?.deleted) throw failure('CORE_CONVERSATION_DELETED', 404);
        const ruleState = this.ruleAuthoring.state();
        if (previous) this.ruleAuthoring.assertProjection(ruleState, previous);
        const acceptedRules = this.ruleAuthoring.effective(ownerType, ownerId);
        if (acceptedRules !== null) value.tavernRules = acceptedRules;
        const def = { name, config: value };
        const hash = signature(def);
        if (subject !== actor && previous?.hash !== hash && (body.version ?? 0) !== (previous?.version ?? 0)) {
            throw failure('CORE_DEFINITION_CHANGED');
        }
        const now = Date.now();
        const createdAt = knownCreatedAt(body.createdAt, now) ?? nativeTopicCreatedAt(topicId, now);
        // Creation metadata is immutable even when the definition is edited.
        // An unknown historical creation time is not a license to invent one.
        this.db.prepare(`INSERT INTO core_topics (id,owner_type,owner_id,native_topic,configuration,hash,version,origin_source,created_at) VALUES(?,?,?,?,?,?,1,?,?)
            ON CONFLICT(id) DO UPDATE SET configuration=excluded.configuration, hash=excluded.hash, version=version+1
            WHERE core_topics.hash<>excluded.hash`).run(key, ownerType, ownerId, topicId, JSON.stringify(def), hash, subject.sourceId, createdAt);
        return { id: key, version: this.row(this.workspace, key).version };
    }

    // A rule edit is a configuration operation, not a history read or a
    // replacement of the owner's prompt, model, policy or creation metadata.
    // Every topic is checked before the single transaction is committed.
    replaceTopicRules(body, reauthorize, historyDeleted) {
        if (!body || Object.keys(body).some(key => key !== 'updates') ||
            !Array.isArray(body.updates) || !body.updates.length ||
            body.updates.length > 128 || Buffer.byteLength(JSON.stringify(body)) > 1024 * 1024) {
            throw failure('INVALID_CORE_RULE_PROJECTION', 400);
        }
        const seen = new Set();
        const updates = body.updates.map(update => {
            if (!update || Object.keys(update).sort().join(',') !== 'key,tavernRules,version' ||
                typeof update.key !== 'string' || !/^local_[a-f0-9]{64}$/.test(update.key) ||
                seen.has(update.key) || !Number.isSafeInteger(update.version) || update.version < 1 ||
                !Array.isArray(update.tavernRules)) throw failure('INVALID_CORE_RULE_PROJECTION', 400);
            seen.add(update.key);
            const rules = this.validateProjectedRules(update.tavernRules);
            return { ...update, tavernRules: rules };
        });
        return this.store.transaction(() => {
            reauthorize();
            if (this.ruleAuthoring.state()) throw failure('CORE_RULE_AUTHORING_REQUIRED');
            return this.writeProjectedRules(updates, historyDeleted);
        });
    }

    validateProjectedRules(value) {
        const rules = this.configValidator.rules(value);
        const identities = new Set();
        for (const rule of rules) {
            const identity = JSON.stringify([rule.source, rule.id]);
            if (typeof rule.id !== 'string' || !rule.id || rule.id.length > 200 ||
                !['official', 'user'].includes(rule.source) ||
                !['global', 'agent', 'group'].includes(rule.scope) ||
                typeof rule.enabled !== 'boolean' || identities.has(identity)) {
                throw failure('INVALID_CORE_RULE_PROJECTION', 400);
            }
            identities.add(identity);
        }
        return rules;
    }

    writeProjectedRules(updates, historyDeleted) {
        if (!this.db.isTransaction) throw failure('CORE_RULE_TRANSACTION_REQUIRED');
        const plan = updates.map(update => {
            const row = this.row(this.workspace, update.key);
            if (historyDeleted?.get(row.id)) throw failure('CORE_CONVERSATION_DELETED', 404);
            if (row.version !== update.version) throw failure('CORE_DEFINITION_CHANGED');
            const definition = this.definition(row);
            const next = { ...definition, config: { ...definition.config, tavernRules: update.tavernRules } };
            return { row, next, hash: signature(next) };
        });
        const publish = this.db.prepare('UPDATE core_topics SET configuration=?,hash=?,version=version+1 WHERE id=? AND version=?');
        return { topics: plan.map(({ row, next, hash }) => {
            if (row.hash === hash) return { key: row.id, version: row.version };
            if (publish.run(JSON.stringify(next), hash, row.id, row.version).changes !== 1) {
                throw failure('CORE_DEFINITION_CHANGED');
            }
            return { key: row.id, version: row.version + 1 };
        }) };
    }

    row(workspace, key) {
        if (workspace !== this.workspace) throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        const result = this.db.prepare('SELECT * FROM core_topics WHERE id=?').get(key);
        if (!result || result.deleted || this.ownerRecord(result.owner_type, result.owner_id)?.deleted) throw failure('CORE_TOPIC_NOT_FOUND', 404);
        return { ...result, space_id: workspace, kind: 'topic', parent_id: result.owner_id, topic_id: key, origin_source: result.origin_source };
    }

    topic(subject, workspace, key, permission) {
        this.authorize(subject, workspace, permission);
        return this.row(workspace, key);
    }

    definition(row) { return JSON.parse(row.configuration); }
    configuration(topic) {
        const row = this.row(topic.workspace, topic.key);
        const config = this.definition(row).config;
        this.ruleAuthoring.assertProjection(this.ruleAuthoring.state(), row);
        if (row.owner_type === 'agent') return this.agentConfiguration(row.owner_id, config);
        return { ...config, agents: config.agents.map(member => {
            const stored = this.ownerRecord('agent', member.id);
            return stored?.deleted ? { id: member.id, unavailable: true } : this.agentConfiguration(member.id, member);
        }) };
    }

    ownerRecord(kind, id) {
        return this.db.prepare('SELECT * FROM core_owners WHERE owner_type=? AND id=?').get(kind, id);
    }

    agentConfiguration(id, config) {
        const row = this.ownerRecord('agent', id);
        if (!row || row.deleted) return config;
        const { unavailable, agentAlias, promptTemplate, ...value } = config;
        return { ...value, ...JSON.parse(row.configuration) };
    }

    createMobileAgent(subject, requestId, input, config) {
        return this.store.command(subject.principal, requestId, { op: 'createAgent', ...input }, () => {
            const agentId = 'mobile_' + randomUUID();
            const topicId = 'default';
            const key = localTopicKey('agent', agentId, topicId);
            const { tavernRules, executionPolicy, ...agent } = config;
            const inherited = this.ruleAuthoring.effective('agent', agentId);
            const definition = { name: '主要对话', config: inherited === null ? config : { ...config, tavernRules: inherited } };
            this.db.prepare("INSERT INTO core_owners (owner_type,id,configuration,version) VALUES('agent',?,?,1)")
                .run(agentId, JSON.stringify(agent));
            this.db.prepare(`INSERT INTO core_topics (id,owner_type,owner_id,native_topic,configuration,hash,version,origin_source,created_at)
                VALUES(?,'agent',?,?,?,?,1,?,?)`)
                .run(key, agentId, topicId, JSON.stringify(definition), signature(definition), subject.sourceId, Date.now());
            this.store.ensureConversation({ workspace: this.workspace, key, ownerId: agentId });
            return { agentId, topicId, key };
        });
    }

    async defineAgent(id, body, reauthorize) {
        if (!localId(id)) throw failure('INVALID_CORE_OWNER', 400);
        const config = await this.configValidator.normalize({ ownerType: 'agent', imageModels: this.imageModels }, body?.config);
        const { tavernRules, executionPolicy, ...agent } = config;
        reauthorize();
        const prior = this.ownerRecord('agent', id);
        if (prior?.deleted) throw failure('CORE_OWNER_DELETED', 404);
        if (prior && signature(agent) === signature(JSON.parse(prior.configuration))) return { id, version: prior.version };
        if ((body.version ?? 0) !== (prior?.version ?? 0)) throw failure('CORE_DEFINITION_CHANGED');
        this.db.prepare(`INSERT INTO core_owners (owner_type,id,configuration,version) VALUES('agent',?,?,1)
            ON CONFLICT(owner_type,id) DO UPDATE SET configuration=excluded.configuration,version=version+1`).run(id, JSON.stringify(agent));
        return { id, version: this.ownerRecord('agent', id).version };
    }

    remove(kind, id, key, subject, requestId, assertIdle) {
        if (!['agent','group'].includes(kind) || !localId(id)) throw failure('INVALID_CORE_OWNER', 400);
        return this.store.command(subject.principal, requestId, { op: 'removeDefinition', kind, id, key }, () => {
            const rows = this.topicRows(kind, id);
            if (key && !rows.some(row => row.id === key)) throw failure('CORE_TOPIC_NOT_FOUND', 404);
            const selected = key ? rows.filter(row => row.id === key) : rows;
            for (const row of selected) assertIdle(row.id);
            for (const row of selected) {
                this.db.prepare('UPDATE core_topics SET deleted=1,version=version+1 WHERE id=?').run(row.id);
            }
            if (!key) this.db.prepare(`INSERT INTO core_owners (owner_type,id,version,deleted) VALUES(?,?,1,1)
                ON CONFLICT(owner_type,id) DO UPDATE SET deleted=1,version=version+1 WHERE deleted=0`).run(kind, id);
            return { success: true, removed: selected.map(row => ({ id: row.id, topicId: row.native_topic })) };
        });
    }

    allTopicRows() {
        return this.db.prepare('SELECT id FROM core_topics WHERE deleted=0 ORDER BY id').all().map(({ id }) => this.row(this.workspace, id));
    }

    desktopDirectory(historyDeleted, canConfigure) {
        const displayConfig = config => canConfigure ? config : {
            name: config.name, model: config.model, ...(config.group && {
                group: { name: config.group.name, mode: config.group.mode, members: config.group.members }
            })
        };
        const topics = this.allTopicRows().filter(row => !historyDeleted?.get(row.id)).map(row => ({
            key: row.id, ownerType: row.owner_type, ownerId: row.owner_id, topicId: row.native_topic,
            name: this.definition(row).name, createdAt: row.created_at,
            config: displayConfig(this.configuration({ workspace: this.workspace, key: row.id })), version: row.version
        }));
        const agents = this.db.prepare("SELECT id,configuration,version FROM core_owners WHERE owner_type='agent' AND deleted=0 ORDER BY id")
            .all().map(row => ({ id: row.id, config: displayConfig(JSON.parse(row.configuration)), version: row.version }));
        return { topics, agents };
    }

    mobileDirectory(_subject, execute, historyDeleted) {
        const topics = this.allTopicRows().filter(row => !historyDeleted?.get(row.id)).map(row => {
            const def = this.definition(row), config = this.configuration({ workspace: this.workspace, key: row.id });
            const available = execute && config.group?.mode !== 'game';
            return {
                key: row.id, ownerType: row.owner_type, ownerId: row.owner_id, topicId: row.native_topic,
                topicName: def.name, createdAt: row.created_at, agentName: config.name, model: config.model, groupMode: config.group?.mode,
                sharedSpaceId: this.workspace, coreSingle: true, configVersion: row.version, historyReady: true, attachmentsEnabled: true,
                executable: available, unavailableReason: available ? null : 'SHARED_EXECUTION_PERMISSION_REQUIRED',
                messageCount: this.db.prepare('SELECT count(*) n FROM messages WHERE conversation_id=? AND deleted=0').get(row.id).n
            };
        }).filter(topic => topic.groupMode !== 'game');
        const agents = [...new Map(topics.map(topic => [JSON.stringify([topic.ownerType, topic.ownerId]), {
            id: topic.ownerId, ownerType: topic.ownerType, name: topic.agentName, model: topic.model
        }])).values()];
        return { topics, agents };
    }
    freeze(row) { return { hash: row.hash }; }
    groupMode(row) { return this.definition(row).config.group?.mode; }
    resourceBinding(topic) {
        const row = this.row(topic.workspace, topic.key);
        return [{ itemId: row.owner_id, topicId: row.native_topic }];
    }

    topicRows(ownerType, ownerId) {
        return this.db.prepare('SELECT id FROM core_topics WHERE owner_type=? AND owner_id=? AND deleted=0 ORDER BY id')
            .all(ownerType, ownerId).map(({ id }) => this.row(this.workspace, id));
    }

    describe(row) {
        return { id: row.id, kind: 'topic', parentId: row.owner_id,
            coreGroup: row.owner_type === 'group', topic: { ownerType: row.owner_type }, config: { name: this.definition(row).name } };
    }

    findAgent(query, historyDeleted) {
        return this.findAgents(query, historyDeleted)[0] ?? null;
    }

    findAgents(query, historyDeleted) {
        const matches = [];
        const ids = this.db.prepare(`SELECT id FROM core_owners WHERE owner_type='agent' AND deleted=0
            UNION SELECT owner_id FROM core_topics WHERE owner_type='agent' AND deleted=0 ORDER BY 1`).all();
        for (const { id } of ids) {
            const owner = this.ownerRecord('agent', id);
            if (owner?.deleted) continue;
            const topics = this.topicRows('agent', id).filter(row => !historyDeleted?.get(row.id));
            const name = owner ? JSON.parse(owner.configuration).name : topics[0] && this.definition(topics[0]).config.name;
            if (!name || id !== query && !name.includes(query)) continue;
            matches.push({ name, uuid: id, topics: topics.map(row => ({ id: row.id, name: this.definition(row).name })) });
        }
        return matches;
    }

    resolveSponsor(source, sourceName, args) {
        if (typeof args.topic_id !== 'string' || !args.topic_id.trim() ||
            typeof args.message !== 'string' || !args.message.trim() || args.message.length > 12000 ||
            Buffer.byteLength(stable(args)) > 500 * 1024) throw failure('INVALID_TOPIC_SPONSOR_MESSAGE', 400);
        if (args.mode !== undefined || ![undefined,false,'false'].includes(args.flowlock)) throw failure('INVALID_TOPIC_SPONSOR_OPERATION', 400);
        const origin = this.row(this.workspace, source.key);
        if (args.source_topic_id !== undefined && ![origin.id, origin.native_topic].includes(args.source_topic_id) ||
            args.sender_id !== undefined && args.sender_id !== origin.owner_id ||
            args.sender_name !== undefined && args.sender_name !== sourceName) throw failure('TOPIC_SPONSOR_SOURCE_CHANGED', 403);
        const matches = this.db.prepare(`SELECT id FROM core_topics WHERE owner_type='agent' AND deleted=0 AND
            (id=? OR native_topic=?) ORDER BY id`).all(args.topic_id, args.topic_id).map(({ id }) => this.row(this.workspace, id));
        const filtered = matches.filter(row => [args.target_agent, args.maid].every(name =>
            name === undefined || [row.owner_id, this.definition(row).config.name].includes(name)));
        if (!filtered.length) throw failure('TOPIC_SPONSOR_TARGET_NOT_BOUND', 404);
        if (filtered.length !== 1) throw failure('TOPIC_SPONSOR_TARGET_AMBIGUOUS');
        if (filtered[0].id === origin.id) throw failure('TOPIC_SPONSOR_SELF_TARGET');
        return { target: filtered[0] };
    }

    directory(subject, { sharedSpaceId, after = '', limit }) {
        this.authorize(subject, sharedSpaceId);
        const rows = this.db.prepare('SELECT id FROM core_topics WHERE deleted=0 AND id>? ORDER BY id LIMIT ?').all(String(after), limit + 1);
        const page = rows.slice(0, limit);
        return { objects: page.map(({ id }) => this.describe(this.row(sharedSpaceId, id))),
            next: page.at(-1)?.id || after, hasMore: rows.length > limit };
    }
}

module.exports = { LocalWorkspace, localTopicKey };
