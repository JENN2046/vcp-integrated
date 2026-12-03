'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const box = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const native = require(box + '/modules/requestExecutionContext');

test('an unknown tool effect fences later dispatch and preserves the unresolved receipt', async () => {
    const dispatched = [], settled = [];
    await native.runCoreTurn({
        workId: 'fixture', signal: new AbortController().signal, fence() {},
        bridge: { onToolDispatch: value => dispatched.push(value), onToolSettled: value => settled.push(value) }
    }, async () => {
        const failed = () => { throw Error('fixture transport lost'); };
        await assert.rejects(native.trackToolInvocation({ pluginName: 'Fixture' }, dispatch => dispatch(failed)));
        assert.throws(() => native.assertDispatch(), { code: 'NATIVE_TOOL_RESULT_UNCONFIRMED' });
        await assert.rejects(native.trackToolInvocation({ pluginName: 'Fixture' }, dispatch =>
            dispatch(() => assert.fail('must be fenced'))), { code: 'NATIVE_TOOL_RESULT_UNCONFIRMED' });
    });
    assert.equal(dispatched.length, 1);
    assert.equal(settled.length, 0);
});

test('standalone CapturePreprocessor uses the registered distributed tool but Core cannot borrow it', async () => {
    const capture = require(box + '/Plugin/CapturePreprocessor/CapturePreprocessor');
    const calls = [];
    capture.initialize({ MONITOR_TIMEOUT_MS: 5000 }, { pluginManager: {
        getPlugin: () => ({ name: 'ScreenPilot', isDistributed: true, serverId: 'fixture-node' }),
        processToolCall(name, args, ip, source) {
            calls.push({ name, args, ip, source, hasSignal: Boolean(native.currentSignal()) });
            return { content: [{ type: 'text', text: 'synthetic windows' }] };
        }
    } });
    const messages = () => [{ role: 'system', content: '{{VCPWindowList}}' }, { role: 'user', content: 'fixture' }];
    const result = await capture.processMessages(messages());
    assert.match(JSON.stringify(result), /synthetic windows/);
    assert.deepEqual(calls, [{ name: 'ScreenPilot', args: { command: 'QueryWindows' },
        ip: null, source: 'CapturePreprocessor', hasSignal: true }]);
    const core = await native.runCoreTurn({ signal: new AbortController().signal }, () => capture.processMessages(messages()));
    assert.doesNotMatch(JSON.stringify(core), /synthetic windows/);
    assert.equal(calls.length, 1);
});
