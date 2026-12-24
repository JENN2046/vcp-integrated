'use strict';

const { failure } = require('./store');
const { stable } = require('../Plugin/NativeSync/sync/protocol');
const engine = require('@vcp/core-rules/tavern');
const { HOSTED_NATIVE_FC_RULE: FC, HOSTED_NATIVE_FC_KEY: FC_KEY, HOSTED_NATIVE_FC_SCOPES,
    hostedNativeFcRule, normalizeDescription, MAX_DESCRIPTION_LENGTH } = require('../modules/hostedNativeFc');
const KEY = 'tavern_rule_authoring_v1';
const record = value => value && typeof value === 'object' && !Array.isArray(value);
const ownerId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(value);
const ownerType = value => ['agent', 'group'].includes(value);
const same = (a, b) => stable(a) === stable(b);
const invalid = () => failure('INVALID_CORE_RULE_AUTHORING', 400);
const exact = (value, keys) => record(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const keyOf = engine.ruleKey;
const validFc = fc => exact(fc, ['enabled','scope','description']) && typeof fc.enabled === 'boolean' &&
    HOSTED_NATIVE_FC_SCOPES.includes(fc.scope) && typeof fc.description === 'string' && fc.description.length <= MAX_DESCRIPTION_LENGTH;
const visible = (fc,type) => fc && (fc.scope === 'global' || fc.scope === type);
const runtimeRule = fc => hostedNativeFcRule({hostedNativeFcEnabled:fc.enabled,
    hostedNativeFcScope:fc.scope, hostedNativeFcDescription:fc.description});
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
            if (!exact(state, ['version','revision','store','overrides', ...(state.hostedNativeFc ? ['hostedNativeFc'] : []),
                    ...(state.legacyFcTopics ? ['legacyFcTopics'] : [])]) ||
                (state.legacyFcTopics && (!state.hostedNativeFc || !Array.isArray(state.legacyFcTopics) ||
                    !state.legacyFcTopics.every(key => typeof key === 'string' && /^local_[a-f0-9]{64}$/.test(key)))) ||
                (state.hostedNativeFc && !validFc(state.hostedNativeFc)) ||
                state.version !== 1 || !Number.isSafeInteger(state.revision) || state.revision < 1 ||
                !exact(state.store, ['version','rules']) || state.store.version !== 3 ||
                !Array.isArray(state.store.rules) || !Array.isArray(state.overrides)) throw invalid();
            const keys = new Set(state.store.rules.map(keyOf));
            if (keys.size !== state.store.rules.length) throw invalid();
            if (state.hostedNativeFc) {
                if (state.store.rules.some(r => r.id === FC.id)) throw invalid();
                keys.add(FC_KEY);
            }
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

    // Only the server deployment entry calls this. Opening a client or an
    // editor never publishes its profile. Leave customized (even empty) stores intact.
    ensureDeployed(historyDeleted) {
        const state = this.state();
        if (state?.hostedNativeFc) return;
        const initial = !state;
        const body = {action: initial ? 'initialize' : 'upgrade-fc', base:{revision:state?.revision || 0}};
        if (initial) {
            const path = require('node:path');
            const modules = path.resolve(path.dirname(require.resolve('@vcp/native-history-window')), '../..');
            const official = require(path.join(modules,'defaults/VCPChatTarven.official.json'));
            body.store = engine.combineRuleStores({version:3, rules:official.rules.map(r=>({...r, enabled:false}))},
                {version:3,rules:[]});
        }
        return this.apply(body, () => {}, historyDeleted, true);
    }

    // Import the old, implicit FC choice once for existing chat owners only.
    // New owners receive the upstream default (off); never expand a mixed grant.
    seedFc(next, historyDeleted) {
        if (next.store.rules.some(r=>r.id===FC.id)) throw failure('CORE_RULE_AUTHORING_MIGRATION_REQUIRED');
        const owners = new Map();
        for (const row of this.workspace.allTopicRows()) {
            if (historyDeleted?.get(row.id)) continue;
            const config = this.workspace.definition(row).config;
            if (config.group?.mode === 'game') continue;
            const key = row.owner_type + ':' + row.owner_id;
            const enabled = config.executionPolicy?.enableVcpToolInjection === true;
            const entry = owners.get(key) || {type:row.owner_type,id:row.owner_id,on:[],off:false};
            if (enabled) entry.on.push(row.id);
            else entry.off = true;
            owners.set(key,entry);
        }
        const active = [...owners.values()].filter(r=>r.on.length);
        // A mixed owner cannot be upgraded to an owner-wide grant. Remember
        // only previously enabled topic keys. New topics use the native default.
        const legacy = active.filter(r=>r.off).flatMap(r=>r.on);
        if (legacy.length) next.legacyFcTopics = legacy;
        const scope = active.some(r=>r.type==='group') ? 'global' : FC.scope;
        next.hostedNativeFc = {enabled:FC.enabled, scope, description:''};
        for (const {type,id,off} of active) {
            if (off) continue;
            let entry = next.overrides.find(r=>r.type===type && r.id===id);
            if (!entry) next.overrides.push(entry={type,id,rules:{}});
            entry.rules[FC_KEY] = true;
        }
    }

    // Resolve separately from text injection. Only this snapshot goes into
    // executionPolicy, so changing the editor never alters an admitted Work.
    fcFor(type, id, state, topicKey) {
        const fc = state?.hostedNativeFc;
        if (!fc) return undefined;
        if (!visible(fc,type)) return false;
        const overrides = overrideFor(state,type,id);
        if (!Object.hasOwn(overrides, FC_KEY) && state.legacyFcTopics?.includes(topicKey))
            return runtimeRule(fc).functionDescription;
        const [rule] = engine.resolveRuleOverrides([runtimeRule(fc)],overrides);
        return rule.enabled ? rule.functionDescription : false;
    }

    snapshot(canConfigure) {
        const state = this.state();
        if (!canConfigure) return { initialized: Boolean(state), canConfigure: false };
        return {
            initialized: Boolean(state), canConfigure: true,
            base: { revision: state?.revision || 0 },
            ...(state && { store: state.store, overrides: state.overrides }),
            ...(state?.hostedNativeFc && { hostedNativeFc:runtimeRule(state.hostedNativeFc) })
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
            if (typeof rule.id !== 'string' || !rule.id || rule.id === FC.id || rule.id.length > 200 ||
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

    apply(body, reauthorize, historyDeleted, deployment = false) {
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
                if (deployment) this.seedFc(next, historyDeleted);
            } else {
                if (!current) throw failure('CORE_RULE_AUTHORING_UNINITIALIZED');
                next = structuredClone(current);
                if (deployment && body.action === 'upgrade-fc' && !current.hostedNativeFc) {
                    this.seedFc(next, historyDeleted);
                } else if (body.action === 'hosted-fc' && next.hostedNativeFc) {
                    if (!exact(body,['action','base','settings']) || !validFc(body.settings)) throw invalid();
                    next.hostedNativeFc = {...body.settings,description:normalizeDescription(body.settings.description)};
                } else if (body.action === 'replace') {
                    if (!exact(body, ['action','base','store'])) throw invalid();
                    next.store = this.normalizeStore(body.store);
                    const keys = new Set(next.store.rules.map(keyOf));
                    if (next.hostedNativeFc) keys.add(FC_KEY);
                    next.overrides = next.overrides.map(entry => ({
                        ...entry, rules: Object.fromEntries(Object.entries(entry.rules).filter(([key]) => keys.has(key)))
                    })).filter(entry => Object.keys(entry.rules).length);
                } else if (body.action === 'toggle' || body.action === 'set') {
                    if (!exact(body, body.action === 'toggle' ? ['action','base','key'] : ['action','base','ruleId','enabled']) ||
                        body.action === 'set' && typeof body.enabled !== 'boolean') throw invalid();
                    const isFc = body.action === 'toggle' ? body.key === FC_KEY : body.ruleId === FC.id;
                    const rule = isFc ? next.hostedNativeFc : next.store.rules.find(rule => body.action === 'toggle'
                        ? keyOf(rule) === body.key : rule.id === body.ruleId);
                    if (!rule) throw failure('CORE_RULE_NOT_FOUND', 404);
                    rule.enabled = body.action === 'toggle' ? !rule.enabled : body.enabled;
                } else if (body.action === 'override') {
                    if (!exact(body, ['action','base','owner','key','value']) ||
                        !exact(body.owner, ['type','id']) || !ownerType(body.owner.type) || !ownerId(body.owner.id) ||
                        ![null,true,false].includes(body.value) || !(body.key === FC_KEY ? visible(next.hostedNativeFc,body.owner.type)
                            : next.store.rules.some(rule => keyOf(rule) === body.key))) throw invalid();
                    const { type, id } = body.owner;
                    this.requireOwner(type, id, historyDeleted);
                    if (body.key === FC_KEY && next.legacyFcTopics) {
                        const topics = new Set(this.workspace.topicRows(type,id).map(row=>row.id));
                        next.legacyFcTopics = next.legacyFcTopics.filter(key=>!topics.has(key));
                        if (!next.legacyFcTopics.length) delete next.legacyFcTopics;
                    }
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
