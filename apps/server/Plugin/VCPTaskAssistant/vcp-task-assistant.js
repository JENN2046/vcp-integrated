// vcp-task-assistant.js — VCP任务派发中心 (hybridservice)

const path = require('path');
const { pluginDir, readOptional, withFileLock, replaceFile } = require('../../modules/pluginData');
const schedule = require('node-schedule');
const ForumEngine = require('./lib/forum-engine');
const agentAssistant = require('../AgentAssistant/AgentAssistant.js');

const DATA_FILE = path.join(pluginDir('VCPTaskAssistant'), 'task-center-data.json');
const MIN_INTERVAL_MINUTES = 10;
const MAX_HISTORY = 200;
const DEFAULT_FORUM_PROMPT = `[论坛小助手:]现在是论坛时间~ 你可以选择分享一个感兴趣的话题/趣味性话题/亦或者分享一些互联网新鲜事/或者发起一个最近几天想要讨论的话题作为新帖子；或者单纯只是先阅读一些别人的你感兴趣帖子，然后做出你的回复(先读帖再回复是好习惯)~

以下是完整的论坛帖子列表:
{{forum_post_list}}`;

let VCP_PORT = '8080';
let VCP_KEY = '';
let PROJECT_BASE_PATH = '';
let DEBUG_MODE = false;

let taskCenterData = createDefaultData();
let activeTimers = new Map();
let forumEngine = null;

function createDefaultData() {
    return {
        version: 1,
        globalEnabled: false,
        settings: {
            maxHistory: MAX_HISTORY
        },
        tasks: [],
        history: []
    };
}

function logDebug(message) {
    if (DEBUG_MODE) {
        console.log(`[TaskAssistant] ${message}`);
    }
}

/**
 * 广播状态更新 — 当前实现为日志输出。
 * 未来如需推送到前端可在此接入 WebSocket / SSE。
 */
function broadcastStatusUpdate() {
    logDebug('broadcastStatusUpdate: task state changed');
}

function slugify(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^\w\u4e00-\u9fa5-]+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '') || `task-${Date.now()}`;
}

function createTaskId(type, name) {
    return `task_${slugify(type)}_${slugify(name)}_${Date.now()}`;
}

function normalizeStringArray(list) {
    if (!Array.isArray(list)) return [];
    return list
        .map(item => String(item || '').trim())
        .filter(Boolean);
}

function createDefaultRuntime(input = {}) {
    return {
        running: !!input.running,
        lastRunTime: input.lastRunTime || null,
        lastFinishTime: input.lastFinishTime || null,
        lastResult: input.lastResult || null,
        lastError: input.lastError || null,
        lastDurationMs: Number.isFinite(input.lastDurationMs) ? input.lastDurationMs : null,
        runCount: parseInt(input.runCount, 10) || 0,
        successCount: parseInt(input.successCount, 10) || 0,
        errorCount: parseInt(input.errorCount, 10) || 0,
        nextRunTime: input.nextRunTime || null
    };
}

function normalizeSchedule(input = {}) {
    // 支持模式: interval (间隔), once (定时一次), manual (手动), cron (CRON表达式)
    const mode = ['interval', 'once', 'manual', 'cron'].includes(input.mode) ? input.mode : 'interval';
    return {
        mode,
        intervalMinutes: Math.max(parseInt(input.intervalMinutes, 10) || 60, MIN_INTERVAL_MINUTES),
        runAt: input.runAt || null,
        cronValue: input.cronValue || null,
        jitterSeconds: Math.max(parseInt(input.jitterSeconds, 10) || 0, 0)
    };
}

function normalizeDispatch(input = {}) {
    return {
        channel: String(input.channel || 'AgentAssistant').trim() || 'AgentAssistant',
        temporaryContact: input.temporaryContact !== false,
        // injectTools: normalizeStringArray(input.injectTools || []), // 已禁用：Agent 自身已知道可用工具，无需额外注入
        maid: String(input.maid || 'VCP系统').trim() || 'VCP系统',
        taskDelegation: !!input.taskDelegation
    };
}

function normalizeForumPayload(input = {}) {
    const placeholders = Array.isArray(input.availablePlaceholders) && input.availablePlaceholders.length
        ? input.availablePlaceholders
        : ['{{forum_post_list}}'];

    return {
        promptTemplate: String(input.promptTemplate || DEFAULT_FORUM_PROMPT),
        includeForumPostList: input.includeForumPostList !== false,
        forumListPlaceholder: String(input.forumListPlaceholder || '{{forum_post_list}}'),
        maxPosts: Math.max(parseInt(input.maxPosts, 10) || 200, 1),
        availablePlaceholders: placeholders
    };
}

function normalizeCustomPayload(input = {}) {
    return {
        promptTemplate: String(input.promptTemplate || ''),
        availablePlaceholders: Array.isArray(input.availablePlaceholders) ? input.availablePlaceholders : []
    };
}

function normalizeTask(input) {
    if (!input || typeof input !== 'object') return null;

    const type = ['forum_patrol', 'custom_prompt'].includes(input.type) ? input.type : 'forum_patrol';
    const name = String(input.name || '').trim() || '未命名任务';
    const targets = normalizeStringArray(input.targets?.agents || input.agents || []);
    const nowIso = new Date().toISOString();

    return {
        id: String(input.id || createTaskId(type, name)),
        name,
        type,
        enabled: input.enabled !== false,
        schedule: normalizeSchedule(input.schedule),
        targets: {
            agents: targets
        },
        dispatch: normalizeDispatch(input.dispatch),
        payload: type === 'custom_prompt'
            ? normalizeCustomPayload(input.payload)
            : normalizeForumPayload(input.payload),
        runtime: createDefaultRuntime(input.runtime),
        meta: {
            createdAt: input.meta?.createdAt || nowIso,
            updatedAt: nowIso
        }
    };
}

function getTaskById(taskId) {
    return taskCenterData.tasks.find(task => task.id === taskId) || null;
}

const BAK_FILE = DATA_FILE + '.bak';
const inFlight = new Set();
let revision;
let activation = 'unavailable';
let saveQueue = Promise.resolve();

function serial(operation) {
    const result = saveQueue.then(operation);
    saveQueue = result.catch(() => {});
    return result;
}

// Only new tasks may receive defaults. Never infer execution permissions,
// dispatch parameters or the previous execution outcome from a damaged file.
function validateTask(task) {
    const text = value => typeof value === 'string' && value.trim().length > 0;
    const positive = value => Number.isSafeInteger(value) && value > 0;
    const timing = task?.schedule;
    if (!text(task?.id) || !text(task.name) || typeof task.enabled !== 'boolean'
        || !['forum_patrol', 'custom_prompt'].includes(task.type)
        || !['once', 'interval', 'manual', 'cron'].includes(timing?.mode)
        || !Array.isArray(task.targets?.agents) || !task.targets.agents.length || !task.targets.agents.every(text)
        || typeof task.runtime?.running !== 'boolean'
        || !['runCount', 'successCount', 'errorCount'].every(key =>
            Number.isSafeInteger(task.runtime[key]) && task.runtime[key] >= 0)
        || !text(task.meta?.createdAt) || !text(task.meta?.updatedAt)
        || typeof task.dispatch?.temporaryContact !== 'boolean' || typeof task.dispatch.taskDelegation !== 'boolean'
        || !text(task.dispatch.maid) || !text(task.payload?.promptTemplate)
        || (task.type === 'forum_patrol' && (typeof task.payload.includeForumPostList !== 'boolean'
            || !positive(task.payload.maxPosts) || !text(task.payload.forumListPlaceholder)))) {
        throw Error('任务关键字段损坏，保留原件');
    }
    if (timing.mode === 'interval' && (!positive(timing.intervalMinutes) || timing.intervalMinutes < MIN_INTERVAL_MINUTES)) {
        throw Error('任务间隔无效');
    }
    if (timing.mode === 'once' && (!text(timing.runAt) || !Number.isFinite(Date.parse(timing.runAt)))) {
        throw Error('一次性任务必须指定有效执行时间');
    }
    if (timing.mode === 'cron') {
        if (!text(timing.cronValue)) throw Error('缺少 CRON 表达式');
        // Validate with the scheduler's own parser without registering a job.
        require('node:module').createRequire(require.resolve('node-schedule'))('cron-parser')
            .parseExpression(timing.cronValue);
    }
}

function validate(data) {
    if (data?.version !== 1 || !Array.isArray(data.tasks) || !Array.isArray(data.history)
        || typeof data.globalEnabled !== 'boolean' || !Number.isSafeInteger(data.settings?.maxHistory)
        || data.settings.maxHistory < 20) throw Error('任务数据损坏或版本冲突，保留原件');
    data.tasks.forEach(validateTask);
    if (new Set(data.tasks.map(t => t.id)).size !== data.tasks.length) throw Error('重复任务 ID，保留原件');
}

async function loadData() {
    stopAllTimers();
    activation = 'unavailable';
    revision = undefined;
    await withFileLock(DATA_FILE, async () => {
        let raw = await readOptional(DATA_FILE);
        if (raw === null) {
            if (process.env.VCP_PLUGIN_DATA_DIR && (await readOptional(path.join(__dirname, 'task-center-data.json')) !== null
                || await readOptional(path.join(__dirname, 'task-center-data.json.bak')) !== null)) throw Error('旧任务尚未迁移');
            if (await readOptional(BAK_FILE) !== null) throw Error('主文件缺失，请核对备份');
            raw = JSON.stringify(createDefaultData(), null, 2);
            await replaceFile(DATA_FILE, raw);
        }
        const parsed = JSON.parse(raw);
        validate(parsed);
        taskCenterData = parsed;
        revision = raw;
    });
    rebuildScheduler();
}

// All mutations, including execution receipts, read the latest committed version in FIFO order.
function saveData(change, reschedule = false) {
    return serial(async () => {
        if (revision === undefined) throw Error('任务存储不可用');
        const candidate = structuredClone(taskCenterData);
        const result = change(candidate);
        if (result?.skipped) return result;
        validate(candidate);
        candidate.history = candidate.history.slice(-candidate.settings.maxHistory);
        const text = JSON.stringify(candidate, null, 2);
        await withFileLock(DATA_FILE, async () => {
            if (await readOptional(DATA_FILE) !== revision) throw Error('任务版本冲突，请重新加载');
            await replaceFile(BAK_FILE, revision);
            await replaceFile(DATA_FILE, text);
        });
        revision = text;
        taskCenterData = candidate;
        if (reschedule) rebuildScheduler();
        return structuredClone(result);
    });
}

// Forum logic has been moved to lib/forum-engine.js

function renderPromptTemplate(template, replacements) {
    let result = String(template || '');
    for (const [key, value] of Object.entries(replacements || {})) {
        result = result.split(key).join(value);
    }
    return result;
}

const WAKEUP_TIMEOUT_MS = 180000; // 3分钟超时，防止无限挂起

async function wakeUpAgent(agentName, prompt, dispatchConfig = {}) {
    // inject_tools 功能已禁用：Agent 自身已拥有完整工具集，无需通过任务中心额外注入
    const maid = String(dispatchConfig.maid || 'VCP系统').trim() || 'VCP系统';
    const temporaryContact = dispatchConfig.temporaryContact !== false ? 'true' : undefined;
    const taskDelegation = dispatchConfig.taskDelegation ? 'true' : undefined;

    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            reject(Object.assign(Error('唤醒超时，执行结果待核: ' + agentName), { code: 'WAKEUP_PENDING', agentName }));
        }, WAKEUP_TIMEOUT_MS);
        if (timer.unref) timer.unref();
    });

    const result = await Promise.race([
        agentAssistant.processToolCall({
            agent_name: agentName,
            prompt,
            maid,
            temporary_contact: temporaryContact,
            task_delegation: taskDelegation
        }),
        timeoutPromise
    ]).finally(() => clearTimeout(timer));

    return {
        status: 200,
        body: result
    };
}

async function buildTaskPrompt(task) {
    if (task.type === 'custom_prompt') {
        return String(task.payload.promptTemplate || '');
    }

    const forumList = task.payload.includeForumPostList && forumEngine
        ? await forumEngine.getSparsePostList(task.payload.maxPosts)
        : '';
    const placeholder = task.payload.forumListPlaceholder || '{{forum_post_list}}';

    return renderPromptTemplate(task.payload.promptTemplate, {
        [placeholder]: forumList,
        '{{forum_post_list}}': forumList
    });
}

async function executeTask(taskId, triggerSource = 'scheduler', timer) {
    const startedAt = new Date();
    const task = await saveData(data => {
        const current = data.tasks.find(t => t.id === taskId);
        if (!current) throw Error('任务不存在: ' + taskId);
        if (triggerSource !== 'manual-trigger' &&
            (!data.globalEnabled || !current.enabled || activeTimers.get(taskId) !== timer)) {
            return { skipped: true, reason: 'scheduler-disabled-or-replaced' };
        }
        if (!current.targets.agents.length) throw Error('任务未配置目标 Agent');
        if (current.runtime.running) throw Error('任务正在运行或上次执行结果待核，拒绝重复派发');
        current.runtime.running = true;
        current.runtime.lastRunTime = startedAt.toISOString();
        current.runtime.lastError = null;
        current.runtime.lastResult = 'running via ' + triggerSource;
        current.runtime.runCount++;
        current.meta.updatedAt = startedAt.toISOString();
        if (triggerSource === 'once-scheduler') current.enabled = false;
        return current;
    });
    if (task.skipped) return task;
    inFlight.add(taskId);
    const finish = record => saveData(data => {
        const current = data.tasks.find(t => t.id === taskId);
        current.runtime = task.runtime;
        current.meta = task.meta;
        data.history.push(record);
    }).catch(error => {
        clearTaskTimer(taskId);
        throw Error('任务执行结果待核，回执未保存: ' + error.message);
    }).finally(() => inFlight.delete(taskId));

    let agentsToExecute = [...task.targets.agents];
    let randomTag = null;
    try {
        const prompt = await buildTaskPrompt(task);
        if (!prompt.trim()) {
            throw new Error('任务提示词为空');
        }

        // --- 随机逻辑处理 ---
        const rIndex = agentsToExecute.findIndex(a => /^random(\d+)$/i.test(a));
        if (rIndex !== -1) {
            randomTag = agentsToExecute[rIndex];
            const match = randomTag.match(/^random(\d+)$/i);
            const n = parseInt(match[1], 10);
            
            // 过滤掉标签，剩下的是候选人
            const candidates = agentsToExecute.filter((_, idx) => idx !== rIndex);
            if (candidates.length > 0) {
                const pickCount = Math.min(Math.max(1, n), candidates.length);
                // Fisher-Yates Shuffle
                for (let i = candidates.length - 1; i > 0; i--) {
                    const j = Math.floor(Math.random() * (i + 1));
                    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
                }
                agentsToExecute = candidates.slice(0, pickCount);
            } else {
                agentsToExecute = [];
            }
        }
        // ------------------

        const dispatchResults = [];
        const dispatchErrors = [];
        if (agentsToExecute.length === 0) {
            throw new Error('经过随机过滤后没有可执行的 Agent');
        }

        console.log(`[TaskAssistant] 开始派发任务 "${task.name}" 给 ${agentsToExecute.length} 个 Agent: ${agentsToExecute.join(', ')}`);

        for (const agentName of agentsToExecute) {
            try {
                const dispatchResult = await wakeUpAgent(agentName, prompt, task.dispatch);
                if (dispatchResult.status < 200 || dispatchResult.status >= 300) {
                    const errMsg = `Agent ${agentName} 收到异常响应: HTTP ${dispatchResult.status}`;
                    console.error(`[TaskAssistant] ${errMsg}`);
                    dispatchErrors.push({ agentName, error: errMsg });
                } else {
                    console.log(`[TaskAssistant] Agent ${agentName} 派发成功 (HTTP ${dispatchResult.status})`);
                    dispatchResults.push({
                        agentName,
                        status: dispatchResult.status
                    });
                }
            } catch (agentErr) {
                if (agentErr.code === 'WAKEUP_PENDING') {
                    clearTaskTimer(taskId);
                    task.runtime.lastError = agentErr.message;
                    task.runtime.lastResult = 'pending_review';
                    task.runtime.nextRunTime = null;
                    await finish({
                        id: 'run_' + Date.now(), taskId, taskName: task.name, type: task.type, triggerSource,
                        startedAt: startedAt.toISOString(), status: 'pending_review', pendingAgent: agentName,
                        agents: dispatchResults.map(r => r.agentName), failedAgents: dispatchErrors.map(e => e.agentName),
                        unsentAgents: agentsToExecute.slice(dispatchResults.length + dispatchErrors.length + 1),
                        originalAgents: task.targets.agents, randomTag, message: agentErr.message
                    });
                    throw agentErr;
                }
                const errMsg = `Agent ${agentName} 派发异常: ${agentErr.message}`;
                console.error(`[TaskAssistant] ${errMsg}`);
                dispatchErrors.push({ agentName, error: errMsg });
            }
        }

        const finishedAt = new Date();
        task.runtime.running = false;
        task.runtime.lastFinishTime = finishedAt.toISOString();
        task.runtime.lastDurationMs = finishedAt.getTime() - startedAt.getTime();

        // 判定整体状态：全部失败则标记为错误，部分成功则标记为部分成功
        if (dispatchResults.length === 0) {
            // 所有 Agent 都失败了
            const errorSummary = dispatchErrors.map(e => e.error).join('; ');
            task.runtime.lastResult = `error: 所有 Agent 均失败`;
            task.runtime.lastError = errorSummary;
            task.runtime.errorCount += 1;
            task.meta.updatedAt = finishedAt.toISOString();

            await finish({
                id: `run_${Date.now()}`,
                taskId: task.id,
                taskName: task.name,
                type: task.type,
                triggerSource,
                startedAt: startedAt.toISOString(),
                finishedAt: finishedAt.toISOString(),
                durationMs: task.runtime.lastDurationMs,
                status: 'error',
                agents: agentsToExecute,
                originalAgents: task.targets.agents,
                randomTag,
                message: errorSummary
            });
            throw new Error(errorSummary);
        }

        // 有至少一个 Agent 成功
        const hasPartialErrors = dispatchErrors.length > 0;
        const statusLabel = hasPartialErrors ? 'partial_success' : 'success';
        const resultMsg = hasPartialErrors
            ? `partial_success (${dispatchResults.length}/${agentsToExecute.length} agents ok${randomTag ? ', picked from ' + randomTag : ''}, failed: ${dispatchErrors.map(e => e.agentName).join(',')})`
            : `success (${dispatchResults.length} agents${randomTag ? ', picked from ' + randomTag : ''})`;

        task.runtime.lastResult = resultMsg;
        task.runtime.successCount += 1;
        task.runtime.lastError = hasPartialErrors ? dispatchErrors.map(e => e.error).join('; ') : null;
        task.meta.updatedAt = finishedAt.toISOString();

        await finish({
            id: `run_${Date.now()}`,
            taskId: task.id,
            taskName: task.name,
            type: task.type,
            triggerSource,
            startedAt: startedAt.toISOString(),
            finishedAt: finishedAt.toISOString(),
            durationMs: task.runtime.lastDurationMs,
            status: statusLabel,
            agents: dispatchResults.map(r => r.agentName),
            failedAgents: dispatchErrors.map(e => e.agentName),
            originalAgents: task.targets.agents,
            randomTag,
            message: resultMsg
        });
        return {
            success: true,
            message: resultMsg,
            executedAgents: dispatchResults.map(r => r.agentName),
            failedAgents: dispatchErrors
        };
    } catch (e) {
        // 仅处理 buildTaskPrompt / 随机过滤 等前置阶段的异常，以及全部 Agent 失败时的 rethrow
        if (task.runtime.running && inFlight.has(taskId)) {
            // 前置阶段异常（prompt构建失败等），需要手动更新 runtime
            const finishedAt = new Date();
            task.runtime.running = false;
            task.runtime.lastFinishTime = finishedAt.toISOString();
            task.runtime.lastDurationMs = finishedAt.getTime() - startedAt.getTime();
            task.runtime.lastResult = `error: ${e.message}`;
            task.runtime.lastError = e.message;
            task.runtime.errorCount += 1;
            task.meta.updatedAt = finishedAt.toISOString();

            await finish({
                id: `run_${Date.now()}`,
                taskId: task.id,
                taskName: task.name,
                type: task.type,
                triggerSource,
                startedAt: startedAt.toISOString(),
                finishedAt: finishedAt.toISOString(),
                durationMs: task.runtime.lastDurationMs,
                status: 'error',
                agents: agentsToExecute,
                originalAgents: task.targets.agents,
                randomTag,
                message: e.message
            });
        }
        throw e;
    }
}

function clearTaskTimer(taskId) {
    const timer = activeTimers.get(taskId);
    if (timer) {
        if (typeof timer.cancel === 'function') {
            timer.cancel(); // node-schedule Job
        } else {
            clearInterval(timer);
            clearTimeout(timer);
        }
        activeTimers.delete(taskId);
    }
}

function stopAllTimers() {
    for (const taskId of activeTimers.keys()) {
        const timer = activeTimers.get(taskId);
        if (timer && typeof timer.cancel === 'function') {
            timer.cancel();
        } else {
            clearInterval(timer);
            clearTimeout(timer);
        }
    }
    activeTimers.clear();
}

function scheduleTask(task) {
    task.runtime.nextRunTime = null;
    if (!taskCenterData.globalEnabled || !task.enabled || (task.runtime.running && !inFlight.has(task.id))) return;

    clearTaskTimer(task.id);

    const mode = task.schedule.mode;
    if (mode === 'manual') {
        task.runtime.nextRunTime = null;
        return;
    }

    try {
        let job;
        if (mode === 'once') {
            const runAt = new Date(task.schedule.runAt);
            if (!isNaN(runAt.getTime()) && runAt > new Date()) {
                job = schedule.scheduleJob(runAt, async () => {
                    try {
                        await executeTask(task.id, 'once-scheduler', job);
                    } catch (e) {
                        console.error(`[TaskAssistant] once-scheduler 执行失败 (${task.id}):`, e.message);
                    }
                    if (activeTimers.get(task.id) === job) activeTimers.delete(task.id);
                });
                task.runtime.nextRunTime = runAt.toISOString();
            } else {
                task.runtime.nextRunTime = '执行时间已过';
                return;
            }
        } else if (mode === 'interval') {
            const intervalMinutes = Math.max(task.schedule.intervalMinutes || 60, MIN_INTERVAL_MINUTES);
            const intervalMs = intervalMinutes * 60 * 1000;

            const nextTime = new Date(Date.now() + intervalMs);
            job = schedule.scheduleJob(nextTime, async function runAndReschedule() {
                try {
                    await executeTask(task.id, 'interval-scheduler', job);
                } catch (e) {
                    console.error(`[TaskAssistant] interval-scheduler 执行失败 (${task.id}):`, e.message);
                }
                if (activeTimers.get(task.id) !== job) return;
                const againTime = new Date(Date.now() + intervalMs);
                try {
                    job = schedule.scheduleJob(againTime, runAndReschedule);
                    if (!job) throw Error('调度器未创建任务');
                } catch (error) {
                    activeTimers.delete(task.id);
                    activation = 'saved-inactive';
                    getTaskById(task.id).runtime.nextRunTime = '调度错误';
                    console.error('[TaskAssistant] interval 已保存、未激活:', error.message);
                    return;
                }
                activeTimers.set(task.id, job);
                getTaskById(task.id).runtime.nextRunTime = againTime.toISOString();
                broadcastStatusUpdate();
            });
            task.runtime.nextRunTime = nextTime.toISOString();
        } else if (mode === 'cron') {
            const cronValue = task.schedule.cronValue;
            if (cronValue) {
                job = schedule.scheduleJob(cronValue, async () => {
                    try {
                        await executeTask(task.id, 'cron-scheduler', job);
                    } catch (e) {
                        console.error(`[TaskAssistant] cron-scheduler 执行失败 (${task.id}):`, e.message);
                    }
                    if (activeTimers.get(task.id) !== job) return;
                    getTaskById(task.id).runtime.nextRunTime = job.nextInvocation()?.toISOString() || null;
                    broadcastStatusUpdate();
                });
                task.runtime.nextRunTime = job.nextInvocation()?.toISOString() || null;
            } else {
                task.runtime.nextRunTime = '缺少 CRON 表达式';
            }
        }

        if (job) activeTimers.set(task.id, job);
        else throw Error('调度器未创建任务');
    } catch (err) {
        task.runtime.nextRunTime = '调度错误';
        throw Error('任务 ' + task.id + ': ' + err.message);
    }
}

function rebuildScheduler() {
    stopAllTimers();
    try {
        for (const task of taskCenterData.tasks) scheduleTask(task);
        activation = 'active';
    } catch (error) {
        stopAllTimers();
        activation = 'saved-inactive';
        throw Error('已保存、未激活: ' + error.message);
    }
}

function getAvailableTaskTypes() {
    return [
        {
            type: 'forum_patrol',
            label: '论坛巡航任务',
            description: '预读取论坛帖子列表，并将结果填充进提示词模板。支持 {{forum_post_list}} 占位符。'
        },
        {
            type: 'custom_prompt',
            label: '通用提示词任务',
            description: '直接向指定 Agent 派发自定义提示词，不附带论坛预读取。'
        }
    ];
}

function getTaskTemplate(type = 'forum_patrol') {
    if (type === 'custom_prompt') {
        return normalizeTask({
            name: '新通用任务',
            type: 'custom_prompt',
            enabled: true,
            schedule: { mode: 'manual', intervalMinutes: 60 },
            targets: { agents: [] },
            dispatch: { channel: 'AgentAssistant', temporaryContact: true, injectTools: ['VCPForum'], maid: 'VCP系统', taskDelegation: false },
            payload: {
                promptTemplate: '',
                availablePlaceholders: []
            }
        });
    }

    return normalizeTask({
        name: '新论坛巡航任务',
        type: 'forum_patrol',
        enabled: true,
        schedule: { mode: 'interval', intervalMinutes: 60 },
        targets: { agents: [] },
        dispatch: { channel: 'AgentAssistant', temporaryContact: true, injectTools: ['VCPForum'], maid: 'VCP系统', taskDelegation: false },
        payload: {
            promptTemplate: DEFAULT_FORUM_PROMPT,
            includeForumPostList: true,
            forumListPlaceholder: '{{forum_post_list}}',
            maxPosts: 200,
            availablePlaceholders: ['{{forum_post_list}}']
        }
    });
}

function sanitizeTaskInput(input) {
    if (!input || (input.enabled !== undefined && typeof input.enabled !== 'boolean')
        || (input.type !== undefined && !['forum_patrol', 'custom_prompt'].includes(input.type))
        || (input.schedule?.mode !== undefined && !['interval', 'once', 'manual', 'cron'].includes(input.schedule.mode))
        || (input.dispatch?.taskDelegation !== undefined && typeof input.dispatch.taskDelegation !== 'boolean')) {
        throw Error('任务类型、调度模式或开关无效');
    }
    const task = normalizeTask(input);

    if (!task.name) {
        throw new Error('任务名称不能为空');
    }

    if (!task.targets.agents.length) {
        throw new Error('至少需要配置一个目标 Agent');
    }

    if (task.type === 'custom_prompt' && !String(task.payload.promptTemplate || '').trim()) {
        throw new Error('通用提示词任务必须填写提示词模板');
    }

    if (task.schedule.mode === 'once' && !Number.isFinite(Date.parse(task.schedule.runAt))) {
        throw new Error('一次性任务必须指定执行时间');
    }

    return task;
}

function getConfig() {
    if (!revision) throw Error('任务存储不可用');
    return {
        activation,
        config: structuredClone(taskCenterData),
        availableTaskTypes: getAvailableTaskTypes(),
        taskTemplates: {
            forum_patrol: getTaskTemplate('forum_patrol'),
            custom_prompt: getTaskTemplate('custom_prompt')
        }
    };
}

function getStatus() {
    return structuredClone({
        activation,
        pendingReview: taskCenterData.tasks.filter(t => t.runtime.running && !inFlight.has(t.id)).map(t => t.id),
        globalEnabled: activation === 'active' && taskCenterData.globalEnabled,
        activeTimerCount: activeTimers.size,
        activeTimers: Array.from(activeTimers.keys()),
        tasks: taskCenterData.tasks.map(task => ({
            id: task.id,
            name: task.name,
            type: task.type,
            enabled: task.enabled,
            schedule: task.schedule,
            runtime: task.runtime,
            targets: task.targets
        })),
        history: taskCenterData.history.slice(-20).reverse()
    });
}

async function updateConfig(newConfig) {
    return saveData(data => {
        if (!Array.isArray(newConfig.tasks)) throw Error('缺少任务列表');
        const tasks = newConfig.tasks.map(sanitizeTaskInput);
        if (data.tasks.length && !tasks.length && newConfig.forceEmpty !== true) {
            throw Error('请逐个删除任务或提供 forceEmpty 参数确认。');
        }
        if (data.tasks.some(t => t.runtime.running)) throw Error('任务执行中或待核，请勿覆盖');
        for (const task of tasks) {
            task.runtime = data.tasks.find(t => t.id === task.id)?.runtime || createDefaultRuntime();
        }
        if (newConfig.globalEnabled !== undefined && typeof newConfig.globalEnabled !== 'boolean') {
            throw Error('全局开关无效');
        }
        data.globalEnabled = !!newConfig.globalEnabled;
        if (newConfig.settings) data.settings.maxHistory = Math.max(parseInt(newConfig.settings.maxHistory, 10) || MAX_HISTORY, 20);
        data.tasks = tasks;
    }, true);
}

async function createTask(taskInput) {
    return saveData(data => {
        const task = sanitizeTaskInput({ ...taskInput, id: undefined, runtime: undefined });
        data.tasks.push(task);
        return task;
    }, true);
}

async function updateTask(taskId, taskInput) {
    return saveData(data => {
        const task = data.tasks.find(t => t.id === taskId);
        if (!task) throw Error('任务不存在: ' + taskId);
        if (task.runtime.running) throw Error('任务执行中或待核，请勿覆盖');
        Object.assign(task, sanitizeTaskInput({
            ...task, ...taskInput, id: taskId, runtime: task.runtime, meta: task.meta
        }));
        return task;
    }, true);
}

async function deleteTask(taskId) {
    return saveData(data => {
        const index = data.tasks.findIndex(t => t.id === taskId);
        if (index === -1) throw Error('任务不存在: ' + taskId);
        if (data.tasks[index].runtime.running) throw Error('任务执行中或待核，请勿删除');
        return data.tasks.splice(index, 1)[0];
    }, true);
}

async function triggerTask(taskId) {
    const task = getTaskById(taskId);
    if (!task) {
        throw new Error(`任务不存在: ${taskId}`);
    }
    const result = await executeTask(taskId, 'manual-trigger');
    return {
        message: `任务已触发: ${task.name}`,
        result
    };
}

function initialize(config) {
    VCP_PORT = config.PORT || '8080';
    VCP_KEY = config.Key || '';
    PROJECT_BASE_PATH = config.PROJECT_BASE_PATH || '';
    DEBUG_MODE = String(config.DebugMode || 'false').toLowerCase() === 'true';

    forumEngine = new ForumEngine(PROJECT_BASE_PATH);

    console.log(`[TaskAssistant] 初始化 | PORT=${VCP_PORT} | Key=${VCP_KEY ? 'FOUND' : 'NOT FOUND'} | AgentAssistant=direct-call`);
    return serial(loadData)
        .then(() => {
            console.log(`[TaskAssistant] 初始化完成 | 全局开关: ${taskCenterData.globalEnabled} | 任务数: ${taskCenterData.tasks.length} | 活跃定时器: ${activeTimers.size}`);
        })
        .catch(error => {
            console.error('[TaskAssistant] 初始化失败:', error.message);
        });
}

function shutdown() {
    console.log('[TaskAssistant] 正在关闭...');
    stopAllTimers();
    return serial(() => stopAllTimers());
}

async function processToolCall(args) {
    await saveQueue;
    const command = args.command;

    switch (command) {
        case 'getConfig':
            return { status: 'success', result: getConfig() };

        case 'saveConfig':
            await updateConfig(args.config || {});
            return { status: 'success', result: { message: '任务派发中心配置已保存。' } };

        case 'getStatus':
            return { status: 'success', result: getStatus() };

        case 'createTask':
            return { status: 'success', result: await createTask(args.task || {}) };

        case 'updateTask':
            return { status: 'success', result: await updateTask(args.taskId, args.task || {}) };

        case 'deleteTask':
            return { status: 'success', result: await deleteTask(args.taskId) };

        case 'triggerTask':
            return { status: 'success', result: await triggerTask(args.taskId) };

        default:
            return { status: 'error', error: `未知命令: ${command}` };
    }
}

module.exports = {
    initialize,
    shutdown,
    processToolCall,
    getConfig,
    getStatus,
    updateConfig,
    createTask,
    updateTask,
    deleteTask,
    triggerTask
};
