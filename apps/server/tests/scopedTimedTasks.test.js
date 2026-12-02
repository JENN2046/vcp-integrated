'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTimedTasks } = require('../core/timedTasks');
const { writeJson, taskPath } = require('../modules/asyncResultStore');

test('timed tool ownership, authorization, cancellation and restart use one persistent settlement', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-timed-tools-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const topic = { key: 'fixture-thread' };
    const actor = { principal: 'desktop:fixture' };
    const stranger = { principal: 'desktop:other' };
    let now = Date.now();
    let approvalsRequired = false;
    let allowed = true;
    let calls = 0;
    const options = {
        queue: path.join(root, 'queue'),
        results: path.join(root, 'results'),
        resolveTopic: work => allowed && work.principal === actor.principal && work.conversation_id === topic.key,
        now: () => now,
        pluginManager: {
            getPlugin: () => ({ pluginType: 'synchronous', communication: { protocol: 'stdio' } }),
            toolApprovalManager: { getApprovalDecision: () => ({ requiresApproval: approvalsRequired }) },
            async processToolCall(name, args) {
                assert.equal(name, 'SciCalculator');
                assert.deepEqual(args, { expression: '17*19' });
                calls++;
                return { result: '323' };
            }
        }
    };
    const runtime = createTimedTasks(options);
    const makeRequest = requestId => ({ tool: 'SciCalculator', expression: '17*19', at: now + 5000, requestId });
    const input = makeRequest('one-time-calc-0001');
    const accepted = await runtime.schedule(topic, actor, input);
    assert.deepEqual(await runtime.schedule(topic, actor, input), accepted);
    await assert.rejects(runtime.schedule(topic, actor, { ...input, expression: '17+19' }), { code: 'CORE_TIMED_REQUEST_CONFLICT' });
    await assert.rejects(runtime.status(topic, stranger, accepted.taskId), { code: 'CORE_TIMED_TASK_NOT_FOUND' });
    await runtime.execute(accepted.taskId);
    assert.equal(calls, 0);
    now += 6000;
    const restarted = createTimedTasks(options);
    await Promise.all([runtime.execute(accepted.taskId), restarted.execute(accepted.taskId)]);
    assert.equal(calls, 1);
    assert.deepEqual((await restarted.status(topic, actor, accepted.taskId)).result, { result: '323' });
    assert.equal((await restarted.cancel(topic, actor, accepted.taskId)).state, 'returned');

    const cancel = await runtime.schedule(topic, actor, makeRequest('one-time-calc-0002'));
    assert.equal((await runtime.cancel(topic, actor, cancel.taskId)).state, 'cancelled');
    const revoked = await runtime.schedule(topic, actor, makeRequest('one-time-calc-0003'));
    const stricter = await runtime.schedule(topic, actor, makeRequest('one-time-calc-0004'));
    const interrupted = await runtime.schedule(topic, actor, makeRequest('one-time-calc-0005'));
    now += 6000;
    await runtime.execute(cancel.taskId);
    allowed = false;
    await runtime.execute(revoked.taskId);
    assert.equal((await runtime.status(topic, actor, revoked.taskId)).code, 'WORK_AUTHORITY_REVOKED');
    allowed = true;
    approvalsRequired = true;
    await runtime.execute(stricter.taskId);
    assert.equal((await runtime.status(topic, actor, stricter.taskId)).code, 'CORE_TIMED_TOOL_NOT_AUTHORIZED');
    await writeJson(options.results, taskPath(options.results, interrupted.taskId), { state: 'executing' });
    await restarted.execute(interrupted.taskId);
    assert.equal((await restarted.status(topic, actor, interrupted.taskId)).state, 'unknown');
    assert.equal(calls, 1);
});
