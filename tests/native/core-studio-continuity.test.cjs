'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {studioContinuity}=require('./fixtures/studioContinuity.cjs');
const enabled={skip:!process.env.JSO_TEST_ROOT,timeout:35000};

test('Kaka actively reconciles a committed move without resubmitting and survives restart',enabled,async t=>{
    const c=await studioContinuity(t);
    const work=c.work();
    const result=await c.confirm();
    assert.equal(result.status,200,JSON.stringify(result.data));
    assert.equal(result.data.state,'applied');
    assert.deepEqual(result.data.recovery,{source:'agent',order:['CURRENT','RECEIPT'],operation:'verified',goal:'matches',status:'verified',currentWindow:result.data.decision,waiting:false});
    const review=await c.ownerCall('review');
    assert.deepEqual(review.data.recovery,result.data.recovery);
    assert.equal(review.data.decision.start,c.requestC.startsAt);
    assert.equal(c.provider.calls.length,3);
    const packet=c.provider.calls[1];
    assert.equal(packet.tools,undefined);
    assert.doesNotMatch(JSON.stringify(packet),new RegExp([c.taskId,c.requestC.requestId,c.version,'合成拍摄','建议先核对','同事 C'].join('|')));
    assert.equal((await c.colleague()).body.recovery,undefined);
    assert.equal((await c.ownerCall('reconcile',{version:c.version},'different')).status,403);
    assert.equal((await c.ownerCall('reconcile',{version:require('node:crypto').randomUUID()})).status,403);
    await c.restart();
    assert.deepEqual((await c.reconcile()).data.recovery,result.data.recovery);
    assert.equal((await c.confirm()).data.state,'applied');
    assert.equal(c.counters().executions,1);
    assert.equal(c.counters().operations,1);
    assert.equal(c.counters().revisionDelta,1);
    assert.equal(c.provider.calls.length,3);
    assert.deepEqual(c.work(),work);
});

async function changeSchedule(c){
    const row=c.db.prepare('SELECT * FROM revision_counters WHERE id=1').get();
    const config=c.db.prepare('SELECT config_digest FROM scheduling_config_versions WHERE config_version=(SELECT config_version FROM scheduling_active_config WHERE id=1)').get();
    await c.fixture.ok('/api/v3/business/schedule-items/'+c.scheduleId+'/reschedule',{
        operationId:'LATER-AUTHORIZED-CHANGE',scheduleItemId:c.scheduleId,resourceId:'Jenn',
        plannedStart:'2026-10-14T02:00:00.000Z',plannedEnd:'2026-10-14T02:30:00.000Z',
        expectedScheduleRevision:row.schedule_revision,expectedProjectionRevision:row.projection_revision,
        configDigest:config.config_digest});
}

test('HTTP loss before restart, later owner move: trace the later receipt without undoing it',enabled,async t=>{
    const c=await studioContinuity(t,{loseHTTP:true,choice:'RECEIPT'});
    await assert.rejects(c.confirm(),/fetch failed/);
    assert.equal(c.counters().operations,1);
    await c.restart();
    await changeSchedule(c);
    const [a,b]=await Promise.all([c.reconcile(),c.reconcile()]);
    const r=[a,b].find(response=>response.data.recovery?.source==='agent');
    assert.ok(r,JSON.stringify([a,b]));
    assert.equal(r.data.state,'applied');
    assert.deepEqual(r.data.recovery.order,['RECEIPT','CURRENT','TRACE']);
    assert.equal(r.data.recovery.goal,'changed');
    assert.equal(r.data.recovery.trace,'later_change');
    assert.equal(r.data.recovery.currentWindow.start,'2026-10-14T02:00:00.000Z');
    assert.equal(c.counters().revisionDelta,2);
    assert.equal(c.counters().executions,1);
    assert.equal(c.provider.calls.length,3);
});

test('current state is refreshed after a human change, not frozen by a past successful investigation',enabled,async t=>{
    const c=await studioContinuity(t);
    assert.equal((await c.confirm()).data.recovery.goal,'matches');
    await changeSchedule(c);
    const review=(await c.ownerCall('review')).data;
    assert.equal(review.recovery.changedSinceCheck,true);
    assert.equal(review.recovery.goal,'changed');
    assert.equal(review.recovery.operation,'verified');
    assert.equal(review.recovery.source,'rules');
    assert.equal(c.counters().executions,1);
    assert.equal(c.provider.calls.length,3);
});

for(const mode of ['before','corrupt']){
    test('no false settlement, no re-execution even when model says REPORT / '+mode,enabled,async t=>{
        const c=await studioContinuity(t,{[mode]:true,resolution:'REPORT'});
        const r=await c.confirm();
        assert.equal(r.data.state,'decision_unknown');
        assert.equal(r.data.recovery.source,'rules');
        assert.equal(r.data.recovery.operation,'unknown');
        assert.equal(r.data.recovery.status,'insufficient_evidence');
        assert.equal(r.data.recovery.goal,mode==='corrupt'?'matches':'changed');
        assert.equal(r.data.recovery.trace,'unconfirmed');
        assert.deepEqual(r.data.recovery.order,['CURRENT','RECEIPT','TRACE']);
        await c.restart();
        assert.equal((await c.confirm()).data.state,'decision_unknown');
        assert.equal((await c.reconcile()).data.state,'decision_unknown');
        assert.equal((await c.ownerCall('preview',{orderId:c.taskId,startsAt:c.requestC.startsAt})).status,409);
        assert.equal(c.counters().operations,mode==='corrupt'?1:0);
        assert.equal(c.counters().executions,1);
        assert.equal(c.provider.calls.length,3);
    });
}

for(const mode of ['revoke','ownerRevoked']){
    test('live authority is required at the second boundary / '+mode,enabled,async t=>{
        const hold=Promise.withResolvers();
        const options={provide:(_body,res,checking)=>{
            if(checking)return hold.resolve(res);
            res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'Isolated.'},finish_reason:'stop'}]}));
        }};
        const c=await studioContinuity(t,options);
        const pending=c.confirm();
        const res=await hold.promise;
        if(mode==='revoke')c.revoke();
        else options.ownerRevoked=true;
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'RECEIPT'},finish_reason:'stop'}]}));
        const response=await pending;
        assert.ok([403,409].includes(response.status),JSON.stringify(response));
        assert.equal(response.data.recovery,undefined);
        assert.equal(c.counters().reads,0);
        assert.equal(c.counters().operations,1);
        assert.equal(c.provider.calls.length,2);
    });
}

test('bad plan cannot execute text or tools; factual recovery is still available',enabled,async t=>{
    const c=await studioContinuity(t,{choice:'<script>reschedule()</script>'});
    const r=await c.confirm();
    assert.equal(r.data.recovery.source,'rules');
    assert.equal(r.data.recovery.goal,'matches');
    assert.doesNotMatch(JSON.stringify(r),/reschedule|script/);
    assert.equal(c.counters().executions,1);
    assert.equal(c.provider.calls.length,2);
});

test('no inference on healthy confirmation, invalid scope, ordinary review or a guessed capability',enabled,async t=>{
    const c=await studioContinuity(t,{normal:true});
    const body={requestId:c.requestC.requestId,version:c.version,grant:'Z'.repeat(43)};
    assert.equal((await c.direct('investigate',body)).status,403);
    assert.equal((await c.direct('investigate',{...body,action:'submit'})).status,400);
    assert.equal((await c.direct('investigate',body,{'x-vcp-core-storage-id':'other'})).status,409);
    assert.equal((await c.direct('investigate',body,{authorization:'Bearer wrong'})).status,404);
    assert.equal((await c.confirm()).data.state,'applied');
    assert.equal((await c.ownerCall('review')).data.recovery.source,'rules');
    assert.equal((await c.ownerCall('queue')).data.recovery,undefined);
    assert.equal(c.provider.calls.length,1);
    assert.equal(c.counters().operations,1);
});

test('disabled Core keeps the existing native business receipt path',enabled,async t=>{
    const c=await studioContinuity(t,{enabled:false});
    const r=await c.confirm();
    assert.equal(r.data.state,'applied');
    assert.equal(r.data.recovery.source,'rules');
    assert.equal(r.data.recovery.status,'unavailable');
    assert.equal(c.provider.calls.length,1);
    assert.equal(c.counters().executions,1);
});

test('lost proposal adoption recovers only the selected insert, never repeats adoption',enabled,async t=>{
    const c=await studioContinuity(t,{insert:true});
    const r=await c.confirm();
    assert.equal(r.data.state,'applied',JSON.stringify(r));
    assert.equal(r.data.recovery.operation,'verified');
    assert.equal(r.data.recovery.goal,'matches');
    assert.equal(r.data.recovery.source,'agent');
    await c.restart();
    assert.equal((await c.reconcile()).data.recovery.goal,'matches');
    assert.equal(c.counters().executions,1);
    assert.equal(c.counters().revisionDelta,1);
    assert.equal(c.db.prepare('SELECT COUNT(*) n FROM schedule_item_tasks WHERE task_id=?').get(c.ready).n,1);
});

test('lost recovery responses share a durable per-decision budget across restarts',enabled,async t=>{
    const c=await studioContinuity(t,{dropCheck:true});
    const initial=await c.confirm();
    assert.equal(initial.data.state,'applied');
    assert.equal(initial.data.recovery.source,'rules');
    await c.restart();
    for(let i=0;i<6;i++)assert.equal((await c.reconcile()).data.state,'applied');
    const exhausted=(await c.ownerCall('review')).data;
    assert.equal(exhausted.recovery.status,'exhausted');
    assert.equal(exhausted.recovery.waiting,false);
    assert.equal(exhausted.resumeVersion,undefined);
    await c.restart();
    assert.equal((await c.reconcile()).data.recovery.status,'exhausted');
    const receipts=c.f.core.store.db.prepare("SELECT op_id FROM idempotency_receipts WHERE principal='internal:authorized-investigation-v1'").all();
    assert.equal(receipts.filter(r=>r.op_id.includes('_round_')).length,4);
    assert.equal(receipts.filter(r=>r.op_id.endsWith('_plan')).length,1);
    assert.equal(c.provider.calls.length,3);
    assert.equal(c.counters().executions,1);
    assert.equal(c.counters().operations,1);
});
