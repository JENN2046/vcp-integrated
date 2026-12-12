'use strict';

const { failure } = require('../core/store');

const wireId = value => typeof value === 'string' && /^[!-~]{1,256}$/.test(value);
const token = value => typeof value === 'string' && /^[!-~]{32,512}$/.test(value);
const invalid = () => failure('JSO_DINGTALK_STARTUP_CONFIG_INVALID');
const unavailable = () => failure('JSO_DINGTALK_PLANNER_UNAVAILABLE', 503);

function instantMs(value) {
    if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) throw unavailable();
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) throw unavailable();
    return ms;
}

// Turn UTC instants into local, offset-bearing facts before the model sees them.
function scheduleTimeFormatter(timeZone) {
    const format = new Intl.DateTimeFormat('en-GB', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit',
        hourCycle: 'h23', timeZoneName: 'longOffset'
    });
    return instant => {
        const parts = Object.fromEntries(format.formatToParts(instantMs(instant))
            .filter(part => part.type !== 'literal').map(part => [part.type, part.value]));
        const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.slice(3);
        return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
    };
}

function jsoDingTalkStartupConfig(env, {
    sdk, streamFetch, plannerFetch = globalThis.fetch, clock = () => new Date()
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

    const application = env.VCP_JSO_DINGTALK_APPLICATION_URL;
    if (application !== undefined) {
        const url = URL.parse(application);
        if (!url || url.protocol !== 'https:' || url.pathname !== '/api/v3/studio-coordination/shooting-entry' ||
            url.href !== url.origin + url.pathname || url.href !== application) throw invalid();
    }

    const statusUrl = env.VCP_JSO_DINGTALK_SHOOTING_STATUS_URL;
    if (statusUrl !== undefined && statusUrl !== endpoint.origin + '/internal/studio-shooting/status') throw invalid();

    let rows;
    try { rows = JSON.parse(env.VCP_JSO_DINGTALK_MEMBERS); }
    catch { throw invalid(); }
    if (!Array.isArray(rows) || !rows.length) throw invalid();
    const planners = new Map();
    const tokens = new Set();
    const statusTokens = new Set();
    const members = rows.map(row => {
        const { senderStaffId, senderId, conversationId, resourceId, plannerToken, shootingStatusToken } = row ?? {};
        if (![senderStaffId, senderId, conversationId, resourceId].every(wireId) ||
            !token(plannerToken) || tokens.has(plannerToken) || planners.has(senderStaffId)) throw invalid();
        if (shootingStatusToken !== undefined && (!statusUrl || typeof shootingStatusToken !== 'string' ||
            !/^[A-Za-z0-9_-]{43,128}$/u.test(shootingStatusToken) || statusTokens.has(shootingStatusToken))) throw invalid();
        tokens.add(plannerToken);
        if (shootingStatusToken) statusTokens.add(shootingStatusToken);
        planners.set(senderStaffId, { resourceId, plannerToken, shootingStatusToken });
        return { senderStaffId, senderId, conversationId };
    });
    if ([...statusTokens].some(value => tokens.has(value))) throw invalid();

    async function readShootingStatus(intakeId, credential, signal) {
        if (!statusUrl || !credential || typeof intakeId !== 'string' ||
            !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(intakeId)) return null;
        signal.throwIfAborted();
        const response = await plannerFetch(statusUrl, { method: 'POST', redirect: 'error', signal,
            headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' },
            body: JSON.stringify({ id: intakeId }) });
        if (response.status === 404) return { id: intakeId, state: 'not_found' };
        if (!response.ok) throw unavailable();
        const value = await response.json();
        if (value?.ok !== true || value.id !== intakeId ||
            !['received','approved','scheduled','order_closed','review_required','review_unknown'].includes(value.state)) throw unavailable();
        return { id: intakeId, state: value.state, ...(wireId(value.orderId) && { orderId: value.orderId }),
            ...(value.state === 'order_closed' && value.shootingCompleted === true && { shootingCompleted: true }),
            ...(['partially_ready','delivered'].includes(value.delivery) && { delivery: value.delivery }) };
    }

    async function readPlanner({ userId }, signal, { intakeId } = {}) {
        const binding = planners.get(userId);
        if (!binding) throw unavailable();
        const { resourceId, plannerToken, shootingStatusToken } = binding;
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
            const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone }).format;
            const date = localDate(clock());
            // Advance the local calendar date, independent of the length of the local day.
            const tomorrow = new Date(Date.parse(date) + 86400000).toISOString().slice(0, 10);
            const calendar = await read('preview_calendar', { resourceId, startDate: date, endDate: tomorrow });
            if (calendar.resourceId !== resourceId || calendar.businessTimeZone !== timeZone ||
                calendar.days?.length !== 2 || [date, tomorrow].some((day, i) =>
                    calendar.days[i]?.date !== day || !Array.isArray(calendar.days[i].windows))) throw unavailable();
            const local = scheduleTimeFormatter(timeZone);
            const localWindows = windows => windows.map(window => ({
                ...window, start: local(window.start), end: local(window.end)
            }));
            // read_state spans the entire resource history. Keep only occupancy intersecting
            // these two local days, including the last occupied millisecond of a trailing buffer.
            const sessions = [];
            for (const { scheduleItemId, plannedStart, plannedEnd, bufferAfterMinutes, status, lockStatus } of state.sessions) {
                if (status === 'cancelled') continue;
                const start = instantMs(plannedStart), end = instantMs(plannedEnd);
                // Unknown legacy buffers may span up to JSO's schema bound. Preserve null in the facts.
                const buffer = bufferAfterMinutes ?? 1440;
                if (start >= end || !Number.isInteger(buffer) || buffer < 0 || buffer > 1440) throw unavailable();
                if (localDate(start) > tomorrow || localDate(end + buffer * 60000 - 1) < date) continue;
                sessions.push({ scheduleItemId, resourceId, plannedStart: local(plannedStart), plannedEnd: local(plannedEnd),
                    bufferAfterMinutes, status, lockStatus });
            }
            const shootingStatus = await readShootingStatus(intakeId, shootingStatusToken, signal);
            return { resource: state.resources[0], date, businessTimeZone: timeZone, sessions,
                ...(shootingStatus && { shootingStatus }),
                ...(application && { shootingApplication: { url: application, reservation: 'not_created_by_submission' } }),
                windows: localWindows(calendar.days[0].windows),
                tomorrow: { date: tomorrow, windows: localWindows(calendar.days[1].windows) } };
        } catch { throw unavailable(); }
    }
    return { owner, seed, corpId, robotCode, chatbotUserId, members, readPlanner,
        stream: { clientId, clientSecret, sdk: sdk ?? require('dingtalk-stream/dist/index.cjs'), fetch: streamFetch } };
}

module.exports = { jsoDingTalkStartupConfig };
