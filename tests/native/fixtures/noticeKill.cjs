'use strict';

// A real Core writer is killed synchronously after settlement COMMIT, before
// any notification or diagnostic microtask. TEMP failure dies with the writer.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { BOX, host } = require('./coreSingleHarness.cjs');
const { CoreService } = require(BOX+'/core/service');
const native = require(BOX+'/modules/requestExecutionContext');
const { directory, workspace, remoteConfig, owner, key, fail } = JSON.parse(process.argv[2]);
const { chat } = host({ url:'http://127.0.0.1:1' });
let calls = 0;
chat.executeTurn = async () => {
    native.assertDispatch();
    const error = Error('controlled missing receipt');
    return native.runToolInvocation({ pluginName:'IsolatedFixture', unconfirmedError:error }, async () => {
        calls++;
        throw error;
    });
};
const core = new CoreService({ directory, workspace, remoteConfig, chat, recoveryAdvice:true });
const { store } = core;
if (fail) store.db.exec(`CREATE TEMP TRIGGER reject_notice BEFORE INSERT ON messages
    WHEN NEW.sender_name='任务状态' BEGIN SELECT RAISE(ABORT,'notice unavailable'); END`);
const actor = core.liveActor(owner);
const topic = core.topic(actor, workspace, key, 'execute');
core.runner.observe(key, (event, state) => {
    if (event !== 'work_state' || state.status !== 'review_required') return;
    assert.equal(store.db.isTransaction, false);
    assert.equal(calls, 1);
    assert.equal(!!store.commandReceipt('internal:work-advice-v1', 'notice_'+state.workId), !fail);
    process.kill(process.pid, 'SIGKILL');
});
core.send(topic, owner, { requestId:randomUUID(), text:'secret original' },
    () => core.topic(actor, workspace, key, 'execute'), actor).catch(error => { throw error; });
