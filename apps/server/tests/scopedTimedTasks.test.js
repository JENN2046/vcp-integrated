'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createTimedTasks } = require('../core/timedTasks');
const { createHash } = require('node:crypto');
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
    const seedAccepted = async requestId => {
        const taskId = 'core-timed-' + createHash('sha256')
            .update(JSON.stringify([topic.key, actor.principal, requestId])).digest('hex');
        const task = { taskId, conversation: topic.key, principal: actor.principal, requestId,
            scheduledLocalTime: new Date(now + 5000).toISOString(),
            tool_call: { tool_name: 'SciCalculator', arguments: { expression: '17*19' } } };
        await writeJson(options.queue, taskPath(options.queue, taskId), task);
        return runtime.status(topic, actor, taskId);
    };
    assert.equal(runtime.schedule, undefined);
    const accepted = await seedAccepted('one-time-calc-0001');
    await assert.rejects(runtime.status(topic, stranger, accepted.taskId), { code: 'CORE_TIMED_TASK_NOT_FOUND' });
    await runtime.execute(accepted.taskId);
    assert.equal(calls, 0);
    now += 6000;
    const restarted = createTimedTasks(options);
    await Promise.all([runtime.execute(accepted.taskId), restarted.execute(accepted.taskId)]);
    assert.equal(calls, 1);
    assert.deepEqual((await restarted.status(topic, actor, accepted.taskId)).result, { result: '323' });
    assert.equal((await restarted.cancel(topic, actor, accepted.taskId)).state, 'returned');

    const cancel = await seedAccepted('one-time-calc-0002');
    assert.equal((await runtime.cancel(topic, actor, cancel.taskId)).state, 'cancelled');
    const revoked = await seedAccepted('one-time-calc-0003');
    const stricter = await seedAccepted('one-time-calc-0004');
    const interrupted = await seedAccepted('one-time-calc-0005');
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

test('native timed jobs reenter the native transport under their original Work identity', async t => {
    const native = require('../modules/requestExecutionContext');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-native-timed-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const actor = { principal: 'desktop:timed-fixture', kind: 'desktop' };
    const topic = { key: 'timed-topic', workspace: 'personal', ownerType: 'agent', ownerId: 'Fixture', actor };
    const work = { id: 'work-one', principal: actor.principal, conversation_id: topic.key, frozen_config_json: '{}' };
    let now = Date.now();
    let revoked = false;
    let effects = 0;
    let revokeDuringApproval = false;
    let receiptRecorded = true;
    const pluginManager = {
        getPlugin: name => name === 'FixtureNativeLookup',
        processToolCall(name, args) {
            assert.equal(native.currentWork(), work.id);
            assert.equal(name, 'FixtureNativeLookup');
            assert.equal(args.command, 'ReadFixture');
            assert.equal(args.timely_contact, undefined);
            assert.ok(args.__vcp_timed_call.taskId);
            return native.trackToolInvocation({ pluginName: name }, dispatch => {
                if (revokeDuringApproval) revoked = true;
                return dispatch(() => { effects++; return { result: 'fixture hit' }; });
            });
        }
    };
    const runtime = createTimedTasks({
        queue: path.join(root, 'queue'), results: path.join(root, 'results'), pluginManager,
        findWork: id => id === work.id && work,
        findInvocation: () => ({ plugin_name: 'FixtureNativeLookup', status: receiptRecorded ? 'returned' : 'dispatched' }),
        resolveTopic: source => !revoked && source.id === work.id && topic,
        now: () => now
    });
    const input = offset => ({
        createdAt: new Date(now).toISOString(), scheduledLocalTime: new Date(now + offset).toISOString(),
        tool_call: { tool_name: 'FixtureNativeLookup', arguments: { command: 'ReadFixture', timely_contact: 'fixture time' } }
    });
    const accepted = await runtime.scheduleNative(work, input(3000), 'native-timed-invoke-1');
    assert.equal(accepted.tool, 'FixtureNativeLookup');
    now += 3500;
    await Promise.all([runtime.execute(accepted.taskId), runtime.execute(accepted.taskId)]);
    assert.deepEqual((await runtime.status(topic, actor, accepted.taskId)).result, { result: 'fixture hit' });
    assert.equal(effects, 1);
    const interrupted = await runtime.scheduleNative(work, input(3000), 'native-timed-invoke-2');
    revokeDuringApproval = true;
    now += 3500;
    await runtime.execute(interrupted.taskId);
    assert.equal((await runtime.status(topic, actor, interrupted.taskId)).code, 'WORK_AUTHORITY_REVOKED');
    assert.equal(effects, 1);
    revoked = false;
    revokeDuringApproval = false;
    receiptRecorded = false;
    const unknown = await runtime.scheduleNative(work, input(3000), 'native-timed-invoke-3');
    now += 3500;
    await runtime.execute(unknown.taskId);
    assert.equal((await runtime.status(topic, actor, unknown.taskId)).code, 'CORE_TIMED_ADMISSION_UNCONFIRMED');
    assert.equal(effects, 1);
});
