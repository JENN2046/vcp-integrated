'use strict';

// Only explicit per-turn instructions override the native semantic preset.
function chatReasoningEffort({ topic, actor, config, options, text }, host) {
    if (topic.ownerType !== 'agent' ||
        !['desktop', 'mobile'].includes(actor.kind) || options.externalSource || options.flowlock ||
        config.game || config.sponsoredByWorkId || config.proposalOnly) return;
    const effortPreset = ownerPreset(host, topic.ownerId, config.model);
    if (!effortPreset) return;

    const input = text.trim();
    if (/^(?:诺宝[，,：:\s]*)?(?:请)?(?:轻量思考|轻量回答|快速回答|用轻量模式)/u.test(input)) return { reasoningEffort: 'low' };
    if (/^(?:诺宝[，,：:\s]*)?(?:请)?(?:深度思考|深入思考|用深度模式)/u.test(input)) return { reasoningEffort: 'high' };

    return { effortPreset };
}

function ownerPreset(host, owner, model) {
    const preset = host?.semanticModelRouter?.effortPresetForAgent?.(owner, model);
    if (preset && (!host.modelRedirectHandler ||
        host.modelRedirectHandler.redirectModelForBackend(model) === model)) return preset;
}

// The provider and model are already bound. Only the effort may vary.
// A wake has no user input. Never embed private quotes, tool help or receipts
// as a request. Native workspace authors route on the signed goal alone.
async function ownerEffort(host, owner, model, goal) {
    const requestedModel = ownerPreset(host, owner, model);
    if (!requestedModel) return;
    const plan = await host.semanticModelRouter.resolveRoute({
        requestedModel, pluginManager: host.pluginManager,
        messages: goal ? [{role:'user',content:goal}] : []
    });
    if (plan?.active && plan.selectedModel === model && requestedModel === ownerPreset(host, owner, model))
        return plan.reasoning_effort;
}

function effortFields(entry, field = 'reasoning_effort') {
    const value = entry[field];
    if (value == null || value === '') return {};
    if (!['minimal', 'low', 'medium', 'high'].includes(value)) {
        throw new TypeError('无效的推理强度，请选择 minimal、low、medium 或 high。');
    }
    return { [field]: value };
}

module.exports = { chatReasoningEffort, ownerEffort, effortFields };
