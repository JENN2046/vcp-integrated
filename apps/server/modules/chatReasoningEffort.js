'use strict';

// Decide on the submitted message, before prompts, retrieved text or tool
// output can influence the choice. No secondary model or persisted chat mode.
function chatReasoningEffort({ topic, actor, config, options, text, hasFiles }, host) {
    const owner = process.env.VCP_CHAT_EFFORT_AGENT?.trim();
    if (!owner || topic.ownerType !== 'agent' || topic.ownerId !== owner ||
        !['desktop', 'mobile'].includes(actor.kind) || options.externalSource || options.flowlock ||
        config.game || config.sponsoredByWorkId || config.proposalOnly ||
        config.model !== 'doubao-seed-2.1-pro') return;
    const redirect = host?.modelRedirectHandler;
    if (host?.semanticModelRouter?.isRoutingModel?.(config.model) ||
        (redirect && redirect.redirectModelForBackend(config.model) !== config.model)) return;

    const input = text.trim();
    if (/^(?:诺宝[，,：:\s]*)?(?:请)?(?:轻量思考|轻量回答|快速回答|用轻量模式)/u.test(input)) return 'low';
    if (/^(?:诺宝[，,：:\s]*)?(?:请)?(?:深度思考|深入思考|用深度模式)/u.test(input)) return 'high';

    // Keep the original deep budget for substantial work, files and ambiguous
    // continuations. Concise output does not imply a simple task.
    const analysis = /深度思考|深入思考|仔细想|认真想|分析|论证|证明|推导|推理|求解|最优|最短|最少|约束|可行性|权衡|复盘|根因|排查|诊断|评估/u;
    const project = /架构|重构|部署|迁移|调试|修复|编程|代码|算法|方案|规划|制定计划|审查|审计|设计|实现一个|\b(?:debug|refactor|architecture|algorithm|prove|derive|optimi[sz]e|troubleshoot|deep dive|tradeoffs?)\b/iu;
    const followUp = /^(?:请|那就|好[，, ]*)?(?:继续|接着|照这个|按这个|按你|执行|再检查|再验证|下一步|continue\b)/iu;
    if (hasFiles || input.length > 180 || input.includes('```') ||
        analysis.test(input) || project.test(input) || followUp.test(input)) return 'high';
    return 'low';
}

module.exports = { chatReasoningEffort };
