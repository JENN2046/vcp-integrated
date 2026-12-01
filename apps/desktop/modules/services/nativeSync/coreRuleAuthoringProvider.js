'use strict';

const { resolveRuleOverrides } = require('@vcp/core-rules/tavern');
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

function storeView(snapshot) {
    return { version: 3, rules: structuredClone(snapshot.store?.rules || []), ...viewMetadata(snapshot) };
}

function ownerView(snapshot, context) {
    const owner = context.owner;
    const rules = owner && snapshot.overrides?.find(row => row.type === owner.type && row.id === owner.id)?.rules || {};
    return {
        ...context,
        overrides: { ...context.overrides, rules: structuredClone(rules) },
        rules: resolveRuleOverrides(structuredClone(snapshot.store?.rules || []), rules),
        ...viewMetadata(snapshot)
    };
}

// Core owns the acknowledged authoring document. The native rule JSON files
// remain native/local state; remote writes never pretend a local write is an
// accepted shared edit.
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
        async readRules() {
            return storeView(await runtime.readRuleAuthoring());
        },
        async saveRules(draft) {
            try {
                runtime.assertCanConfigure();
                const snapshot = await runtime.editRuleAuthoring({
                    action: 'replace',
                    base: baseRequired(draft?.__coreRuleBase),
                    store: { version: draft?.version, rules: draft?.rules }
                });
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
