'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { createModelTrajectoryRecorder } = require('@vcp/core-rules/trajectory');
const { maskString, normalizeConfig, isSensitiveKey } = require('./toolResultPrivacyGuard');
const { extractReasoningText } = require('./reasoningContentAdapter');
const { hasResidentProposalSurface } = require('./vcpLoop/residentPresentation');

const BACKGROUND = 'r3:metadata';
const MAX_RECORDS = 200;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const PARAMS = ['model', 'stream', 'stream_options', 'temperature', 'top_p', 'max_tokens',
    'max_completion_tokens', 'presence_penalty', 'frequency_penalty', 'seed', 'reasoning_effort',
    'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'stop'];
const responses = new WeakMap();
const sensitiveField = key => isSensitiveKey(key) || /api[-_]?key|authorization|password|cookie|^vcp_ephemeral_/i.test(key);
const privacy = normalizeConfig({ enabled: true, preservePrefix: 0, preserveSuffix: 0, minSecretLength: 4 });
const privateField = '(?:api[-_]?key|[\\w-]*secret|authorization|password|passwd|pwd|credential[s]?|private[-_]?key|bearer|(?:(?:access|refresh|auth)[-_]?)?token|(?:set[-_]?)?cookie)';
const jsonString = '"(?:\\\\.|[^"\\\\])*"';
const jsonSecret = new RegExp('("' + privateField + '"\\s*:\\s*)' + jsonString, 'gi');
const vcpSecret = new RegExp('(^[ \\t]*' + privateField + '[ \\t]*:[ \\t]*「始」)[\\s\\S]*?(「末」|(?![\\s\\S]))', 'gim');
const bearerSecret = /\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi;
const urlSecret = /\b(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi;
const querySecret = new RegExp('([?&]' + privateField + '=)[^#&\\s"<>]+', 'gi');

function redact(text, credential) {
    if (typeof text !== 'string') return text;
    if (credential) text = text.replaceAll(credential, '[REDACTED]');
    return maskString(text, privacy).replace(jsonSecret, '$1"[REDACTED]"')
        .replace(vcpSecret, '$1[REDACTED]$2')
        .replace(bearerSecret, 'Bearer [REDACTED]')
        .replace(urlSecret, '$1[REDACTED]@')
        .replace(querySecret, '$1[REDACTED]')
        .replace(/(\/pw=)[^/\s"'<>?#]+(?=\/(?:images?|files?)\/)/gi, '$1[REDACTED]');
}

function sanitizedJson(value, scrub) {
    return JSON.parse(JSON.stringify(value, (key, item) => sensitiveField(key) ? undefined : scrub(item)));
}

function openTrajectory(directory, storageId) {
    const trajectoryKey = (topicKey, principal) => createHash('sha256')
        .update(JSON.stringify([storageId, topicKey, principal])).digest('hex');
    const rootDir = path.join(directory, 'ModelTrajectory');
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(rootDir);
    if (!stat.isDirectory() || (process.platform !== 'win32' &&
        (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))) {
        throw Error('CORE_TRAJECTORY_DIRECTORY_INVALID');
    }
    const recorder = createModelTrajectoryRecorder({ rootDir, maxRecords: MAX_RECORDS, recordPending: true });
    return {
        flush: recorder.flush,
        scope(topic, work, agent, replyMessageId) {
            const activity = topic.actor?.kind === 'activity';
            if (activity || topic.actor?.kind === 'commitment') {
                const topicKey = activity ? topic.grantTopic : topic.key;
                if (!topicKey || work?.principal !== topic.actor.principal || !work.principal.startsWith('r3:')) return;
                return {
                    recorder, sessionKey: trajectoryKey(topicKey, BACKGROUND), metadataOnly: true,
                    source: { topicKey, workId: work.id, kind: activity ? 'activity' : 'commitment',
                        displayLabel: activity ? '自主活动' : '长期责任', metadataOnly: true,
                        ...(!activity && replyMessageId && {replyMessageId}) }
                };
            }
            // Keep the original per-device files. Sharing is resolved only at read time.
            if (topic.actor?.kind !== 'desktop') return;
            return {
                recorder,
                sessionKey: trajectoryKey(topic.key, topic.actor.principal),
                source: { ...agent, workId: work?.id, topicId: topic.topicId, topicKey: topic.key,
                    ownerType: topic.ownerType, ownerId: topic.ownerId, replyMessageId }
            };
        },
        async list(topic, actor, limit, replyId, peers = [], owner = false) {
            const rows = [];
            let truncated = false;
            for (const principal of [actor.principal, ...peers, ...(owner ? [BACKGROUND] : [])]) {
                const key = trajectoryKey(topic.key, principal);
                const page = await recorder.list(key, { limit: MAX_RECORDS });
                truncated ||= page.truncated;
                for (const row of page.records) {
                    if (row.source?.topicKey !== topic.key) continue;
                    rows.push({row, key, peer: principal !== BACKGROUND && principal !== actor.principal});
                }
            }
            rows.sort((a,b) => a.row.startedAt - b.row.startedAt || a.row.id.localeCompare(b.row.id));
            let bytes = 0;
            let omitted = false;
            const records = [];
            const candidates = replyId ? rows.filter(({row}) => row.source.replyMessageId === replyId) : rows;
            for (const {row,key,peer} of candidates.slice(-limit).reverse()) {
                const record = { ...row, ...(peer && {otherDesktop:true}), replyMessageId: row.source.replyMessageId };
                if (row.status === 'running' && !recorder.isPending(key, row.id)) {
                    record.status = 'error';
                    record.error = { name: 'Interrupted', message: '上次运行未留下完整的模型响应。' };
                }
                let size = Buffer.byteLength(JSON.stringify(record));
                if (size > MAX_PAGE_BYTES) {
                    record.request = { messages: [], omittedMessages: record.request.messages.length };
                    omitted = true;
                    size = Buffer.byteLength(JSON.stringify(record));
                }
                if (bytes + size > MAX_PAGE_BYTES) {
                    omitted = true;
                    continue;
                }
                bytes += size;
                records.unshift(record);
            }
            return {
                records,
                total: candidates.length,
                truncated: truncated || omitted || records.length < candidates.length,
                earliestAt: rows[0]?.row.startedAt
            };
        }
    };
}

function beginAttempt(scope, bodyText) {
    if (!scope) return;
    try {
        const body = JSON.parse(bodyText);
        // Project BEFORE begin/chunk/finish. Even pending and compacted rows
        // must never receive the packet, choice, tool arguments or provider text.
        if (scope.metadataOnly || require('./requestExecutionContext').authExpanded()) {
            const model = typeof body.model === 'string' ? redact(body.model, scope.credential) : '';
            const call = scope.recorder.begin({ sessionKey: scope.sessionKey, source: scope.source,
                model, showPendingResponse: false });
            const attempt = { call, pending: scope.pending, metadataOnly: true };
            scope.pending.add(attempt);
            return attempt;
        }
        // Resident challenges and proposals use the native transient presentation path.
        if (hasResidentProposalSurface(body.messages)) return;
        const scrub = value => redact(value, scope.credential);
        const sanitized = sanitizedJson(body, scrub);
        const { messages, model } = sanitized;
        const params = Object.fromEntries(PARAMS.filter(key => Object.hasOwn(sanitized, key))
            .map(key => [key, sanitized[key]]));
        const call = scope.recorder.begin({ sessionKey: scope.sessionKey, source: scope.source, requestId: body.requestId || scope.requestId, model, params, messages, redactText: scrub, showPendingResponse: false });
        const attempt = { call, scrub, pending: scope.pending };
        scope.pending.add(attempt);
        return attempt;
    } catch { /* Diagnostics must not affect provider execution. */ }
}

function acceptResponse(attempt, response) {
    if (!attempt) return;
    if (!response.ok) finish(attempt, 'HTTP_' + response.status);
    else responses.set(response, attempt);
}

function finish(attempt, code, aborted = false, response, toolLimit = false) {
    if (!attempt || !attempt.pending.delete(attempt)) return;
    if (code && attempt.metadataOnly) code = 'PROVIDER_ATTEMPT_FAILED';
    attempt.call.finish({ response, aborted, toolLimit, ...(code && { error: { name: 'ProviderError', message: code } }) });
}

function safeCompletion(payload, attempt, field) {
    const choice = payload?.choices?.[0];
    if (attempt.metadataOnly) {
        const reason = choice?.finish_reason;
        const finish = ['stop', 'length', 'tool_calls', 'function_call', 'content_filter'].includes(reason);
        // The native recorder normalizes usage to numeric counters only.
        return { usage: payload?.usage, choices: finish ? [{ finish_reason: reason }] : [] };
    }
    const part = choice?.[field];
    const reasoning = [part?.reasoning_content, part?.reasoning].find(value => typeof value === 'string')
        ?? extractReasoningText(part);
    return sanitizedJson({
        model: payload?.model, usage: payload?.usage,
        choices: choice && [{
            finish_reason: choice.finish_reason,
            [field]: part && { content: part.content, reasoning_content: reasoning, tool_calls: part.tool_calls }
        }]
    // Delta strings may hold incomplete literals. Redact text on the recorder's
    // assembled response, so a split credential cannot slip through.
    }, field === 'delta' ? value => value : attempt.scrub);
}

function streamChunk(response, payload) {
    const attempt = responses.get(response);
    if (attempt && !payload?.error) {
        try { attempt.call.chunk(safeCompletion(payload, attempt, 'delta')); } catch { /* Ignore malformed frames. */ }
    }
}

function endStream(response, code, aborted, toolLimit) {
    const attempt = responses.get(response);
    responses.delete(response);
    finish(attempt, code, aborted, undefined, toolLimit);
}

function endNonStream(response, text, code, aborted, toolLimit) {
    const attempt = responses.get(response);
    responses.delete(response);
    if (!attempt) return;
    let completion;
    if (!code) {
        try {
            const payload = JSON.parse(text);
            if (payload?.error || !payload?.choices?.[0]?.message) code = 'UPSTREAM_RESPONSE_INVALID';
            else completion = safeCompletion(payload, attempt, 'message');
        } catch { code = 'UPSTREAM_RESPONSE_INVALID'; }
    }
    finish(attempt, code, aborted, completion, toolLimit);
}

module.exports = { openTrajectory, beginAttempt, acceptResponse, finish, streamChunk, endStream, endNonStream };
