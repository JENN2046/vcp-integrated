'use strict';

// Only explicit per-turn instructions override the native semantic preset.
function chatReasoningEffort({ topic, actor, config, options, text }, host) {
    if (topic.ownerType !== 'agent' ||
        !['desktop', 'mobile'].includes(actor.kind) || options.externalSource || options.flowlock ||
        config.game || config.sponsoredByWorkId || config.proposalOnly) return;
    const effortPreset = host?.semanticModelRouter?.effortPresetForAgent?.(topic.ownerId, config.model);
    if (!effortPreset || (host.modelRedirectHandler &&
        host.modelRedirectHandler.redirectModelForBackend(config.model) !== config.model)) return;

    const input = text.trim();
    if (/^(?:诺宝[，,：:\s]*)?(?:请)?(?:轻量思考|轻量回答|快速回答|用轻量模式)/u.test(input)) return { reasoningEffort: 'low' };
    if (/^(?:诺宝[，,：:\s]*)?(?:请)?(?:深度思考|深入思考|用深度模式)/u.test(input)) return { reasoningEffort: 'high' };

    return { effortPreset };
}

function effortFields(entry, field = 'reasoning_effort') {
    const value = entry[field];
    if (value == null || value === '') return {};
    if (!['minimal', 'low', 'medium', 'high'].includes(value)) {
        throw new TypeError('无效的推理强度，请选择 minimal、low、medium 或 high。');
    }
    return { [field]: value };
}

module.exports = { chatReasoningEffort, effortFields };
