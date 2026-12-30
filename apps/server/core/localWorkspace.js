'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { failure } = require('./store');
const { stable } = require('../Plugin/NativeSync/sync/protocol');
const { ExecutionConfiguration } = require('./executionConfiguration');
const { TavernAuthoring } = require('./tavernAuthoring');
const actor = Object.freeze({ kind: 'desktop', principal: 'desktop:personal', sourceId: 'personal', deviceId: 'personal' });
const privateOrigin = source => /^(?:order|dws|jso-dingtalk):/.test(source || '');
const publicTopics = "origin_source NOT LIKE 'order:%' AND origin_source NOT LIKE 'dws:%' AND origin_source NOT LIKE 'jso-dingtalk:%'";
const localId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const { localTopicKey, SIDE_CHAT_CHILD_ID } = require('@vcp/native-history-window/topic-identity');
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
        this.configValidator = new ExecutionConfiguration(agentManager || require('../modules/agentManager'));
        db.exec(`CREATE TABLE IF NOT EXISTS core_topics (
            id TEXT PRIMARY KEY, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, native_topic TEXT NOT NULL,
            configuration TEXT NOT NULL, hash TEXT NOT NULL, version INTEGER NOT NULL, created_at INTEGER,
            UNIQUE(owner_type, owner_id, native_topic)
        )`);
        const columns = db.prepare('PRAGMA table_info(core_topics)').all();
        if (!columns.some(column => column.name === 'deleted')) db.exec('ALTER TABLE core_topics ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0');
        if (!columns.some(column => column.name === 'origin_source')) db.exec("ALTER TABLE core_topics ADD COLUMN origin_source TEXT NOT NULL DEFAULT 'personal'");
        // Snapshot provenance belongs to the child, not its replaceable definition.
        if (!columns.some(column => column.name === 'branch_json')) db.exec('ALTER TABLE core_topics ADD COLUMN branch_json TEXT');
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
        const bound=db.prepare('SELECT 1 FROM core_metadata WHERE key=?');
        if (!bound.get('authority')) db.prepare("INSERT OR IGNORE INTO core_metadata VALUES('authority','local')").run();
        if (!bound.get('local_workspace')) db.prepare("INSERT OR IGNORE INTO core_metadata VALUES('local_workspace',?)").run(workspace);
        this.ruleAuthoring = new TavernAuthoring(this);
    }

    authorize(subject, workspace, permission = 'read') {
        if (workspace !== this.workspace) throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        if (subject === actor) return;
        if (!this.remote) throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        this.remote.live(subject?.principal || '', permission);
    }

    rename(key, name, version) {
        if (typeof name !== 'string' || !name.trim() || name.length > 200 || !Number.isSafeInteger(version))
            throw failure('INVALID_CORE_TOPIC', 400);
        const row = this.row(this.workspace, key);
        if (privateOrigin(row.origin_source)) throw failure('CORE_TOPIC_NOT_FOUND', 404);
        const def = this.definition(row);
        if (def.name === name) return { id: key, version: row.version };
        def.name = name;
        if (!this.db.prepare('UPDATE core_topics SET configuration=?,hash=?,version=version+1 WHERE id=? AND version=? AND deleted=0')
            .run(JSON.stringify(def), signature(def), key, version).changes) throw failure('CORE_DEFINITION_CHANGED');
        return { id: key, version: version + 1 };
    }

    async define(key, body, supportsGroup, subject = actor, reauthorize = () => {}) {
        const { ownerType, ownerId, topicId, name, config } = body || {};
        if (!['agent', 'group'].includes(ownerType) || !localId(ownerId) || !localId(topicId) ||
            key !== localTopicKey(ownerType, ownerId, topicId) ||
            typeof name !== 'string' || !name.trim() || name.length > 200) throw failure('INVALID_CORE_TOPIC', 400);
        if (ownerType==='agent' && SIDE_CHAT_CHILD_ID.test(topicId) &&
            !this.db.prepare('SELECT 1 FROM core_topics WHERE id=?').get(key))
            throw failure('LEGACY_SIDE_CHAT_LOCAL_ONLY',400);
        if (ownerType === 'group' && !supportsGroup(config?.group)) throw failure('CORE_GROUP_MODE_NOT_MIGRATED');
        const value = await this.configValidator.normalize({ ownerType }, config);
        reauthorize();
        if (this.ownerRecord(ownerType, ownerId)?.deleted) throw failure('CORE_OWNER_DELETED', 404);
        const previous = this.db.prepare('SELECT * FROM core_topics WHERE id=?').get(key);
        if (privateOrigin(previous?.origin_source)) throw failure('CORE_TOPIC_NOT_FOUND', 404);
        if (previous?.deleted) throw failure('CORE_CONVERSATION_DELETED', 404);
        const ruleState = this.ruleAuthoring.state();
        // Before initialization retain historical snapshots, never overwrite
        // them through an ordinary definition update. Once initialized the
        // shared document alone supplies effective rules.
        if (ruleState) delete value.tavernRules;
        else if (previous) value.tavernRules = this.definition(previous).config.tavernRules || [];
        else if (value.tavernRules.length) throw failure('CORE_RULE_AUTHORING_REQUIRED');
        const def = { name, config: value };
        const hash = signature(def);
        if (previous && ruleState) {
            // Old projected bytes are historical, not an independent
            // authority. An otherwise identical definition is a no-op.
            const prior = this.definition(previous);
            delete prior.config.tavernRules;
            if (signature(prior) === hash) return { id: key, version: previous.version };
        }
        if ((subject !== actor || body.version !== undefined) && previous?.hash !== hash && (body.version ?? 0) !== (previous?.version ?? 0)) {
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

    row(workspace, key) {
        if (workspace !== this.workspace) throw failure('CORE_WORKSPACE_FORBIDDEN', 403);
        const result = this.db.prepare('SELECT * FROM core_topics WHERE id=?').get(key);
        if (!result || result.deleted || this.ownerRecord(result.owner_type, result.owner_id)?.deleted) throw failure('CORE_TOPIC_NOT_FOUND', 404);
        return { ...result, space_id: workspace, kind: 'topic', parent_id: result.owner_id, topic_id: key, origin_source: result.origin_source };
    }

    topic(subject, workspace, key, permission) {
        const row = this.row(workspace, key);
        // CORE_DINGTALK_TOPIC_ISOLATION_V1: enforced even when DingTalk ingress is disabled.
        if (row.origin_source.startsWith('jso-dingtalk:') || subject?.kind === 'jsoDingTalk') {
            if (subject?.kind !== 'jsoDingTalk' || subject.principal !== row.origin_source ||
                subject.sourceId !== row.origin_source || !['read', 'execute'].includes(permission)) {
                throw failure('CORE_TOPIC_NOT_FOUND', 404);
            }
            return row;
        }
        // CORE_ORDER_TOPIC_ISOLATION_V1: enforced even when order ingress is disabled.
        if (row.origin_source.startsWith('order:')) {
            if (subject?.kind !== 'order' || subject.principal !== row.origin_source ||
                subject.sourceId !== row.origin_source || !['read','execute'].includes(permission)) {
                throw failure('CORE_TOPIC_NOT_FOUND', 404);
            }
            return row;
        }
        if (row.origin_source.startsWith('dws:') || subject?.kind === 'dws') {
            if (subject?.kind !== 'dws' || subject.sourceId !== row.origin_source ||
                !['read', 'execute'].includes(permission)) throw failure('CORE_TOPIC_NOT_FOUND', 404);
            return row;
        }
        this.authorize(subject, workspace, permission);
        return row;
    }

    definition(row) { return JSON.parse(row.configuration); }
    configuration(topic, ruleState = this.ruleAuthoring.state()) {
        const row = this.row(topic.workspace, topic.key);
        const config = this.definition(row).config;
        const value = row.owner_type === 'agent' ? this.agentConfiguration(row.owner_id, config)
            : { ...config, agents: config.agents.map(member => {
                const stored = this.ownerRecord('agent', member.id);
                return stored?.deleted ? { id: member.id, unavailable: true } : this.agentConfiguration(member.id, member);
            }) };
        if (/^(?:order|jso-dingtalk):/.test(row.origin_source)) return { ...value, tavernRules: [],
            executionPolicy: { enableVcpToolInjection: false, enableContextCompaction: false } };
        const rules = this.ruleAuthoring.effective(row.owner_type, row.owner_id, ruleState);
        if (rules === null) return value;
        const fc = !privateOrigin(row.origin_source) ? this.ruleAuthoring.fcFor(row.owner_type, row.owner_id, ruleState, row.id) : undefined;
        return { ...value, tavernRules: rules, ...(fc !== undefined && {
            executionPolicy: { ...value.executionPolicy, hostedNativeFc:fc }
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
            const { tavernRules, executionPolicy, ...agent } = config;
            this.db.prepare("INSERT INTO core_owners (owner_type,id,configuration,version) VALUES('agent',?,?,1)")
                .run(agentId, JSON.stringify(agent));
            const key = this.insertTopic(subject, 'agent', agentId, topicId, '主要对话', config, Date.now());
            return { agentId, topicId, key };
        });
    }

    insertTopic(subject, ownerType, ownerId, topicId, name, config, createdAt) {
        const key = localTopicKey(ownerType, ownerId, topicId);
        const definition = { name, config: { ...config } };
        if (this.ruleAuthoring.state()) delete definition.config.tavernRules;
        this.db.prepare(`INSERT INTO core_topics (id,owner_type,owner_id,native_topic,configuration,hash,version,origin_source,created_at)
            VALUES(?,?,?,?,?,?,1,?,?)`)
            .run(key, ownerType, ownerId, topicId, JSON.stringify(definition), signature(definition), subject.sourceId, createdAt);
        this.store.ensureConversation({ workspace: this.workspace, key, ownerId });
        return key;
    }

    createMobileTopic(subject, requestId, input, resolveSource, copyAttachments) {
        return this.store.command(subject.principal, requestId, { op: 'createTopic', ...input }, () => {
            const source = resolveSource();
            if (input.branchFrom && privateOrigin(source.origin_source)) throw failure('CORE_BRANCH_SOURCE_NOT_PORTABLE');
            const { owner_type: ownerType, owner_id: ownerId } = source;
            // Inherit the server-owned execution configuration and derive rules from the current authority.
            const config = { ...this.definition(source).config, tavernRules: [] };
            const createdAt = Date.now();
            const topicId = `topic_${createdAt}_${randomUUID()}`;
            const key = this.insertTopic(subject, ownerType, ownerId, topicId, input.name, config, createdAt);
            if (!input.branchFrom) return { key, topicId, ownerType, ownerId };
            const branch = this.store.copyTopicPrefix(source.id, key, topicId, input.branchFrom,
                (sourceId, targetId, files) => copyAttachments(sourceId, { key, ownerType, ownerId, topicId: key }, targetId, files));
            this.db.prepare('UPDATE core_topics SET branch_json=? WHERE id=?').run(JSON.stringify(branch), key);
            return { key, topicId, ownerType, ownerId, copiedMessages: branch.count, branch };
        });
    }

    async defineAgent(id, body, reauthorize) {
        if (!localId(id)) throw failure('INVALID_CORE_OWNER', 400);
        const config = await this.configValidator.normalize({ ownerType: 'agent' }, body?.config);
        const { tavernRules, executionPolicy, ...agent } = config;
        reauthorize();
        const prior = this.ownerRecord('agent', id);
        if (prior?.deleted) throw failure('CORE_OWNER_DELETED', 404);
        if (prior && signature(agent) === signature(JSON.parse(prior.configuration))) return { id, version: prior.version };
        if ((body.version ?? 0) !== (prior?.version ?? 0)) throw failure('CORE_DEFINITION_CHANGED');
        this.db.prepare(`INSERT INTO core_owners (owner_type,id,configuration,version) VALUES('agent',?,?,1)
            ON CONFLICT(owner_type,id) DO UPDATE SET configuration=excluded.configuration,version=version+1`).run(id, JSON.stringify(agent));
        // Only a committed model change can make an existing signed opening eligible again.
        if (prior && JSON.parse(prior.configuration).model !== agent.model) {
            this.onAgentModelChange?.(id, agent.model);
        }
        return { id, version: this.ownerRecord('agent', id).version };
    }

    remove(kind, id, key, subject, requestId, assertIdle) {
        if (!['agent','group'].includes(kind) || !localId(id)) throw failure('INVALID_CORE_OWNER', 400);
        return this.store.command(subject.principal, requestId, { op: 'removeDefinition', kind, id, key }, () => {
            // Single-topic controls must stay in the visible namespace. But an
            // Owner removal retires every child, so its busy fence must see all of them.
            const rows = key ? this.topicRows(kind, id) : this.#ownerTopicRows(kind, id, true);
            if (key && !rows.some(row => row.id === key)) throw failure('CORE_TOPIC_NOT_FOUND', 404);
            const selected = key ? rows.filter(row => row.id === key) : rows;
            for (const row of selected) assertIdle(row.id);
            for (const row of selected) {
                this.db.prepare('UPDATE core_topics SET deleted=1,version=version+1 WHERE id=?').run(row.id);
            }
            if (!key) this.db.prepare(`INSERT INTO core_owners (owner_type,id,version,deleted) VALUES(?,?,1,1)
                ON CONFLICT(owner_type,id) DO UPDATE SET deleted=1,version=version+1 WHERE deleted=0`).run(kind, id);
            return { success: true, removed: selected.filter(row => !privateOrigin(row.origin_source))
                .map(row => ({ id: row.id, topicId: row.native_topic })) };
        });
    }

    allTopicRows() {
        return this.db.prepare(`SELECT id FROM core_topics WHERE deleted=0 AND ${publicTopics} ORDER BY id`).all().map(({ id }) => this.row(this.workspace, id));
    }

    // Same visibility and order as desktopDirectory, without loading prompts or History.
    desktopTopicRevision(historyDeleted) {
        const rows = this.db.prepare(`SELECT id,version FROM core_topics WHERE deleted=0 AND ${publicTopics} ORDER BY id`).all();
        return signature(rows.filter(row => !historyDeleted?.get(row.id)).map(row => [row.id, row.version]));
    }

    // Observe committed message activity independently of configuration versions.
    // No prompt, deleted row, private source or full History enters this projection.
    desktopActivity(historyDeleted, since) {
        const rows = this.db.prepare(`SELECT id, (SELECT max(seq) FROM change_log WHERE conversation_id=t.id) AS head
            FROM core_topics t WHERE deleted=0 AND ${publicTopics} ORDER BY id`).all()
            .filter(row => !historyDeleted?.get(row.id));
        const revision = signature(rows.map(row => [row.id,row.head]));
        if (since === revision) return {revision, unchanged:true};
        const times = new Map(this.db.prepare(`SELECT conversation_id, max(created_at) AS at FROM messages
            WHERE conversation_id IN (SELECT value FROM json_each(?))
            AND deleted=0 AND role IN ('user','assistant') AND checkpoint_json IS NULL
            AND coalesce(json_extract(history_metadata_json,'$.missingReplyNotice'),0)=0
            GROUP BY conversation_id`).all(JSON.stringify(rows.map(row=>row.id))).map(row=>[row.conversation_id,row.at]));
        return {revision,times:rows.map(({id}) => {
            const at=times.get(id);
            return [id,at==null ? 0 : Math.max(1,at)];
        })};
    }

    desktopDirectory(historyDeleted, canConfigure) {
        const displayConfig = config => canConfigure ? config : {
            name: config.name, model: config.model, ...(config.group && {
                group: { name: config.group.name, mode: config.group.mode, members: config.group.members }
            })
        };
        const topics = this.allTopicRows().filter(row => !historyDeleted?.get(row.id)).map(row => {
            // The native rule provider reads its own document. Projecting a
            // full copy per topic makes cold starts grow with the rule catalog.
            const { tavernRules, ...config } = this.configuration({ workspace: this.workspace, key: row.id }, null);
            return {
                key: row.id, ownerType: row.owner_type, ownerId: row.owner_id, topicId: row.native_topic,
                ...(row.branch_json && { branch: JSON.parse(row.branch_json) }),
                name: this.definition(row).name, createdAt: row.created_at,
                config: displayConfig(config), version: row.version
            };
        });
        const agents = this.db.prepare("SELECT id,configuration,version FROM core_owners WHERE owner_type='agent' AND deleted=0 ORDER BY id")
            .all().map(row => ({ id: row.id, config: displayConfig(JSON.parse(row.configuration)), version: row.version }));
        return { topics, agents, topicRevision: signature(topics.map(row => [row.key, row.version])) };
    }

    mobileDirectory(_subject, execute, historyDeleted) {
        const ruleState = this.ruleAuthoring.state();
        const topics = this.allTopicRows().filter(row => !historyDeleted?.get(row.id)).map(row => {
            const def = this.definition(row), config = this.configuration({ workspace: this.workspace, key: row.id }, ruleState);
            const available = execute && config.group?.mode !== 'game';
            return {
                key: row.id, ownerType: row.owner_type, ownerId: row.owner_id, topicId: row.native_topic,
                ...(row.branch_json && { branch: JSON.parse(row.branch_json) }),
                topicName: def.name, createdAt: row.created_at, agentName: config.name, model: config.model, groupMode: config.group?.mode,
                ...(config.group && { members: config.group.members.map(id => {
                    const member = config.agents.find(agent => agent.id === id);
                    return { id, name: member?.name || id, unavailable: !member || member.unavailable === true };
                }) }),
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
        return this.#ownerTopicRows(ownerType, ownerId, false);
    }

    #ownerTopicRows(ownerType, ownerId, includeHidden) {
        return this.db.prepare(`SELECT id FROM core_topics WHERE owner_type=? AND owner_id=? AND deleted=0
            ${includeHidden ? '' : "AND " + publicTopics} ORDER BY id`)
            .all(ownerType, ownerId).map(({ id }) => this.row(this.workspace, id));
    }

    describe(row) {
        return { id: row.id, kind: 'topic', parentId: row.owner_id,
            coreGroup: row.owner_type === 'group', topic: { ownerType: row.owner_type }, config: { name: this.definition(row).name } };
    }

    findAgent(query, historyDeleted) {
        const matches = this.findAgents(query, historyDeleted);
        return matches.length === 1 ? matches[0] : null;
    }

    // Identity survives deletion and visibility changes. Only test existence
    // here; the caller must still authorize every returned topic.
    hasOwnerId(id, type = null) {
        return Boolean(this.db.prepare(`SELECT 1 FROM core_owners WHERE id=? AND (? IS NULL OR owner_type=?)
            UNION ALL SELECT 1 FROM core_topics WHERE owner_id=? AND (? IS NULL OR owner_type=?) LIMIT 1`)
            .get(id, type, type, id, type, type));
    }

    findAgents(query, historyDeleted) {
        const exactId = this.hasOwnerId(query, 'agent');
        const matches = [];
        const ids = this.db.prepare(`SELECT id FROM core_owners WHERE owner_type='agent' AND deleted=0
            UNION SELECT owner_id FROM core_topics WHERE owner_type='agent' AND deleted=0 ORDER BY 1`).all();
        for (const { id } of ids) {
            const owner = this.ownerRecord('agent', id);
            if (owner?.deleted) continue;
            const topics = this.topicRows('agent', id).filter(row => !historyDeleted?.get(row.id));
            const name = owner ? JSON.parse(owner.configuration).name : topics[0] && this.definition(topics[0]).config.name;
            if (!name || (exactId ? id !== query : !name.toLowerCase().includes(query.toLowerCase()))) continue;
            matches.push({ name, uuid: id, topics: topics.map(row => ({ id: row.id, topicId: row.native_topic, name: this.definition(row).name, createdAt: row.created_at })) });
        }
        const exact = matches.filter(agent => agent.name.toLowerCase() === query.toLowerCase());
        return exact.length ? exact : matches;
    }

    publicTopicMatches(id, args = {}) {
        // Formal addresses have one meaning even after deletion. For legacy
        // aliases, include tombstones and groups before deciding uniqueness.
        const formal = /^local_[0-9a-f]{64}$/.test(id);
        const matches = this.db.prepare(`SELECT id,owner_id,owner_type,configuration,deleted FROM core_topics WHERE ${publicTopics}
            AND ${formal ? 'id' : 'native_topic'}=?`).all(id);
        if (formal && (!matches.length || matches[0].deleted)) return [];
        if (formal && this.db.prepare(`SELECT 1 FROM core_topics WHERE native_topic=?
            AND deleted=0 AND ${publicTopics} LIMIT 1`).get(id)) throw failure('TOPIC_SPONSOR_TARGET_AMBIGUOUS');
        const selectors = [args.target_agent, args.maid, args.target_maid, args.group].filter(x => x !== undefined);
        if (args.group !== undefined && args.target_type !== undefined && args.target_type !== 'group')
            throw failure('TOPIC_SPONSOR_TARGET_NOT_BOUND', 404);
        const type = args.target_type ?? (args.group !== undefined ? 'group' : undefined);
        const scoped = matches.filter(row => (!type || type === row.owner_type) && selectors.every(name => {
            if (name === row.owner_id) return true;
            if (matches.length !== 1 || name !== this.definition(row).config.name) return false;
            if (row.owner_type !== 'agent') return true;
            return this.findAgent(name)?.uuid === row.owner_id;
        }));
        if (scoped.length > 1) throw failure('TOPIC_SPONSOR_TARGET_AMBIGUOUS');
        return scoped.filter(row => !row.deleted);
    }

    resolveSponsor(source, sourceName, args, senderId = source.ownerId) {
        if (typeof args.topic_id !== 'string' || !args.topic_id.trim() ||
            typeof args.message !== 'string' || !args.message.trim() || args.message.length > 12000 ||
            Buffer.byteLength(stable(args)) > 500 * 1024) throw failure('INVALID_TOPIC_SPONSOR_MESSAGE', 400);
        if (args.mode !== undefined || ![undefined,false,'false'].includes(args.flowlock)) throw failure('INVALID_TOPIC_SPONSOR_OPERATION', 400);
        const origin = this.row(this.workspace, source.key);
        if (args.source_topic_id !== undefined && ![origin.id, origin.native_topic].includes(args.source_topic_id) ||
            args.sender_id !== undefined && args.sender_id !== senderId ||
            args.sender_name !== undefined && args.sender_name !== sourceName) throw failure('TOPIC_SPONSOR_SOURCE_CHANGED', 403);
        if (args.group !== undefined || args.target_type !== undefined && args.target_type !== 'agent')
            throw failure('TOPIC_SPONSOR_TARGET_NOT_BOUND', 404);
        const [target] = this.publicTopicMatches(args.topic_id, args);
        if (!target || target.owner_type !== 'agent') throw failure('TOPIC_SPONSOR_TARGET_NOT_BOUND', 404);
        if (target.id === origin.id) throw failure('TOPIC_SPONSOR_SELF_TARGET');
        return { target: this.row(this.workspace, target.id) };
    }

    directory(subject, { sharedSpaceId, after = '', limit }) {
        this.authorize(subject, sharedSpaceId);
        const rows = this.db.prepare(`SELECT id FROM core_topics WHERE deleted=0 AND ${publicTopics} AND id>? ORDER BY id LIMIT ?`).all(String(after), limit + 1);
        const page = rows.slice(0, limit);
        return { objects: page.map(({ id }) => this.describe(this.row(sharedSpaceId, id))),
            next: page.at(-1)?.id || after, hasMore: rows.length > limit };
    }
}

module.exports = { LocalWorkspace, localTopicKey };
