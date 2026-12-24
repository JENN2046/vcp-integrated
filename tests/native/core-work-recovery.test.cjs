'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { wait } = require('./fixtures/coreSingleHarness.cjs');
const { recoveryFixture: setup } = require('./fixtures/workRecovery.cjs');
const { preview, release, confirmInConsole } = require('../../scripts/expired-desktop-review.cjs');

test('real desktop status, owner-only release and follow-up keep the unknown invocation without replay', async t => {
    const { f, owner, other, descriptor, workId, send, verify } = await setup(t);
    const status = await owner.runtime.getExecutionStatus(descriptor);
    assert.equal(status.executions[0].canAbandon, true);
    const recovery = status.executions[0].recovery;
    assert.equal(recovery.kind, 'review');
    assert.equal(recovery.blocksSubmission, true);
    assert.equal(recovery.ownerAvailable, true);
    assert.equal(recovery.canRelease, true);
    assert.equal(recovery.requiresHuman, true);
    const phone = await f.mobile(['read']);
    const work = (await phone.call('/core/personal/' + f.core.store.work(workId).conversation_id + '/works')).works[0];
    assert.equal(work.recovery.canRelease, false);
    assert.equal(work.recovery.blocksSubmission, true);
    assert.equal(JSON.stringify(work).includes(f.core.store.work(workId).principal), false);
    assert.equal(status.local, undefined);
    assert.deepEqual(status.executions[0].toolInvocations.map(t => [t.pluginName,t.state]).sort(),
        [['FixtureBrowser','unknown'],['FixturePlanner','returned']]);
    assert.equal((await other.runtime.getExecutionStatus(descriptor)).executions[0].canAbandon, false);
    const discussion = (await send(other,'what happened?')).serverSession.executionId;
    await wait(()=>f.core.store.work(discussion).status==='completed','discussion');
    assert.equal(JSON.parse(f.core.store.work(discussion).frozen_config_json).reviewDiscussion,1);
    assert.equal(f.core.store.work(workId).status,'review_required');
    const payload = { descriptor, requestId: workId, confirmed: true, evidenceVersion:recovery.evidenceVersion };
    assert.throws(() => owner.runtime.abandonSharedSend({ ...payload, confirmed: false }), { code:'WORK_REVIEW_CONFIRMATION_REQUIRED' });
    await assert.rejects(other.runtime.abandonSharedSend(payload), { code:'WORK_CONTROL_FORBIDDEN' });
    assert.equal((await owner.runtime.abandonSharedSend(payload)).status, 'review_released');
    verify();
    const next = await send(other,'new work');
    await wait(() => f.core.store.work(next.serverSession.executionId).status === 'completed','follow-up');
    verify();
});

test('lab operator: expired desktop only, explicit bound preview, atomic receipt and no tool replay', async t => {
    const { f, db, original, owner, other, workId, send, verify, attempts } = await setup(t, true);
    const id = original.principal.slice(8);
    const { expires } = db.prepare('SELECT expires FROM mobile_sessions WHERE id=?').get(id);
    assert.throws(() => preview(f,workId), {code:'PROVEN_EXPIRED_DESKTOP_REQUIRED'});
    await owner.close();
    await delay(Math.max(0, expires - Date.now() + 5));
    const expired = (await other.runtime.getExecutionStatus({ itemId:'fixture', itemType:'agent', topicId:'default' })).executions[0];
    assert.equal(expired.recovery.ownerAvailable, false);
    assert.equal(expired.recovery.canRelease, false);
    const p = preview(f,workId);
    const op = {workId, requestId:randomUUID(), fingerprint:p.fingerprint, confirmed:true};
    assert.throws(() => release(f,{...op,confirmed:false}), {code:'EXPLICIT_REVIEW_REQUIRED'});
    assert.throws(() => release(f,{...op,fingerprint:'a'.repeat(64)}), {code:'STALE_REVIEW'});
    assert.throws(() => release({...f,root:require('node:os').tmpdir()},op), {code:'ISOLATED_FIXTURE_REQUIRED'});
    // Exercise races on synthetic rows only; roll back every fault injection.
    for (const [sql,code] of [
        ["UPDATE mobile_sessions SET expires=expires+900000 WHERE id=substr(?,9)",'PROVEN_EXPIRED_DESKTOP_REQUIRED'],
        ["DELETE FROM mobile_sessions WHERE id=substr(?,9)",'PROVEN_EXPIRED_DESKTOP_REQUIRED'],
        ["UPDATE works SET principal='jsostudio:coordination' WHERE principal=?",'DESKTOP_WORK_REQUIRED'],
        ["UPDATE works SET principal='mobile:fixture' WHERE principal=?",'DESKTOP_WORK_REQUIRED'],
        ["UPDATE works SET pending_final_json='{}' WHERE principal=?",'WORK_NOT_ELIGIBLE'],
        ["UPDATE work_invocations SET status='dispatched' WHERE status='unknown' AND work_id IN (SELECT id FROM works WHERE principal=?)",'TOOL_RECEIPTS_CHANGED'],
        ["UPDATE work_invocations SET plugin_name='Changed' WHERE work_id IN (SELECT id FROM works WHERE principal=?)",'STALE_REVIEW']
    ]) {
        assert.throws(() => f.core.store.batch(() => {
            db.prepare(sql).run(original.principal);
            assert.throws(() => release(f,op), {code});
            throw Error('rollback synthetic race');
        }), /rollback synthetic race/);
    }
    assert.equal(f.core.store.work(workId).status,'review_required');
    assert.equal(attempts(),1);
    const result = release(f,op);
    assert.equal(result.status,'review_released');
    assert.equal(result.operator,'operator:expired-desktop-review');
    assert.equal(result.errorCode,'TOOL_EXECUTION_UNCONFIRMED');
    assert.deepEqual(release(f,op),result);
    assert.throws(() => release(f,{...op,workId:randomUUID()}), {code:'REQUEST_ID_REUSED'});
    assert.throws(() => release(f,{...op,requestId:randomUUID()}), {code:'WORK_NOT_ELIGIBLE'});
    assert.equal(db.prepare('SELECT expires FROM mobile_sessions WHERE id=?').get(id).expires,expires);
    verify();
    const next = await send(other,'new isolated message');
    await wait(() => f.core.store.work(next.serverSession.executionId).status === 'completed','post-review send');
    verify();
});

test('lab console binds typed confirmation to one displayed work; cancellation keeps the fence', async t => {
    const { f, workId, owner, original, db, verify } = await setup(t,true);
    await owner.close();
    const { expires } = db.prepare('SELECT expires FROM mobile_sessions WHERE id=?').get(original.principal.slice(8));
    await delay(Math.max(0, expires - Date.now() + 5));
    for (const text of ['', 'yes', 'RELEASE ' + randomUUID()]) {
        const r = await confirmInConsole(f,workId,{question:async prompt => {
            assert.match(prompt,/"FixtureBrowser" · unknown/);
            assert.doesNotMatch(prompt,/one isolated command/);
            return text;
        }});
        assert.equal(r.cancelled,true);
        assert.equal(f.core.store.work(workId).status,'review_required');
    }
    const r = await confirmInConsole(f,workId,{question:async ()=>'RELEASE '+workId});
    assert.equal(r.status,'review_released');
    verify();
});

test('a linked host record corroborates only its exact invocation, never settles an unknown effect', async t => {
    const { BOX } = require('./fixtures/coreSingleHarness.cjs');
    assert.ok(process.env.VCP_TEST_SERVER);
    const records = require(BOX + '/modules/toolCallRecordStore');
    records.initialize();
    const previous = records.getConfig();
    if (!previous.enabled) records.saveConfig({enabled:true});
    t.after(() => {
        if (!previous.enabled) records.saveConfig(previous);
        records.shutdown();
    });
    const handle = records.beginRecord({ toolName: 'FixtureBrowser', args: { secret:'fixture-only' } });
    const { owner, other, descriptor, attempts, f, workId } = await setup(t, false, { recordId:handle.id });
    const status = async client => (await client.runtime.getExecutionStatus(descriptor)).executions[0].recovery;
    const read = async () => (await status(owner)).evidence.find(row => row.state === 'unknown');
    assert.equal((await read()).host, 'pending');
    const stale=(await status(owner)).evidenceVersion;
    assert.match(stale,/^[a-f0-9]{64}$/);
    assert.equal((await status(other)).evidenceVersion,undefined);
    records.finishRecord(handle, { success:true, result:'private return' });
    assert.equal(records.readToolReceipt(handle.id, 'FixturePlanner'), 'unknown');
    assert.equal((await read()).host, 'host_returned');
    const payload={descriptor,requestId:workId,confirmed:true};
    await assert.rejects(owner.runtime.abandonSharedSend(payload),{code:'WORK_REVIEW_VERSION_REQUIRED'});
    await assert.rejects(owner.runtime.abandonSharedSend({...payload,evidenceVersion:stale}),{code:'WORK_REVIEW_STALE'});
    assert.notEqual((await status(owner)).evidenceVersion,stale);
    assert.equal((await status(other)).evidence, undefined);
    assert.doesNotMatch(JSON.stringify(await status(owner)), /private return|fixture-only|recordId/);
    assert.equal(attempts(), 1);
    assert.ok(f.core.store.unresolved(workId));
    assert.equal(f.core.store.work(workId).status, 'review_required');
    const version=(await status(owner)).evidenceVersion;
    const result=await owner.runtime.abandonSharedSend({...payload,evidenceVersion:version});
    assert.equal(result.status,'review_released');
    assert.equal(attempts(),1);
});

for (const mode of ['stage','finish','persistent','permanent']) {
    test('local archive recovery without redispatch or duplicate message / ' + mode, async t => {
        const { localProvider, host, coreFixture } = require('./fixtures/coreSingleHarness.cjs');
        const provider = await localProvider(t);
        const f = await coreFixture(t, host(provider).chat);
        const { descriptor } = await f.define({});
        const owner = await f.desktop();
        const method = mode === 'stage' ? 'saveFinal' : 'finish';
        const store = f.core.store;
        const original = store[method].bind(store);
        let writes = 0;
        store[method] = (...args) => {
            writes++;
            const receipt = mode !== 'stage' ? original(...args) : null; // force a rollback after insertion
            if (writes === 1 || mode === 'persistent') {
                throw Object.assign(Error('synthetic'), { code:'ERR_SQLITE_ERROR', errcode: mode === 'permanent' ? 10 : 5 });
            }
            return mode === 'stage' ? original(...args) : receipt;
        };
        const sent = await owner.runtime.prepareSharedSend({ descriptor, serverSession:true,
            message:{ id:randomUUID(), role:'user', content:'local write fault' } });
        const id = sent.serverSession.executionId;
        await wait(() => writes && !f.core.runner.running.size, 'archive');
        assert.equal(writes, mode === 'permanent' ? 1 : 2);
        if (['persistent','permanent'].includes(mode)) {
            assert.ok(store.work(id).pending_final_json);
            assert.equal(store.work(id).status, 'running');
            assert.equal(store.work(id).reply_message_id, null);
        } else assert.equal(store.work(id).status, 'completed');
        await owner.close();
        await f.restart();
        const work = f.core.store.work(id);
        assert.equal(work.status, 'completed');
        assert.equal(work.pending_final_json, null);
        assert.equal(f.core.store.history(work).filter(m => m.role === 'assistant').length, 1);
        assert.equal(provider.calls.length, 1);
    });
}

test('a second SQLite writer blocks actual tool settlement once without a second tool call', async t => {
    const { DatabaseSync } = require('node:sqlite');
    const { BOX, host, coreFixture, localProvider } = require('./fixtures/coreSingleHarness.cjs');
    const execution = require(BOX + '/modules/requestExecutionContext');
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const f = await coreFixture(t, chat);
    const { descriptor } = await f.define({});
    const owner = await f.desktop();
    const db = f.core.store.db;
    const writer = new DatabaseSync(db.location());
    t.after(() => writer.close());
    db.exec('PRAGMA busy_timeout=1');
    let calls = 0, blocked = 0;
    const prepare = db.prepare.bind(db);
    db.prepare = sql => {
        const statement = prepare(sql);
        if (sql.startsWith('UPDATE work_invocations SET status=?,result_json=')) {
            const run = statement.run.bind(statement);
            statement.run = (...args) => {
                try { return run(...args); }
                catch (error) {
                    assert.equal(error.errcode & 255,5);
                    blocked++;
                    writer.exec('ROLLBACK');
                    throw error;
                }
            };
        }
        return statement;
    };
    const native = chat.executeTurn.bind(chat);
    chat.executeTurn = async (...args) => {
        execution.assertDispatch();
        await execution.runToolInvocation({pluginName:'FixtureOnce'},async () => {
            calls++;
            writer.exec('BEGIN IMMEDIATE');
            return 'isolated';
        });
        return native(...args);
    };
    const sent = await owner.runtime.prepareSharedSend({ descriptor, serverSession:true,
        message:{id:randomUUID(),role:'user',content:'contention'} });
    const id = sent.serverSession.executionId;
    await wait(() => f.core.store.work(id).status === 'completed','busy settlement');
    assert.equal(blocked,1);
    assert.equal(calls,1);
    assert.equal(provider.calls.length,1);
    assert.equal(db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(id).status,'returned');
});
