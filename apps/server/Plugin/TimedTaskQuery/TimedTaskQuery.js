#!/usr/bin/env node
const fs = require('fs').promises;
const path = require('path');

function createResponse(status, result, error) {
  const payload = { status };
  if (result !== undefined) payload.result = result;
  if (error !== undefined) payload.error = error;
  process.stdout.write(JSON.stringify(payload));
}

function sanitizeTaskId(value) {
  const taskId = String(value || '').trim();
  if (!taskId) return '';
  if (!/^[a-zA-Z0-9_.-]+$/.test(taskId)) return '';
  return taskId;
}

async function readJsonIfExists(filePath) {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function removeFileIfExists(filePath) {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

// JEV uses QueryTimedTaskResult as the tool envelope for both actions.
// Only the explicit action selects cancellation in a Core turn. Keep old
// filesystem aliases isolated, and reject disagreements before touching a file.
function parseRequest(args, core = false) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return;
  if (core && !Object.keys(args).every(k => ['task_id','action','command','maid','valet'].includes(k))) return;
  const ids = ['task_id','taskId','id'].filter(k => Object.hasOwn(args,k)).map(k => args[k]);
  if (!ids.length || ids.some(id => typeof id !== 'string' && (core || !Number.isSafeInteger(id)))) return;
  const taskId = sanitizeTaskId(ids[0]);
  if (!taskId || ids.some(id => sanitizeTaskId(id) !== taskId)) return;

  const actions = new Set();
  const envelope = args.command === 'QueryTimedTaskResult' || args.command === 'CancelTimedTask';
  if (args.command === 'CancelTimedTask' && args.action !== 'cancel') return;
  if (core && Object.hasOwn(args,'command') && !envelope) return;
  for (const key of ['action','command','operation']) {
    if (!Object.hasOwn(args,key) || (key === 'command' && envelope)) continue;
    if (typeof args[key] !== 'string') return;
    const value = args[key].trim().toLowerCase();
    if (value === 'query' || value === '查询') actions.add('query');
    else if (value === 'cancel' || value === '取消' || (!core && ['delete','remove'].includes(value))) actions.add('cancel');
    else return;
  }
  if (Object.hasOwn(args,'cancel')) {
    if (!['boolean','string'].includes(typeof args.cancel)) return;
    const flag = String(args.cancel).trim().toLowerCase();
    if (!['true','false'].includes(flag)) return;
    actions.add(flag === 'true' ? 'cancel' : 'query');
  }
  if (actions.size > 1 || (envelope && actions.has('cancel') && !Object.hasOwn(args,'action'))) return;
  return {taskId, cancel:actions.has('cancel')};
}

function findRichContent(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);

  if (Array.isArray(value.content)) {
    return value.content;
  }

  if (value.data && typeof value.data === 'object' && Array.isArray(value.data.content)) {
    return value.data.content;
  }

  if (value.result && typeof value.result === 'object') {
    const nested = findRichContent(value.result, seen);
    if (nested) return nested;
  }

  return null;
}

function stripLargeDataUris(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map(item => stripLargeDataUris(item, seen));
  }

  const output = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && item.startsWith('data:') && item.length > 200) {
      output[key] = `${item.slice(0, 120)}...[base64 omitted, length=${item.length}]`;
    } else if (item && typeof item === 'object') {
      output[key] = stripLargeDataUris(item, seen);
    } else {
      output[key] = item;
    }
  }
  return output;
}

function buildCompletedResult(taskId, resultFilePath, resultData) {
  const richContent = findRichContent(resultData);
  const metadata = {
    queryStatus: 'completed',
    taskId,
    resultFile: resultFilePath,
    toolName: resultData?.toolName || null,
    scheduledLocalTime: resultData?.scheduledLocalTime || null,
    executedAt: resultData?.executedAt || null,
    status: resultData?.status || null,
    details: stripLargeDataUris(resultData?.result?.details || resultData?.details || {}),
    raw: stripLargeDataUris(resultData)
  };

  if (!richContent) {
    return {
      ...metadata,
      content: [{
        type: 'text',
        text: `定时任务 ${taskId} 已完成。\n\n${JSON.stringify(metadata, null, 2)}`
      }]
    };
  }

  const firstTextIndex = richContent.findIndex(part => part && part.type === 'text');
  const prefixText = `定时任务 ${taskId} 已完成。以下为原始工具返回内容。`;
  const content = richContent.map(part => JSON.parse(JSON.stringify(part)));

  if (firstTextIndex >= 0) {
    content[firstTextIndex] = {
      ...content[firstTextIndex],
      text: `${prefixText}\n\n${content[firstTextIndex].text || ''}`
    };
  } else {
    content.unshift({ type: 'text', text: prefixText });
  }

  return {
    ...metadata,
    content
  };
}

async function main() {
  const chunks = [];
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  let args = {};
  const input = chunks.join('').trim();
  if (input) {
    try {
      args = JSON.parse(input);
    } catch (error) {
      createResponse('error', undefined, `TimedTaskQuery 参数不是有效 JSON: ${error.message}`);
      process.exitCode = 1;
      return;
    }
  }

  const request = parseRequest(args);
  if (!request) {
    createResponse('error', undefined, '任务编号无效或操作冲突。查询只传 task_id，明确取消另传 action=cancel。');
    process.exitCode = 1;
    return;
  }
  const {taskId, cancel} = request;

  const projectBasePath = process.env.PROJECT_BASE_PATH || path.resolve(__dirname, '..', '..');
  const resultFilePath = path.join(projectBasePath, 'VCPTimedResults', `${taskId}.json`);
  const pendingFilePath = path.join(projectBasePath, 'VCPTimedContacts', `${taskId}.json`);

  try {
    if (cancel) {
      const resultData = await readJsonIfExists(resultFilePath);
      if (resultData) {
        createResponse('success', {
          queryStatus: 'completed',
          cancelStatus: 'not_cancelled',
          taskId,
          resultFile: resultFilePath,
          message: `任务 ${taskId} 已经执行完成，不能取消。`,
          data: resultData
        });
        return;
      }

      const pendingData = await readJsonIfExists(pendingFilePath);
      if (pendingData) {
        const removed = await removeFileIfExists(pendingFilePath);
        createResponse('success', {
          queryStatus: removed ? 'cancelled' : 'not_found',
          cancelStatus: removed ? 'cancelled' : 'not_found',
          taskId,
          cancelledFile: pendingFilePath,
          scheduledLocalTime: pendingData.scheduledLocalTime || null,
          toolName: pendingData.tool_call?.tool_name || null,
          requestor: pendingData.requestor || null,
          message: removed
            ? `任务 ${taskId} 已取消。调度器会在文件删除事件中同步取消内存中的定时 Job。`
            : `任务 ${taskId} 的待执行文件已不存在，可能已被执行、取消或清理。`
        });
        return;
      }

      createResponse('success', {
        queryStatus: 'not_found',
        cancelStatus: 'not_found',
        taskId,
        message: `未找到任务 ${taskId} 的待执行记录，无法取消。可能 ID 错误、任务已执行，或已被取消。`
      });
      return;
    }

    const resultData = await readJsonIfExists(resultFilePath);
    if (resultData) {
      createResponse('success', buildCompletedResult(taskId, resultFilePath, resultData));
      return;
    }

    const pendingData = await readJsonIfExists(pendingFilePath);
    if (pendingData) {
      createResponse('success', {
        queryStatus: 'pending',
        taskId,
        pendingFile: pendingFilePath,
        scheduledLocalTime: pendingData.scheduledLocalTime || null,
        toolName: pendingData.tool_call?.tool_name || null,
        requestor: pendingData.requestor || null,
        message: `任务 ${taskId} 尚未执行或尚未完成。`
      });
      return;
    }

    createResponse('success', {
      queryStatus: 'not_found',
      taskId,
      message: `未找到任务 ${taskId} 的待执行记录或执行结果。可能 ID 错误，或任务结果目录被清理。`
    });
  } catch (error) {
    createResponse('error', undefined, `查询任务 ${taskId} 时出错: ${error.message}`);
    process.exitCode = 1;
  }
}

// Core keeps receipts outside the replaceable release. Never fall through
// to the legacy filesystem when the actor or conversation does not match.
function coreRequest(args, binding) {
  const request = parseRequest(args, true);
  if (!binding || !request || !/^core-timed-[a-f0-9]{64}$/.test(request.taskId)) return;
  const {taskId:id, cancel} = request;
  const { tasks, topic, actor } = binding;
  return async recheck => {
    recheck();
    try {
      const result = cancel ? await tasks.cancel(topic,actor,id,recheck) : await tasks.status(topic,actor,id);
      recheck();
      const queryStatus = result.state === 'scheduled' ? 'pending' : result.state === 'returned' ? 'completed' : result.state;
      return { status:'success', result:{...result, queryStatus} };
    } catch(error) {
      if (error.code !== 'CORE_TIMED_TASK_NOT_FOUND') throw error;
      return { status:'success', result:{taskId:id,queryStatus:'not_found'} };
    }
  };
}
module.exports = {coreRequest};
if (require.main === module) main();