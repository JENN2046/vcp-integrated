'use strict';

// Core's operator-owned semantic planning admission. This does not authorize
// tool execution, grant capabilities, or replace the native JEV registry.
// Exact selection is required before any semantic decision can leave Core.
const namePattern = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const deny = code => { throw Object.assign(Error(code), { code }); };

function coreJevToolAdmission({ planner, pluginManager, env = process.env, assertCurrent }) {
    const allowed = () => {
        const raw = env.VCP_CORE_JEV_TOOL_ALLOWLIST;
        if (typeof raw !== 'string' || !raw.trim()) deny('CORE_JEV_TOOL_NOT_ADMITTED');
        const names = raw.split(',').map(name => name.trim());
        if (names.length > 64 || names.some(name => !namePattern.test(name)) ||
            new Set(names).size !== names.length) deny('CORE_JEV_TOOL_POLICY_INVALID');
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
                const registry = planner.thirdPartyRegistry;
                // Native null means unrestricted. Core must never interpret
                // that state as an explicitly selected third-party policy.
                const selected = registry.getAllowlist(planner.env);
                if (!registry.isExperimentEnabled(planner.env) || !Array.isArray(selected) ||
                    !selected.includes(name)) deny('CORE_JEV_THIRD_PARTY_NOT_ADMITTED');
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
