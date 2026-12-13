'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,symlinkSync,realpathSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {execFileSync}=require('node:child_process');
const {BOX,CHAT}=require('./fixtures/coreSingleHarness.cjs');
const {recoveryFixture}=require('./fixtures/workRecovery.cjs');
const {studioContinuity}=require('./fixtures/studioContinuity.cjs');
const {DatabaseSync}=require('node:sqlite');

function snapshot(repo,revision,files){
    assert.ok(process.env.VCP_TEST_SERVER);
    const dest=mkdtempSync(join(tmpdir(),'compat-'));
    const tar=execFileSync('git',['archive',revision,'--',...files],{cwd:repo,maxBuffer:256*1024*1024});
    execFileSync('tar',['xf','-','-C',dest],{input:tar});
    return dest;
}

test('old desktop cannot bypass the new release contract, original SQLite survives R1 → R2 → R1 → R2',
    {skip:!process.env.VCP_TEST_VERSION_ROLLBACK,timeout:35000},async t=>{
    const old=snapshot(resolve(__dirname,'../..'),'e9f3b4443a91842c055b2b3eb421c7b9ebbc0772',
        ['apps/server','apps/desktop/modules','apps/desktop/VCPDistributedServer','apps/desktop/package.json']);
    const server=join(old,'apps/server'),desktop=join(old,'apps/desktop');
    for(const [src,dst] of [[BOX,server],[CHAT,desktop]])
        symlinkSync(realpathSync(join(src,'node_modules')),join(dst,'node_modules'));
    symlinkSync(realpathSync(join(BOX,'Plugin/NativeSync/mobile-dist')),join(server,'Plugin/NativeSync/mobile-dist'));
    const Legacy=require(server+'/core/service').CoreService;
    const {f,owner,other,workId,descriptor,attempts,original}=await recoveryFixture(t);
    await owner.close();await other.close();
    const storageId=f.core.store.storageId;
    let proof;
    const status=async client=>(await client.runtime.getExecutionStatus(descriptor)).executions[0];
    const check=hasTable=>{
        const {store}=f.core;
        assert.equal(!!store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='core_invocation_observations'").get(),hasTable);
        assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
        if(proof)assert.deepEqual(store.db.prepare('SELECT * FROM core_invocation_observations').get(),proof);
        assert.equal(store.storageId,storageId);
        assert.deepEqual(store.work(workId),original);
        assert.equal(store.history(original).length,1);
        assert.ok(store.unresolved(workId));
        assert.equal(attempts(),1);
    };
    await f.restart({},Legacy);
    check(false);
    const newOnOld=await f.desktop('owner');
    assert.equal((await status(newOnOld)).canAbandon,false);
    await newOnOld.close();
    await f.restart({continuity:true});
    check(true);
    // Persist a real metadata-only transport observation via the same
    // invocation bridge used by the browser, then carry it through R1.
    const native=require(BOX+'/modules/requestExecutionContext');
    const {wait}=require('./fixtures/coreSingleHarness.cjs');
    const phone=await f.mobile(),extra=await f.define({topicId:'observer-upgrade'});
    const originalTurn=f.options.chat.executeTurn;
    f.options.chat.executeTurn=async()=>{
        native.assertDispatch();
        const lost=Error('interrupted transport');
        return native.runToolInvocation({pluginName:'Fixture',unconfirmedError:lost},async()=>{
            const requestId='synthetic-read',ticket=native.reserveObservation(requestId,'page_read');
            assert.equal(native.observeReceipt({pluginName:'Fixture',requestId,ticket,status:'returned',reconnected:true}),true);
            throw lost;
        });
    };
    const prior=await phone.call(extra.route+'/send',{requestId:'upgrade-observation',text:'record one synthetic receipt'},202);
    await wait(()=>f.core.store.work(prior.id).status==='review_required','observation');
    f.options.chat.executeTurn=originalTurn;
    proof=f.core.store.db.prepare('SELECT * FROM core_invocation_observations').get();
    assert.equal(proof.status,'returned');
    const oldOnNew=await f.desktop('owner',undefined,desktop);
    assert.equal((await status(oldOnNew)).owner,true);
    await assert.rejects(oldOnNew.runtime.abandonSharedSend({descriptor,requestId:workId,confirmed:true}),
        {code:'WORK_REVIEW_VERSION_REQUIRED'});
    await oldOnNew.close();
    await f.restart({},Legacy);
    check(true);
    const legacy=await f.desktop('owner',undefined,desktop);
    assert.equal((await status(legacy)).state,'review_required');
    await legacy.close();
    await f.restart({continuity:true});
    check(true);
    const modern=await f.desktop('owner');
    const {recovery}=await status(modern);
    assert.ok(recovery.evidenceVersion);
    assert.equal((await modern.runtime.abandonSharedSend({descriptor,requestId:workId,confirmed:true,
        evidenceVersion:recovery.evidenceVersion})).status,'review_released');
    assert.equal(attempts(),1);
});

test('JSO pre-recovery code reads the decision and actual schedule after enabling the observation table',
    {skip:!process.env.VCP_TEST_VERSION_ROLLBACK||!process.env.JSO_TEST_ROOT,timeout:30000},async t=>{
    const root=process.env.JSO_TEST_ROOT;
    const old=snapshot(root,'7e79e5d32320ebf60c2bbd4f5b84f7c48f2c1496',['src','contracts','docs/operations','public','package.json']);
    symlinkSync(realpathSync(join(root,'node_modules')),join(old,'node_modules'));
    const c=await studioContinuity(t);
    const confirmed=await c.confirm();
    assert.equal(confirmed.data.recovery.status,'verified');
    const {filename,callbackKey}=await c.handoff();
    const {createStudioCoordinationRuntime}=await import(join(old,'src/studio-coordination-submit.mjs'));
    const {createSchedulingV2Application}=await import(join(old,'src/server.mjs'));
    const legacy=createStudioCoordinationRuntime({filename,orderDb:c.db,origin:c.origin,authorityKey:callbackKey,
        allowLoopback:true,enableDecisions:true,mayUseOrder:()=>true,core:{submit(){throw Error('NO_RESUBMIT');},receipt(){},review(){}}});
    const {agentService}=createSchedulingV2Application({store:c.fixture.server.store,authenticate:()=>null});
    const db=new DatabaseSync(filename,{readOnly:true});
    try{
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
        assert.ok(db.prepare('SELECT observed FROM studio_investigation WHERE version=?').get(c.version).observed);
        const {createTrustedPrincipal}=await import(join(old,'src/authorization-v2.mjs'));
        const principal=createTrustedPrincipal({subjectId:'Jenn',role:'viewer',resourceIds:['Jenn']}).principal;
        const result=agentService.readReceipt({principal,command:{operationId:'STUDIO-C-'+c.version}});
        assert.equal(result.ok,true);
        assert.equal(result.receipt.after.plannedStart,c.requestC.startsAt);
        assert.equal(c.counters().executions,1);
    }finally{db.close();legacy.close();}
});
