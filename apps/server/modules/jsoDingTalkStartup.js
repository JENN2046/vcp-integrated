'use strict';

const { failure } = require('../core/store');

const wireId = value => typeof value === 'string' && /^[!-~]{1,256}$/.test(value);
const token = value => typeof value === 'string' && /^[!-~]{32,512}$/.test(value);
const invalid = () => failure('JSO_DINGTALK_STARTUP_CONFIG_INVALID');
const unavailable = () => failure('JSO_DINGTALK_PLANNER_UNAVAILABLE', 503);

function jsoDingTalkStartupConfig(env, {
    sdk, streamFetch, plannerFetch = globalThis.fetch, clock = () => new Date(), includeTomorrow = false
} = {}) {
    if (!env.VCP_CORE_DATA_DIR || (env.VCP_CORE_MODE && env.VCP_CORE_MODE !== 'local')) throw invalid();
    const { VCP_JSO_DINGTALK_OWNER: owner, VCP_JSO_DINGTALK_SEED: seed,
        VCP_JSO_DINGTALK_CORP_ID: corpId, VCP_JSO_DINGTALK_ROBOT_CODE: robotCode,
        VCP_JSO_DINGTALK_CHATBOT_USER_ID: chatbotUserId, VCP_JSO_DINGTALK_CLIENT_ID: clientId,
        VCP_JSO_DINGTALK_CLIENT_SECRET: clientSecret } = env;
    const endpoint = URL.parse(env.VCP_JSO_DINGTALK_PLANNER_URL ?? '');
    if (!endpoint || endpoint.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
        endpoint.pathname !== '/api/v2/agent/tools' || endpoint.username || endpoint.password ||
        endpoint.href !== endpoint.origin + endpoint.pathname ||
        ![owner, seed, corpId, robotCode, chatbotUserId, clientId, clientSecret].every(wireId)) throw invalid();

    let rows;
    try { rows = JSON.parse(env.VCP_JSO_DINGTALK_MEMBERS); }
    catch { throw invalid(); }
    if (!Array.isArray(rows) || !rows.length) throw invalid();
    const planners = new Map();
    const tokens = new Set();
    const members = rows.map(row => {
        const { senderStaffId, senderId, conversationId, resourceId, plannerToken } = row ?? {};
        if (![senderStaffId, senderId, conversationId, resourceId].every(wireId) ||
            !token(plannerToken) || tokens.has(plannerToken) || planners.has(senderStaffId)) throw invalid();
        tokens.add(plannerToken);
        planners.set(senderStaffId, { resourceId, plannerToken });
        return { senderStaffId, senderId, conversationId };
    });

    async function readPlanner({ userId }, signal) {
        const binding = planners.get(userId);
        if (!binding) throw unavailable();
        const { resourceId, plannerToken } = binding;
        async function read(command, args) {
            signal.throwIfAborted();
            const response = await plannerFetch(endpoint.href, {
                method: 'POST', redirect: 'error', signal,
                headers: { authorization: 'Bearer ' + plannerToken, 'content-type': 'application/json' },
                body: JSON.stringify({ command, payload_json: JSON.stringify(args) })
            });
            if (!response.ok) throw unavailable();
            const value = await response.json();
            if (value?.ok !== true || value.agent?.mode !== 'planner' || value.agent?.action !== command) throw unavailable();
            return value;
        }
        try {
            const state = await read('read_state', { resourceScope: [resourceId] });
            if (state.resources?.length !== 1 || state.resources[0]?.resourceId !== resourceId ||
                !Array.isArray(state.sessions) || !state.sessions.every(item => item?.resourceId === resourceId) ||
                typeof state.activeConfig?.businessTimeZone !== 'string') throw unavailable();
            const timeZone = state.activeConfig.businessTimeZone;
            const date = new Intl.DateTimeFormat('sv-SE', { timeZone }).format(clock());
            // Advance the local calendar date, independent of the length of the local day.
            const tomorrow = includeTomorrow ? new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10) : null;
            const dates = tomorrow ? [date, tomorrow] : [date];
            const calendar = await read('preview_calendar', { resourceId, startDate: date, endDate: dates.at(-1) });
            if (calendar.resourceId !== resourceId || (tomorrow && calendar.businessTimeZone !== timeZone) ||
                calendar.days?.length !== dates.length || dates.some((day, i) =>
                    calendar.days[i]?.date !== day || !Array.isArray(calendar.days[i].windows))) throw unavailable();
            return { resource: state.resources[0], sessions: state.sessions, date, windows: calendar.days[0].windows,
                ...(tomorrow && { businessTimeZone: timeZone, tomorrow: { date: tomorrow, windows: calendar.days[1].windows } }) };
        } catch { throw unavailable(); }
    }
    return { owner, seed, corpId, robotCode, chatbotUserId, members, readPlanner,
        stream: { clientId, clientSecret, sdk: sdk ?? require('dingtalk-stream/dist/index.cjs'), fetch: streamFetch } };
}

module.exports = { jsoDingTalkStartupConfig };
