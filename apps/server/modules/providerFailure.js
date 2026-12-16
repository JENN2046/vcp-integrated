'use strict';

const requestHeaders = ['x-newapi-request-id', 'x-request-id', 'request-id', 'x-tt-logid'];
const quota = new Set(['insufficient_quota','insufficient_user_quota','quota_exceeded','billing_hard_limit_reached']);
const contextLimit = new Set(['context_length_exceeded','max_context_length_exceeded','context_window_exceeded']);
const lengthFinish = new Set(['length','max_tokens','max_output_tokens','model_context_window_exceeded']);
const rate = new Set(['rate_limit_exceeded','too_many_requests','rate_limit_reached','requests_limit_reached']);
const dns = new Set(['ENOTFOUND','EAI_AGAIN','EAI_FAIL','ENODATA']);
const network = new Set(['ECONNRESET','ECONNREFUSED','ENETUNREACH','EHOSTUNREACH','EPIPE','ETIMEDOUT','ECONNABORTED','UND_ERR_CONNECT_TIMEOUT']);
const tls = /^(?:ERR_TLS_[A-Z_]+|CERT_(?:HAS_EXPIRED|NOT_YET_VALID)|UNABLE_TO_(?:VERIFY_LEAF_SIGNATURE|GET_ISSUER_CERT(?:_LOCALLY)?)|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)$/;
const ms = n => Number.isFinite(n) && n >= 0 ? Math.min(2147483647, Math.round(n)) : null;
const tokenLimit = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
function requestId(headers) {
    for (const name of requestHeaders) {
        const value = headers?.get(name);
        if (/^[A-Za-z0-9][A-Za-z0-9_-]{7,95}$/.test(value || '') && !/^(?:sk[-_]|Bearer|eyJ)/i.test(value)) return value;
    }
    return null;
}
// Provider error bodies are a source of recognized categorical codes only.
// A small bounded peek of a cloned body cannot delay the Work indefinitely.
async function providerCode(response) {
    let timer, source;
    try {
        source = response.clone().body;
        if(!source) return null;
        const chunks = [];
        let size = 0;
        const read = (async () => {
            for await (const chunk of source) {
                if ((size += chunk.length) > 4096) return null;
                chunks.push(chunk);
            }
            const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (typeof v?.error?.code === 'string') return v.error.code.toLowerCase();
            if (v?.error === 'UPSTREAM_UNCONFIRMED') return 'upstream_unconfirmed';
            return null;
        })().catch(() => null);
        return await Promise.race([read, new Promise(resolve => {timer = setTimeout(resolve, 300, null);})]);
    } catch { return null; }
    finally { clearTimeout(timer); source?.destroy(); }
}
function issue(category, layer, values={}) {
    return { category, layer, status: values.status ?? null, elapsedMs: ms(values.elapsedMs),
        limitMs: ms(values.limitMs), observedTokens: tokenLimit(values.observedTokens),
        limitTokens: tokenLimit(values.limitTokens), requestId: values.requestId || null };
}
async function upstream(response, elapsedMs) {
    const code = await providerCode(response);
    const status = response.status;
    const category = code === 'upstream_unconfirmed' ? 'upstream_unconfirmed'
        : quota.has(code) ? 'upstream_quota'
        : rate.has(code) ? 'upstream_rate_limit'
        : contextLimit.has(code) ? 'upstream_context_limit'
        : status === 429 ? 'upstream_429_unspecified'
        : status === 408 || status === 504 ? 'upstream_timeout'
        : 'upstream_http_error';
    return issue(category, 'provider_http', { status, elapsedMs, requestId: requestId(response.headers) });
}
function transportCategory(error) {
    const code = error?.code || error?.cause?.code;
    return dns.has(code) ? 'network_dns'
        : tls.test(code || '') ? 'network_tls'
        : network.has(code) ? 'network_connection' : 'upstream_unconfirmed';
}
function transport(error, { timeout, elapsedMs, limitMs }) {
    if (timeout) return issue('local_headers_timeout', 'core_provider_headers', { elapsedMs, limitMs });
    return issue(transportCategory(error), 'provider_transport', { elapsedMs });
}
function termination(text, response, elapsedMs) {
    let result;
    try { result = JSON.parse(text); } catch { return null; }
    const choice = result?.choices?.[0];
    const reasons = [choice?.native_finish_reason, choice?.finish_reason];
    const specific = reasons.find(code => code !== 'length' && lengthFinish.has(code));
    if (!specific && !reasons.includes('length')) return null;
    const category = specific === 'model_context_window_exceeded' ? 'upstream_context_limit'
        : specific ? 'upstream_output_limit' : 'upstream_length_limit';
    return issue(category, 'provider_result', { status: response.status, elapsedMs,
        observedTokens: result?.usage?.completion_tokens, requestId: requestId(response.headers) });
}
function unusable(category,response,elapsedMs) {
    return issue(category,'provider_result',{status:response.status,elapsedMs,requestId:requestId(response.headers)});
}
function bodyRead(error, response, elapsedMs) {
    return issue(transportCategory(error), 'provider_body', { status: response.status, elapsedMs,
        requestId: requestId(response.headers) });
}
function localBudget(values) {
    return issue('local_context_budget', 'vcp_context_budget', values);
}
function deadline(elapsedMs, limitMs) {
    return issue('local_grant_deadline', 'r3_signed_deadline', { elapsedMs, limitMs });
}
function interrupted() {
    return { ...issue('host_interrupted', 'core_runtime'), fallback:'withheld' };
}
function unsettled() {
    return { ...issue('work_outcome_unconfirmed','r3_work'), fallback:'withheld' };
}
function missing() {
    return issue('upstream_unconfirmed', 'provider_result');
}
function safeTracking(value, credential) {
    return value.requestId && value.requestId === credential ? { ...value, requestId: null } : value;
}
function explain(d) {
    const labels = {
        local_headers_timeout: '本地等待模型响应头已到时限；没有收到可核实的上游响应，不能确认上游内部原因。',
        local_grant_deadline: '这次签署的执行期限已到；没有收到可核实的最终答复。',
        local_context_budget: 'VCP 本地上下文预算超限，未发出这一轮。',
        upstream_quota: '上游明确返回额度不足。',
        upstream_rate_limit: '上游明确返回请求过快或达到速率限制。',
        upstream_429_unspecified: '上游返回 HTTP 429，但没有说明是速率限制还是额度不足。',
        upstream_timeout: '上游明确返回请求超时。',
        upstream_context_limit: '上游明确报告超过其上下文上限。',
        upstream_output_limit: '上游明确报告触到生成输出上限，未生成完整答复。',
        upstream_length_limit: '上游明确按长度上限停止，没有说明是上下文还是输出额度。',
        upstream_empty_body: '上游返回 HTTP '+d.status+'，但正文是空的。',
        upstream_empty_reply: '上游没有返回可用的正文。',
        upstream_reasoning_only: '上游只返回了思考内容，没有可见正文。',
        upstream_invalid_reply: '上游返回了无效的 JSON 正文。',
        upstream_invalid_envelope: '上游正文不符合模型回复格式。',
        work_outcome_unconfirmed: '这次没有可确认的最终结果。',
        upstream_http_error: '上游返回错误。',
        network_dns: '连接模型服务时遇到 DNS 解析错误。',
        network_tls: '连接模型服务时遇到 TLS 校验错误。',
        network_connection: '连接模型服务时遇到网络连接错误。',
        host_interrupted: 'VCP 在归档最终回复前中断，无法确认上游是否返回。',
        upstream_unconfirmed: '没有收到可确认的模型结果；上游原因未知。'
    };
    const detail = [];
    if (d.layer === 'provider_body') detail.push('已收到响应头，但没有读到完整正文');
    if (d.status !== null && !['upstream_429_unspecified','upstream_empty_body'].includes(d.category)) detail.push('HTTP '+d.status);
    if (d.elapsedMs !== null) detail.push('已等 '+d.elapsedMs+' ms');
    if (d.limitMs !== null) detail.push('时限 '+d.limitMs+' ms');
    if (d.limitTokens !== null) detail.push('估计 '+d.observedTokens+' / '+d.limitTokens+' token');
    else if (d.observedTokens !== null) detail.push('上游报告输出 '+d.observedTokens+' token');
    detail.push(d.requestId ? '上游请求号 '+d.requestId : '无上游请求号');
    if(d.fallback==='not_authorized')detail.push('本次没有已签署备援');
    if(d.fallback==='exhausted')detail.push('本次已用完签署的备援');
    if(d.fallback==='withheld')detail.push('不符合安全切换条件');
    return (labels[d.category] || labels.upstream_unconfirmed)+'（'+detail.join('，')+'）';
}
module.exports = { upstream, transport, bodyRead, termination, unusable, localBudget, deadline, interrupted, unsettled, missing, safeTracking, explain };
