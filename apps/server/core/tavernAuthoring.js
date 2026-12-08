'use strict';

const { failure } = require('./store');
const { stable } = require('../Plugin/NativeSync/sync/protocol');
const engine = require('@vcp/core-rules/tavern');
const KEY = 'tavern_rule_authoring_v1';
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

// One shared authoring fact. Effective rules are derived on demand and
// frozen only in accepted Work; editing never writes topic definitions.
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

    snapshot(canConfigure) {
        const state = this.state();
        if (!canConfigure) return { initialized: Boolean(state), canConfigure: false };
        return {
            initialized: Boolean(state), canConfigure: true,
            base: { revision: state?.revision || 0 },
            ...(state && { store: state.store, overrides: state.overrides })
        };
    }

    normalizeStore(store) {
        if (!exact(store, ['version','rules']) || store.version !== 3 || !Array.isArray(store.rules)) throw invalid();
        const rules = this.workspace.configValidator.rules(store.rules);
        // Native normalization preserves official/user provenance and stable
        // order. Reject ambiguous IDs in the existing native manager (which
        // selects rules by ID); owner overrides are still source-qualified.
        const ids = new Set();
        for (const rule of rules) {
            if (typeof rule.id !== 'string' || !rule.id || rule.id.length > 200 ||
                !['official', 'user'].includes(rule.source) || !['global', 'agent', 'group'].includes(rule.scope) ||
                typeof rule.enabled !== 'boolean' || ids.has(rule.id) || typeof rule.name !== 'string' || rule.name.length > 200 ||
                rule.isBuiltin !== undefined && rule.isBuiltin !== (rule.source === 'official')) throw invalid();
            ids.add(rule.id);
        }
        const split = engine.splitRuleStore({ version: 3, rules });
        return engine.combineRuleStores(split.officialStore, split.userStore);
    }

    requireOwner(type, id, historyDeleted) {
        const owner = this.workspace.ownerRecord(type, id);
        if (owner?.deleted || !owner && !this.workspace.topicRows(type, id).some(row => !historyDeleted?.get(row.id))) {
            throw failure('CORE_OWNER_NOT_FOUND', 404);
        }
    }

    initialOverrides(rows, rules, historyDeleted) {
        if (!Array.isArray(rows)) throw invalid();
        const keys = new Set(rules.map(keyOf));
        const seen = new Set();
        return rows.map(entry => {
            if (!exact(entry, ['type', 'id', 'rules']) || !ownerType(entry.type) || !ownerId(entry.id) ||
                !record(entry.rules)) throw invalid();
            const entries = Object.entries(entry.rules);
            const id = entry.type + ':' + entry.id;
            if (seen.has(id) || !entries.length || entries.some(([key, value]) => !keys.has(key) || typeof value !== 'boolean')) throw invalid();
            seen.add(id);
            this.requireOwner(entry.type, entry.id, historyDeleted);
            return structuredClone(entry);
        });
    }

    apply(body, reauthorize, historyDeleted) {
        if (!record(body) || !record(body.base) || Buffer.byteLength(JSON.stringify(body)) > 1024 * 1024 ||
            !exact(body.base, ['revision']) || !Number.isSafeInteger(body.base.revision) || body.base.revision < 0) throw invalid();
        return this.workspace.store.transaction(() => {
            reauthorize();
            const current = this.state();
            if (body.base.revision !== (current?.revision || 0)) throw failure('CORE_RULE_AUTHORING_CONFLICT');
            let next;
            if (body.action === 'initialize') {
                if (current) throw failure('CORE_RULE_AUTHORING_ALREADY_INITIALIZED');
                const importNative = Object.hasOwn(body, 'overrides');
                if (!exact(body, importNative ? ['action','base','store','overrides'] : ['action','base','store'])) throw invalid();
                // Migration is explicit. A nonempty historical snapshot has no
                // reliable global/owner decomposition and must be reviewed.
                if (this.workspace.allTopicRows().some(row => !historyDeleted?.get(row.id) &&
                    (this.workspace.definition(row).config.tavernRules || []).length)) {
                    throw failure('CORE_RULE_AUTHORING_MIGRATION_REQUIRED');
                }
                const store = this.normalizeStore(body.store);
                if (!store.rules.length || !importNative && store.rules.some(rule => rule.enabled !== false)) throw invalid();
                const overrides = importNative ? this.initialOverrides(body.overrides, store.rules, historyDeleted) : [];
                next = { version: 1, revision: 1, store, overrides };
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
                    this.requireOwner(type, id, historyDeleted);
                    let entry = next.overrides.find(row => row.type === type && row.id === id);
                    if (!entry) { entry = { type, id, rules: {} }; next.overrides.push(entry); }
                    if (body.value === null) delete entry.rules[body.key];
                    else Object.defineProperty(entry.rules, body.key, { value: body.value, enumerable: true, writable: true, configurable: true });
                    next.overrides = next.overrides.filter(row => Object.keys(row.rules).length);
                } else throw invalid();
                if (same(next, current)) return this.snapshot(true);
                if (!Number.isSafeInteger(current.revision + 1)) throw failure('CORE_RULE_AUTHORING_LIMIT');
                next.revision++;
            }
            if (Buffer.byteLength(JSON.stringify(next)) > 1024 * 1024) throw failure('CORE_RULE_AUTHORING_LIMIT');
            this.db.prepare('INSERT INTO core_metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
                .run(KEY, JSON.stringify(next));
            return this.snapshot(true);
        });
    }

    effective(type, id, state = this.state()) {
        return state ? effective(state, type, id) : null;
    }
}

module.exports = { TavernAuthoring };
