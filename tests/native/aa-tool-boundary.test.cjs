'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const server = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const native = require(server + '/modules/requestExecutionContext');
const { createDelegationContinuity } = require(server + '/Plugin/AgentAssistant/delegationContinuity');
test('Core AA binds the accepted child to the actual invocation', async () => {
    const accepted = [];
    await native.runCoreTurn({
        workId: 'fixture-work', signal: new AbortController().signal, fence() {},
        bridge: { onToolDispatch() {}, onToolSettled() {} },
        coreAA: { accept(identity) { accepted.push(identity); return { identity }; } }
    }, async () => {
        const child = { pluginName: 'AgentAssistant', agentBaseName: 'FixtureAA', nativeTaskId: 'fixture-child' };
        await assert.rejects(native.acceptNativeTask(child), { code: 'NATIVE_TASK_INVOCATION_REQUIRED' });
        const link = await native.trackToolInvocation({ pluginName: 'AgentAssistant', recordId: 'record' },
            dispatch => dispatch(() => native.acceptNativeTask(child)));
        assert.equal(link.identity.recordId, 'record');
        assert.equal(accepted.length, 1);
    });
});

test('Core textOnly prevents tool dispatch and task admission', async () => {
    await native.runCoreTurn({ textOnly: true, signal: new AbortController().signal }, async () => {
        native.assertToolBatch([]);
        assert.throws(() => native.assertToolBatch([{ name: 'AgentAssistant', args: {} }]),
            { code: 'CONTROLLED_TEXT_TOOLS_FORBIDDEN' });
        assert.throws(() => native.assertToolsAllowed('AgentAssistant', {}), { code: 'CONTROLLED_TEXT_TOOLS_FORBIDDEN' });
        await assert.rejects(native.acceptNativeTask({ pluginName: 'AgentAssistant' }), { code: 'CONTROLLED_TEXT_TOOLS_FORBIDDEN' });
    });
});

test('native archive verification requires the identity-bound terminal receipt and intact report', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-archive-proof-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const continuity = createDelegationContinuity(root);
    const identity = { pluginName: 'AgentAssistant', agentBaseName: 'SYNTHETIC', nativeTaskId: 'aa-delegation-1-12345678',
        nativeRequestId: 'test-native-request', invocationId: 'test-invocation', recordId: 'test-record' };
    const file = 'file/document/AgentTask/SYNTHETIC_aa-delegation-1-12345678.md';
    const archive = path.join(root, file);
    const report = 'A verified native result.';
    fs.mkdirSync(path.dirname(archive), { recursive: true });
    fs.writeFileSync(archive, `# 委托任务归档报告: ${identity.nativeTaskId}\n\n## 最终执行结果\n\n${report}\n`);

    assert.equal(native.hasNativeTaskProvider('AgentAssistant'), false);
    t.after(native.registerNativeTaskProvider('AgentAssistant', {
        read: () => ({ state: 'running', revision: 0 }),
        readArchive: link => continuity.read(link, { includeResult: true })
    }));
    assert.equal(native.hasNativeTaskProvider('AgentAssistant'), true);
    assert.equal(native.verifyNativeTaskArchive('AgentAssistant', identity), null);
    const terminal = continuity.persist(identity, { nativeStatus: 'Succeed', endTime: Date.now(), archivePath: file, report });
    const verified = native.verifyNativeTaskArchive('AgentAssistant', identity);
    assert.equal(verified.resultContent, report);
    assert.equal(verified.resultHash, terminal.resultHash);
    assert.equal(verified.archiveHash, terminal.archiveHash);
    assert.throws(() => native.verifyNativeTaskArchive('AgentAssistant', { ...identity, invocationId: 'wrong' }),
        { code: 'NATIVE_RESULT_IDENTITY_MISMATCH' });
    fs.appendFileSync(archive, 'tampered');
    assert.throws(() => native.verifyNativeTaskArchive('AgentAssistant', identity),
        { code: 'NATIVE_RESULT_HASH_MISMATCH' });
});
