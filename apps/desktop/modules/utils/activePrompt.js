'use strict';

function blockText(block) {
    if (!block || block.disabled) return '';
    if (block.type === 'newline') return '\n';
    const selected = Number.isInteger(block.selectedVariant) ? block.selectedVariant : 0;
    return Array.isArray(block.variants)
        ? (block.variants[selected] ?? block.content ?? '')
        : (block.content ?? '');
}

function activePrompt(config, mode = config?.promptMode || 'original') {
    if (mode === 'original') {
        return config?.originalSystemPrompt ?? config?.systemPrompt ?? '';
    }
    if (mode === 'preset') {
        return config?.presetSystemPrompt ?? '';
    }
    if (mode === 'modular') {
        if (typeof config?.advancedSystemPrompt === 'string') {
            return config.advancedSystemPrompt;
        }
        return (config?.advancedSystemPrompt?.blocks || []).map(blockText).join('');
    }
    throw new TypeError(`未知提示词模式: ${mode}`);
}

module.exports = { activePrompt };
