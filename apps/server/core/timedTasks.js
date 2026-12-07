'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { taskPath, writeJson } = require('../modules/asyncResultStore');
const { assertSafePath } = require('../modules/safeFilePath');
const { failure } = require('./store');
const execution = require('../modules/requestExecutionContext');
const { createWorkAuthority, isDeniedBeforeEffect } = require('./nativeCapabilityGrants');

const name = 'SciCalculator';
const identifier = /^core-timed-[a-f0-9]{64}$/;
const requestPattern = /^[A-Za-z0-9_-]{16,100}$/;
const arithmetic = /^\d{1,5}[+*-]\d{1,5}$/;
const identify = (conversation, principal, requestId) => 'core-timed-' + createHash('sha256')
    .update(JSON.stringify([conversation, principal, requestId])).digest('hex');

async function load(root, id) {
    const file = taskPath(root, id);
    await assertSafePath(root, file);
    try { return JSON.parse(await fs.readFile(file, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function createTimedTasks({ queue, results, pluginManager, resolveTopic, findWork, findInvocation, readNativeGrants, nativeContext, recordDispatch, settleDispatch, observe, canDispatch = () => true, now = Date.now }) {
    const running = new Map();
    const pendingApprovals = new Map();
    const taskKey = task => identify(task.conversation, task.principal, task.requestId);
    const project = (task, receipt) => ({
        taskId: task.taskId, scheduledAt: task.scheduledLocalTime, tool: task.tool_call.tool_name,
        state: receipt?.state === 'executing' && !running.has(task.taskId) ? 'unknown' : receipt?.state || 'scheduled',
        ...(receipt?.state === 'returned' && { result: receipt.result }),
        ...(receipt?.code && { code: receipt.code })
    });
    function approved(args) {
        const plugin = pluginManager.getPlugin(name);
        if (plugin?.pluginType !== 'synchronous' || plugin.communication?.protocol !== 'stdio' ||
            plugin.requiresAdmin || plugin.isDistributed || !pluginManager.toolApprovalManager ||
            pluginManager.toolApprovalManager.getApprovalDecision(name, args).requiresApproval !== false) {
            throw failure('CORE_TIMED_TOOL_NOT_AUTHORIZED', 403);
        }
    }
    async function find(topic, actor, id) {
        if (!identifier.test(id)) throw failure('CORE_TIMED_TASK_NOT_FOUND', 404);
        const task = await load(queue, id);
        if (!task || task.taskId !== id || taskKey(task) !== id ||
            task.principal !== actor.principal || task.conversation !== topic.key) {
            throw failure('CORE_TIMED_TASK_NOT_FOUND', 404);
        }
        return task;
    }
    async function executeNative(task, signal) {
        const work = findWork(task.workId);
        const topic = work && resolveTopic(work);
        if (!topic || work.principal !== task.principal || work.conversation_id !== task.conversation) {
            return { state: 'rejected', code: 'WORK_AUTHORITY_REVOKED' };
        }
        const invocation = findInvocation?.(task.requestId, work.id);
        if (invocation?.status !== 'returned' || invocation.plugin_name !== task.tool_call.tool_name) {
            return { state: 'unknown', code: 'CORE_TIMED_ADMISSION_UNCONFIRMED' };
        }
        const config = JSON.parse(work.frozen_config_json);
        const fence = () => {
            const fresh = findWork(work.id);
            if (!canDispatch() || !fresh || ['cancelled','cancelling','failed','review_required','review_released'].includes(fresh.status) ||
                !resolveTopic(fresh)) throw failure('WORK_AUTHORITY_REVOKED', 403);
        };
        let attempted = false;
        let settled;
        const { timely_contact: timelyContact, ...args } = task.tool_call.arguments;
        args.__vcp_timed_call = { taskId: task.taskId, requestedAt: task.createdAt,
            scheduledFor: task.scheduledLocalTime, triggeredAt: new Date(now()).toISOString(),
            originalTimelyContact: timelyContact, source: task.requestor };
        try {
            fence();
            const result = await execution.runCoreTurn({
                ...nativeContext?.(work, topic, signal, fence),
                workId: work.id, requestId: task.taskId, workspace: topic.workspace,
                clientKind: topic.actor?.kind, signal, fence,
                bridge: {
                    onToolDispatch(identity) {
                        fence();
                        recordDispatch?.(work, identity);
                        attempted = true;
                    },
                    onToolSettled(receipt) {
                        settleDispatch?.(work, receipt);
                        settled = receipt;
                    }
                },
                observe: (type, payload) => {
                    const event = { ...payload, workId: work.id, taskId: task.taskId };
                    if (type === 'approval_requested') pendingApprovals.set(payload.hostApprovalRequestId, { key: topic.key, event });
                    if (type === 'approval_settled') pendingApprovals.delete(payload.hostApprovalRequestId);
                    observe?.(topic.key, type, event);
                },
                coreNativeAuthority: createWorkAuthority(readNativeGrants, topic.workspace,
                    topic.ownerId, fence, { kind: 'owner', alias: config.agentAlias })
            }, () => pluginManager.processToolCall(task.tool_call.tool_name, args, null, 'scheduler'));
            if (!settled || settled.outcome !== 'returned') {
                return { state: 'rejected', code: settled?.errorCode || 'NATIVE_TOOL_REJECTED' };
            }
            return { state: 'returned', result };
        } catch (error) {
            if (!attempted || isDeniedBeforeEffect(error)) {
                return { state: 'rejected', code: error.code || 'NATIVE_TOOL_REJECTED' };
            }
            return { state: 'unknown', code: 'CORE_TIMED_RESULT_UNCONFIRMED' };
        }
    }

    // Read and settle already accepted calculator jobs from the prior release.
    async function executeLegacy(task) {
        const args = { expression: task.tool_call.arguments.expression };
        try {
            if (!resolveTopic({ principal: task.principal, conversation_id: task.conversation })) {
                throw failure('WORK_AUTHORITY_REVOKED', 403);
            }
            approved(args);
        } catch (error) {
            return { state: 'rejected', code: error.code || 'CORE_TIMED_TOOL_NOT_AUTHORIZED' };
        }
        try {
            const result = await pluginManager.processToolCall(name, args, null, 'scheduler');
            return { state: 'returned', result };
        } catch {
            return { state: 'unknown', code: 'CORE_TIMED_RESULT_UNCONFIRMED' };
        }
    }

    return {
        async scheduleNative(work, input, requestId) {
            const topic = findWork && canDispatch() && resolveTopic(work);
            if (!topic) throw failure('WORK_AUTHORITY_REVOKED', 403);
            const due = Date.parse(input.scheduledLocalTime);
            if (!requestPattern.test(requestId) || !Number.isFinite(due) || due <= now() ||
                !pluginManager.getPlugin(input.tool_call?.tool_name)) throw failure('INVALID_CORE_TIMED_TASK', 400);
            if (topic.ownerType !== 'agent') throw failure('CORE_GROUP_TIMED_TOOL_UNCONFIRMED', 409);
            const task = { ...input, taskId: identify(work.conversation_id, work.principal, requestId),
                principal: work.principal, conversation: work.conversation_id, requestId, workId: work.id };
            if (await writeJson(queue, taskPath(queue, task.taskId), task, { publishOnce: true, durable: true }) === 'conflict') {
                throw failure('CORE_TIMED_REQUEST_CONFLICT', 409);
            }
            return project(task, await load(results, task.taskId));
        },
        pendingApprovals(key) {
            return [...pendingApprovals.values()].filter(entry => entry.key === key).map(entry => entry.event);
        },
        async status(topic, actor, id) {
            return project(await find(topic, actor, id), await load(results, id));
        },
        async cancel(topic, actor, id, reauthorize = () => {}) {
            const task = await find(topic, actor, id);
            reauthorize();
            await writeJson(results, taskPath(results, id), { state: 'cancelled' }, { publishOnce: true, durable: true });
            return project(task, await load(results, id));
        },
        async execute(id) {
            if (!identifier.test(id) || !canDispatch()) return;
            const task = await load(queue, id);
            const due = Date.parse(task?.scheduledLocalTime);
            if (!task || taskKey(task) !== id || task.taskId !== id ||
                !Number.isFinite(due) || due > now() || !canDispatch()) return;
            if (!task.workId && (task.tool_call?.tool_name !== name ||
                typeof task.tool_call.arguments?.expression !== 'string' ||
                !arithmetic.test(task.tool_call.arguments.expression))) return;
            const resultPath = taskPath(results, id);
            if (await writeJson(results, resultPath, { state: 'executing' }, { publishOnce: true, durable: true }) !== 'published') return;
            const controller = new AbortController();
            const operation = (async () => {
                try {
                    const receipt = task.workId
                        ? await executeNative(task, controller.signal) : await executeLegacy(task);
                    await writeJson(results, resultPath, receipt, { durable: true });
                } finally {
                    running.delete(id);
                }
            })();
            running.set(id, { operation, controller });
            await operation;
        },
        async close() {
            const tasks = [...running.values()];
            for (const { controller } of tasks) controller.abort();
            await Promise.allSettled(tasks.map(({ operation }) => operation));
        }
    };
}

module.exports = { createTimedTasks, isCoreTimedTask: id => identifier.test(id) };
