'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { taskPath, writeJson } = require('../modules/asyncResultStore');
const { assertSafePath } = require('../modules/safeFilePath');
const { failure } = require('./store');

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

function createTimedTasks({ queue, results, pluginManager, resolveTopic, canDispatch = () => true, now = Date.now }) {
    const running = new Set();
    const taskKey = task => identify(task.conversation, task.principal, task.requestId);
    const project = (task, receipt) => ({
        taskId: task.taskId, scheduledAt: task.scheduledLocalTime, tool: name,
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
    return {
        async schedule(topic, actor, body) {
            if (Object.keys(body || {}).sort().join(',') !== 'at,expression,requestId,tool' ||
                !requestPattern.test(body.requestId) || body.tool !== name ||
                typeof body.expression !== 'string' || !arithmetic.test(body.expression) ||
                !Number.isSafeInteger(body.at) || Math.abs(body.at) > 8640000000000000) {
                throw failure('INVALID_CORE_TIMED_TASK', 400);
            }
            const taskId = identify(topic.key, actor.principal, body.requestId);
            const task = {
                taskId, scheduledLocalTime: new Date(body.at).toISOString(), principal: actor.principal,
                conversation: topic.key, requestId: body.requestId,
                tool_call: { tool_name: name, arguments: { expression: body.expression } }
            };
            const previous = await load(queue, taskId);
            if (!previous) {
                if (body.at < now() + 1000 || body.at > now() + 86400000) throw failure('INVALID_CORE_TIMED_TASK', 400);
                approved(task.tool_call.arguments);
            }
            if (await writeJson(queue, taskPath(queue, taskId), task, { publishOnce: true }) === 'conflict') {
                throw failure('CORE_TIMED_REQUEST_CONFLICT', 409);
            }
            return project(task, await load(results, taskId));
        },
        async status(topic, actor, id) {
            return project(await find(topic, actor, id), await load(results, id));
        },
        async cancel(topic, actor, id) {
            const task = await find(topic, actor, id);
            await writeJson(results, taskPath(results, id), { state: 'cancelled' }, { publishOnce: true });
            return project(task, await load(results, id));
        },
        async execute(id) {
            if (!identifier.test(id) || !canDispatch()) return;
            const task = await load(queue, id);
            const due = Date.parse(task?.scheduledLocalTime);
            if (!task || taskKey(task) !== id || task.taskId !== id || task.tool_call?.tool_name !== name ||
                !Number.isFinite(due) || due > now() || !canDispatch() || typeof task.tool_call.arguments?.expression !== 'string' ||
                !arithmetic.test(task.tool_call.arguments.expression)) return;
            const resultPath = taskPath(results, id);
            if (await writeJson(results, resultPath, { state: 'executing' }, { publishOnce: true }) !== 'published') return;
            running.add(id);
            try {
                const args = { expression: task.tool_call.arguments.expression };
                let receipt;
                const actor = resolveTopic({ principal: task.principal, conversation_id: task.conversation });
                try {
                    if (!actor) throw failure('WORK_AUTHORITY_REVOKED', 403);
                    approved(args);
                } catch (error) {
                    receipt = { state: 'rejected', code: error.code || 'CORE_TIMED_TOOL_NOT_AUTHORIZED' };
                }
                if (!receipt) {
                    try {
                        receipt = { state: 'returned', result: await pluginManager.processToolCall(name, args, null, 'scheduler') };
                    } catch {
                        receipt = { state: 'unknown', code: 'CORE_TIMED_RESULT_UNCONFIRMED' };
                    }
                }
                await writeJson(results, resultPath, receipt);
            } finally {
                running.delete(id);
            }
        }
    };
}

module.exports = { createTimedTasks, isCoreTimedTask: id => identifier.test(id) };
