'use strict';

// Inspect bytes the normal turn already read. No second read, outbound request,
// provider identifier, raw response, secret or production state is retained.
const bodyLimit = 64 * 1024;
const invalidJson = Symbol('invalid JSON');
function parsed(text) {
    if (typeof text !== 'string' || text.length > bodyLimit) return undefined;
    try { return JSON.parse(text); } catch { return invalidJson; }
}
const quota = new Set(['insufficient_quota','insufficient_user_quota','quota_exceeded','billing_hard_limit_reached']);
const rate = new Set(['rate_limit_exceeded','too_many_requests','rate_limit_reached','requests_limit_reached']);
const context = new Set(['context_length_exceeded','max_context_length_exceeded','context_window_exceeded']);
function classifyReply(status, text) {
    if (!Number.isInteger(status) || status < 200 || status > 599) return null;
    const json = parsed(text);
    if (status >= 300) {
        const code = typeof json?.error?.code === 'string' ? json.error.code.toLowerCase() : json?.error;
        const category = code === 'upstream_unconfirmed' || code === 'UPSTREAM_UNCONFIRMED' ? 'http_unconfirmed'
            : quota.has(code) ? 'quota' : rate.has(code) ? 'rate' : context.has(code) ? 'context'
            : status === 429 ? '429_unspecified' : status === 408 || status === 504 ? 'http_timeout' : 'http_error';
        return {category,status};
    }
    if (typeof text !== 'string' || text.length > bodyLimit) return null;
    if (!text.trim()) return {category:'empty_body',status};
    const choice = json?.choices?.[0], message = choice?.message;
    if (json === invalidJson) return {category:'invalid_json',status};
    // This is not a final reply slot if it belongs to the native/client tool
    // protocol. Preserve existing ownership and malformed-tool handling.
    if (['tool_calls','function_call','content_filter','refusal','safety'].includes(choice?.finish_reason) ||
        /^malformed_function_call$/i.test(choice?.native_finish_reason || '') ||
        (message?.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length)) ||
        message?.function_call != null) return null;
    if (json?.error || !message || typeof message !== 'object' || Array.isArray(message) ||
        (message.content != null && typeof message.content !== 'string' && !Array.isArray(message.content)))
        return {category:'invalid_reply',status};
    const reasons = [choice.native_finish_reason,choice.finish_reason];
    const category = reasons.includes('model_context_window_exceeded') ? 'context'
        : reasons.some(r=>['max_tokens','max_output_tokens'].includes(r)) ? 'output_limit'
        : reasons.includes('length') ? 'length'
        : null;
    if (category) return {category,status};
    const visible = value => typeof value === 'string' ? Boolean(value.trim()) : Array.isArray(value) &&
        value.some(part => typeof part === 'string' ? Boolean(part.trim()) :
            part?.type === 'text' && typeof part.text === 'string' && Boolean(part.text.trim()));
    if (visible(message.content) || visible(message.refusal) || message.function_call ||
        (Array.isArray(message.tool_calls) && message.tool_calls.length)) return null;
    const reasoning = [message,choice,choice.delta].some(part => [
        'reasoning_content','reasoning','reasoning_details','thoughts','thinking','reasoning_text'
    ].some(key => visible(part?.[key])));
    return {category:reasoning?'reasoning_only':'empty_reply',status};
}

const labels = Object.freeze({
    quota:'上游明确报告额度不足',
    rate:'上游明确报告限速',
    context:'上游明确报告超过上下文限制',
    output_limit:'上游明确报告输出达到上限',
    length:'上游按长度上限停止，未说明是哪种上限',
    '429_unspecified':'上游未说明是限速还是额度不足',
    http_timeout:'上游返回超时状态，内部原因未确认',
    http_error:'上游返回错误状态',
    http_unconfirmed:'上游说明该请求结果无法确认',
    empty_body:'上游返回空响应体',
    empty_reply:'上游未返回可见正文',
    reasoning_only:'上游只返回思考，没有可见正文',
    invalid_json:'上游返回了无法解析的 JSON',
    invalid_reply:'上游正文不符合回复格式',
});
function describeReply(diagnostic) {
    if (!Number.isInteger(diagnostic?.status) || diagnostic.status<200 || diagnostic.status>599 ||
        !Object.hasOwn(labels,diagnostic.category)) return '';
    return '原因：'+labels[diagnostic.category]+'（HTTP '+diagnostic.status+'）。';
}
function bodyGap(diagnostic) {
    return diagnostic?.status >= 200 && diagnostic.status < 300 &&
        ['empty_body','empty_reply','reasoning_only','invalid_json','invalid_reply'].includes(diagnostic.category);
}
module.exports = { classifyReply, describeReply, bodyGap };
