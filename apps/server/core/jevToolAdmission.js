'use strict';

// The native registry's explicit selected policy is the sole semantic target
// selection for Core. It applies to builtin and third-party planning alike.
// This fence never grants execution or replaces native approval.
const deny = code => { throw Object.assign(Error(code), { code }); };

function coreJevToolAdmission({ planner, pluginManager, assertCurrent, assertExternalDispatch }) {
    const registry = planner.thirdPartyRegistry;
    const allowed = () => {
        const names = registry?.getAllowlist(planner.env, { requireSelected: true });
        if (!Array.isArray(names) || !names.length) deny('CORE_JEV_TOOL_NOT_ADMITTED');
        return new Set(names);
    };
    if (typeof assertCurrent !== 'function') deny('CORE_JEV_TOOL_AUTHORITY_REQUIRED');
    assertCurrent();
    return (targets, { thirdParty = false, localOnly = false } = {}) => {
        assertCurrent();
        const selection = localOnly ? null : allowed();
        if (!Array.isArray(targets) || !targets.length || selection && targets.some(name => !selection.has(name))) {
            deny('CORE_JEV_TOOL_NOT_ADMITTED');
        }
        for (const name of targets) {
            const plugin = pluginManager.plugins?.get(name);
            if (!plugin || plugin.name !== name) deny('CORE_JEV_TOOL_UNAVAILABLE');
            if (thirdParty) {
                if (!registry.isExperimentEnabled(planner.env)) deny('CORE_JEV_THIRD_PARTY_NOT_ADMITTED');
                const entry = registry.getRunnableEntry(name);
                if (!entry || entry.jevEnabled !== true ||
                    (entry.serverId || null) !== (plugin.serverId || null)) {
                    deny('CORE_JEV_TOOL_UNAVAILABLE');
                }
            }
        }
        if (!localOnly) {
            if (!planner.jevClient?.isConfigured?.()) deny('CORE_JEV_PROVIDER_NOT_CONFIGURED');
            assertExternalDispatch?.();
        }
    };
}

function permitsCoreJevReview(registry, toolName, env = process.env) {
    return registry?.getAllowlist(env, { requireSelected: true })?.includes(toolName) === true;
}

module.exports = { coreJevToolAdmission, permitsCoreJevReview };
