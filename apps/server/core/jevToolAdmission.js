'use strict';

// The native registry's explicit selected policy is the sole semantic target
// selection for Core. It applies to builtin and third-party planning alike.
// This fence never grants execution or replaces native approval.
const deny = code => { throw Object.assign(Error(code), { code }); };

function coreJevToolAdmission({ planner, pluginManager, env = process.env, assertCurrent }) {
    const registry = planner.thirdPartyRegistry;
    const allowed = () => {
        // Do not silently reinterpret a prior, nonempty Core selection as
        // consent to a different native policy. Review and remove it first.
        if (String(env.VCP_CORE_JEV_TOOL_ALLOWLIST || '').trim()) {
            deny('CORE_JEV_TOOL_POLICY_MIGRATION_REQUIRED');
        }
        const names = registry?.getAllowlist(planner.env, { requireSelected: true });
        if (!Array.isArray(names) || !names.length) deny('CORE_JEV_TOOL_NOT_ADMITTED');
        return new Set(names);
    };
    allowed();
    if (typeof assertCurrent !== 'function') deny('CORE_JEV_TOOL_AUTHORITY_REQUIRED');
    assertCurrent();
    if (!planner.jevClient?.isConfigured?.()) deny('CORE_JEV_PROVIDER_NOT_CONFIGURED');
    return (targets, { thirdParty = false } = {}) => {
        assertCurrent();
        const selection = allowed();
        if (!Array.isArray(targets) || !targets.length || targets.some(name => !selection.has(name))) {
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
        if (!planner.jevClient?.isConfigured?.()) deny('CORE_JEV_PROVIDER_NOT_CONFIGURED');
    };
}

module.exports = { coreJevToolAdmission };
