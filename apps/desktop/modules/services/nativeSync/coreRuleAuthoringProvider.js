'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { combineRuleStores, resolveRuleOverrides } = require('@vcp/core-rules/tavern');
const { ownedJson } = require('./sharedLocal');
const { normalizeOwner } = require('../conversationContext');

const viewMetadata = snapshot => ({
    __coreRuleState: {
        initialized: snapshot.initialized,
        editable: snapshot.initialized && snapshot.canConfigure,
        reason: !snapshot.canConfigure ? 'CORE_WORKSPACE_FORBIDDEN' :
            !snapshot.initialized ? 'CORE_RULE_AUTHORING_UNINITIALIZED' : null,
    },
    ...(snapshot.canConfigure && snapshot.initialized && { __coreRuleBase: snapshot.base })
});

// Core serves the native request switch separately. Do not feed it to
// text injection, drag ordering or ordinary rule replacements.
function presented(snapshot, owner) {
    const rules = structuredClone(snapshot.store?.rules || []);
    const fc = snapshot.hostedNativeFc;
    return fc && (!owner || fc.scope === 'global' || fc.scope === owner.type)
        ? [structuredClone(fc), ...rules] : rules;
}

function storeView(snapshot) {
    return { version: 3, rules: presented(snapshot), ...viewMetadata(snapshot) };
}

function ownerView(snapshot, context) {
    const owner = context.owner;
    const rules = owner && snapshot.overrides?.find(row => row.type === owner.type && row.id === owner.id)?.rules || {};
    return {
        ...context,
        overrides: { ...context.overrides, rules: structuredClone(rules) },
        rules: resolveRuleOverrides(presented(snapshot, owner), rules),
        ...viewMetadata(snapshot)
    };
}

// Core owns the acknowledged authoring document. The native rule JSON files
// remain native/local state; remote writes never pretend a local write is an
// accepted shared edit.
async function readNativeRuleProfile(profile, importAgentIds) {
    if (typeof profile !== 'string' || !path.isAbsolute(profile)) throw Error('NATIVE_RULE_PROFILE_PATH_INVALID');
    const file = name => ownedJson(profile, path.join(profile, name));
    const [official, user] = await Promise.all([
        file('VCPChatTarven.official.json'), file('VCPChatTarven.json')
    ]);
    if (!Array.isArray(official?.rules) || !Array.isArray(user?.rules)) throw Error('NATIVE_RULE_PROFILE_INVALID');
    const store = combineRuleStores(official, user);
    const overrides = [], agents = [];
    for (const [type, directory] of [['agent', 'Agents'], ['group', 'AgentGroups']]) {
        const root = path.join(profile, directory);
        const stat = await fs.lstat(root);
        if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('NATIVE_RULE_PROFILE_INVALID');
        for (const entry of await fs.readdir(root, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const config = await ownedJson(profile, path.join(root, entry.name, 'config.json'), { optional: true });
            const rules = config?.conversationOverrides?.rules;
            if (rules == null) continue;
            if (typeof rules !== 'object' || Array.isArray(rules)) throw Error('NATIVE_RULE_OVERRIDES_INVALID');
            if (!Object.keys(rules).length) continue;
            overrides.push({ type, id: entry.name, rules });
            if (type === 'agent' && importAgentIds.includes(entry.name)) agents.push({ id: entry.name, config });
        }
    }
    return { store, overrides, agents };
}

function remapNativeAgentAliases(agents, aliases) {
    if (aliases == null || typeof aliases !== 'object' || Array.isArray(aliases) ||
        Object.keys(aliases).some(id => !agents.some(agent => agent.id === id))) {
        throw Error('NATIVE_RULE_AGENT_ALIAS_INVALID');
    }
    return agents.map(({ id, config }) => {
        if (!Object.hasOwn(aliases, id)) return { id, config };
        const { from, to } = aliases[id] || {};
        const alias = /^[\p{L}\p{N}_-]{1,100}$/u;
        if (typeof from !== 'string' || typeof to !== 'string' || !alias.test(from) || !alias.test(to)) {
            throw Error('NATIVE_RULE_AGENT_ALIAS_INVALID');
        }
        const original = `{{agent:${from}}}`;
        if (typeof config.systemPrompt !== 'string' || !config.systemPrompt.includes(original)) {
            throw Error('NATIVE_RULE_AGENT_ALIAS_INVALID');
        }
        return { id, config: { ...config, systemPrompt: config.systemPrompt.replaceAll(original, `{{agent:${to}}}`) } };
    });
}

function createCoreRuleAuthoringProvider(runtime, conversationContext) {
    const contextFor = owner => conversationContext.resolve(normalizeOwner(owner), { rules: [], overrides: {} });
    const rejected = error => ({ success: false, error: error.code === 'NETWORK_UNAVAILABLE' ||
        error.code === 'CORE_RULE_AUTHORING_RECEIPT_INVALID' || error.code === 'HOST_DRAINING' ||
        error.code === 'APPLICATION_SHUTTING_DOWN' || error.status >= 500
        ? 'CORE_RULE_SAVE_UNCONFIRMED' : error.code || error.message });
    const baseRequired = base => {
        if (!base || !Number.isSafeInteger(base.revision) || base.revision < 1 || Object.keys(base).some(key => key !== 'revision')) {
            throw Object.assign(Error('CORE_RULE_REOPEN_REQUIRED'), { code: 'CORE_RULE_REOPEN_REQUIRED' });
        }
        return base;
    };
    async function toggle(action, key, options, enabled) {
        try {
            runtime.assertCanConfigure();
            const context = options?.owner ? await contextFor(options.owner) : null;
            const snapshot = await runtime.editRuleAuthoring({
                action, base: baseRequired(options?.__coreRuleBase),
                ...(action === 'set' ? { ruleId: key, enabled } : { key })
            });
            return { success: true, store: storeView(snapshot), ...(context && { context: ownerView(snapshot, context) }) };
        } catch (error) { return rejected(error); }
    }
    return {
        managedCore: true,
        async initializeFromNativeProfile(profile, { globalOnly = false, importAgentIds = [], agentAliases = {} } = {}) {
            runtime.assertCanConfigure();
            const current = await runtime.readRuleAuthoring();
            if (current.initialized) throw Error('CORE_RULE_AUTHORING_ALREADY_INITIALIZED');
            const { store, overrides, agents } = await readNativeRuleProfile(profile, importAgentIds);
            if (agents.length !== importAgentIds.length || globalOnly && agents.length) throw Error('NATIVE_RULE_OWNER_IMPORT_INVALID');
            const definitions = remapNativeAgentAliases(agents, agentAliases);
            if (definitions.length) await runtime.defineNativeRuleOwners(definitions);
            const snapshot = await runtime.editRuleAuthoring({
                action: 'initialize', base: current.base, store, overrides: globalOnly ? [] : overrides
            });
            return { snapshot, retainedLocally: globalOnly ? overrides.length : 0 };
        },
        async readRules() {
            return storeView(await runtime.readRuleAuthoring());
        },
        async saveRules(draft) {
            try {
                runtime.assertCanConfigure();
                const base = baseRequired(draft?.__coreRuleBase);
                const snapshot = await runtime.editRuleAuthoring(draft.__hostedNativeFc
                    ? { action:'hosted-fc', base, settings:draft.__hostedNativeFc }
                    : { action:'replace', base, store:{ version:draft.version,
                        rules:draft.rules.filter(rule => !rule.runtimeSwitch) } });
                return { success: true, store: storeView(snapshot) };
            } catch (error) { return rejected(error); }
        },
        toggleRule(key, options) { return toggle('toggle', key, options); },
        setRuleEnabled(key, enabled, options) { return toggle('set', key, options, enabled); },
        async resolve(owner) {
            const context = await contextFor(owner);
            return ownerView(await runtime.readRuleAuthoring(), context);
        },
        async update(owner, patch) {
            try {
                owner = normalizeOwner(owner);
                if (!owner) throw Error('CORE_OWNER_REQUIRED');
                if (patch?.kind === 'workspace') {
                    // Workspace selection is a native local resource preference,
                    // not a shared rule edit or new resource grant.
                    await conversationContext.update(owner, patch);
                    return this.resolve(owner);
                }
                runtime.assertCanConfigure();
                if (patch?.kind !== 'rule') throw Error('INVALID_CORE_RULE_AUTHORING');
                const context = await contextFor(owner);
                const snapshot = await runtime.editRuleAuthoring({
                    action: 'override', base: baseRequired(patch.__coreRuleBase),
                    owner, key: patch.key, value: patch.value
                });
                return ownerView(snapshot, context);
            } catch (error) { return rejected(error); }
        }
    };
}

module.exports = { createCoreRuleAuthoringProvider };
