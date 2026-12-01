'use strict';

const { failure } = require('./store');
const { stable } = require('../Plugin/NativeSync/sync/protocol');
const engine = require('@vcp/core-rules/tavern');
const KEY = 'tavern_rule_authoring_v1';
const LIMIT = 1024;
const MAX_BYTES = 16 * 1024 * 1024;
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const ownerId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const ownerType = value => ['agent', 'group'].includes(value);
const same = (a, b) => stable(a) === stable(b);
const invalid = () => failure('INVALID_CORE_RULE_AUTHORING', 400);
const exact = (value, keys) => record(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const keyOf = engine.ruleKey;
const overrideFor = (state, type, id) => state.overrides.find(row => row.type === type && row.id === id)?.rules || {};
const effective = (state, type, id) => engine.resolveRuleOverrides(state.store.rules, overrideFor(state, type, id))
    .map(({ globalEnabled, overrideEnabled, overrideKey, ...rule }) => rule);

// A single authoring fact in the existing Core database. Effective per-topic
// configuration is a derived snapshot, updated in the SAME transaction.
class TavernAuthoring {
    constructor(workspace) {
        this.workspace = workspace;
        this.db = workspace.db;
    }

    state() {
        const row = this.db.prepare('SELECT value FROM core_metadata WHERE key=?').get(KEY);
        if (!row) return null;
        try {
            const state = JSON.parse(row.value);
            if (!exact(state, ['version','revision','store','overrides']) ||
                state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 1 ||
                !exact(state.store, ['version','rules']) || state.store.version !== 3 ||
                !Array.isArray(state.store.rules) || !Array.isArray(state.overrides)) throw invalid();
            const keys = new Set(state.store.rules.map(keyOf));
            if (keys.size !== state.store.rules.length) throw invalid();
            const owners = new Set();
            for (const entry of state.overrides) {
                if (!exact(entry, ['type','id','rules']) || !ownerType(entry.type) || !ownerId(entry.id) ||
                    !record(entry.rules) || Object.entries(entry.rules).some(([key, value]) => !keys.has(key) || typeof value !== 'boolean')) throw invalid();
                const identity = entry.type + ':' + entry.id;
                if (owners.has(identity)) throw invalid();
                owners.add(identity);
            }
            return state;
        } catch { throw failure('CORE_RULE_AUTHORING_CORRUPT'); }
    }

    rows(historyDeleted) {
        return this.workspace.allTopicRows().filter(row => !historyDeleted?.get(row.id));
    }

    assertProjection(state, row) {
        if (state && !same(this.workspace.definition(row).config.tavernRules || [],
            effective(state, row.owner_type, row.owner_id))) {
            throw failure('CORE_RULE_PROJECTION_DIVERGED');
        }
    }

    snapshot(historyDeleted, canConfigure) {
        const state = this.state();
        if (!canConfigure) return { initialized: Boolean(state), canConfigure: false };
        const rows = this.rows(historyDeleted);
        for (const row of rows) this.assertProjection(state, row);
        return {
            initialized: Boolean(state), canConfigure: true,
            base: { revision: state?.revision || 0, topics: rows.map(row => ({ key: row.id, version: row.version })) },
            ...(state && { store: state.store, overrides: state.overrides })
        };
    }

    normalizeStore(store) {
        if (!exact(store, ['version','rules']) || store.version !== 3 || !Array.isArray(store.rules)) throw invalid();
        const rules = this.workspace.validateProjectedRules(store.rules);
        // Native normalization preserves official/user provenance and stable
        // order. Reject ambiguous IDs in the existing native manager (which
        // selects rules by ID); owner overrides are still source-qualified.
        const ids = new Set();
        for (const rule of rules) {
            if (ids.has(rule.id) || typeof rule.name !== 'string' || rule.name.length > 200 ||
                rule.isBuiltin !== undefined && rule.isBuiltin !== (rule.source === 'official')) throw invalid();
            ids.add(rule.id);
        }
        const split = engine.splitRuleStore({ version: 3, rules });
        return engine.combineRuleStores(split.officialStore, split.userStore);
    }

    apply(body, reauthorize, historyDeleted) {
        if (!record(body) || !record(body.base) || Buffer.byteLength(JSON.stringify(body)) > 1024 * 1024 ||
            !exact(body.base, ['revision','topics']) || !Number.isSafeInteger(body.base.revision) || body.base.revision < 0 ||
            !Array.isArray(body.base.topics) || body.base.topics.length > LIMIT ||
            body.base.topics.some(row => !exact(row, ['key','version']) || typeof row.key !== 'string' ||
                !/^local_[a-f0-9]{64}$/.test(row.key) || !Number.isSafeInteger(row.version) || row.version < 1)) throw invalid();
        return this.workspace.store.transaction(() => {
            reauthorize();
            const current = this.state();
            const rows = this.rows(historyDeleted);
            if (rows.length > LIMIT) throw failure('CORE_RULE_AUTHORING_LIMIT');
            const base = { revision: current?.revision || 0, topics: rows.map(row => ({ key: row.id, version: row.version })) };
            if (!same(body.base, base)) throw failure('CORE_RULE_AUTHORING_CONFLICT');
            for (const row of rows) this.assertProjection(current, row);
            let next;
            if (body.action === 'initialize') {
                if (!exact(body, ['action','base','store']) || current) throw failure('CORE_RULE_AUTHORING_ALREADY_INITIALIZED');
                // Migration is explicit. A nonempty historical snapshot has no
                // reliable global/owner decomposition and must be reviewed.
                if (rows.some(row => (this.workspace.definition(row).config.tavernRules || []).length)) {
                    throw failure('CORE_RULE_AUTHORING_MIGRATION_REQUIRED');
                }
                const store = this.normalizeStore(body.store);
                if (!store.rules.length || store.rules.some(rule => rule.enabled !== false)) throw invalid();
                next = { version: 1, revision: 1, store, overrides: [] };
            } else {
                if (!current) throw failure('CORE_RULE_AUTHORING_UNINITIALIZED');
                next = structuredClone(current);
                if (body.action === 'replace') {
                    if (!exact(body, ['action','base','store'])) throw invalid();
                    next.store = this.normalizeStore(body.store);
                    const keys = new Set(next.store.rules.map(keyOf));
                    next.overrides = next.overrides.map(entry => ({
                        ...entry, rules: Object.fromEntries(Object.entries(entry.rules).filter(([key]) => keys.has(key)))
                    })).filter(entry => Object.keys(entry.rules).length);
                } else if (body.action === 'toggle' || body.action === 'set') {
                    if (!exact(body, body.action === 'toggle' ? ['action','base','key'] : ['action','base','ruleId','enabled']) ||
                        body.action === 'set' && typeof body.enabled !== 'boolean') throw invalid();
                    const rule = next.store.rules.find(rule => body.action === 'toggle'
                        ? keyOf(rule) === body.key : rule.id === body.ruleId);
                    if (!rule) throw failure('CORE_RULE_NOT_FOUND', 404);
                    rule.enabled = body.action === 'toggle' ? !rule.enabled : body.enabled;
                } else if (body.action === 'override') {
                    if (!exact(body, ['action','base','owner','key','value']) ||
                        !exact(body.owner, ['type','id']) || !ownerType(body.owner.type) || !ownerId(body.owner.id) ||
                        ![null,true,false].includes(body.value) || !next.store.rules.some(rule => keyOf(rule) === body.key)) throw invalid();
                    const { type, id } = body.owner;
                    const owner = this.workspace.ownerRecord(type,id);
                    if (owner?.deleted || !owner && !rows.some(row => row.owner_type === type && row.owner_id === id)) {
                        throw failure('CORE_OWNER_NOT_FOUND',404);
                    }
                    let entry = next.overrides.find(row => row.type === type && row.id === id);
                    if (!entry) { entry = { type, id, rules: {} }; next.overrides.push(entry); }
                    if (body.value === null) delete entry.rules[body.key];
                    else Object.defineProperty(entry.rules, body.key, { value: body.value, enumerable: true, writable: true, configurable: true });
                    next.overrides = next.overrides.filter(row => Object.keys(row.rules).length);
                } else throw invalid();
                if (same(next, current)) return this.snapshot(historyDeleted, true);
                if (!Number.isSafeInteger(current.revision + 1)) throw failure('CORE_RULE_AUTHORING_LIMIT');
                next.revision++;
            }
            // The server derives every affected topic, including topics not
            // currently materialized on this desktop. Never flatten snapshots
            // back into a guessed global store.
            const updates = rows.map(row => ({ key: row.id, version: row.version,
                tavernRules: effective(next, row.owner_type, row.owner_id) }));
            if (Buffer.byteLength(JSON.stringify(updates)) > MAX_BYTES || Buffer.byteLength(JSON.stringify(next)) > 1024 * 1024) {
                throw failure('CORE_RULE_AUTHORING_LIMIT');
            }
            this.workspace.writeProjectedRules(updates, historyDeleted);
            this.db.prepare('INSERT INTO core_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
                .run(KEY, JSON.stringify(next));
            return this.snapshot(historyDeleted, true);
        });
    }

    effective(type, id) {
        const state = this.state();
        return state ? effective(state, type, id) : null;
    }
}

module.exports = { TavernAuthoring };
