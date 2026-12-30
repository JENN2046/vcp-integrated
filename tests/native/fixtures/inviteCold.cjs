'use strict';
// Separate Node process. The parent closes Core and Forge before passing
// their synthetic paths. No listener, model, session or plugin cache is shared.
const assert=require('node:assert/strict');
const {BOX,host}=require('./coreSingleHarness.cjs');
const {CoreService}=require(BOX+'/core/service');
const native=require(BOX+'/modules/requestExecutionContext');
const aa=require(BOX+'/Plugin/AgentAssistant/AgentAssistant');
const forge=require(BOX+'/Plugin/ProjectForge/index.cjs');
const {directory,workspace,workId,taskId,project,owner,expected,creator}=JSON.parse(process.argv[2]);
assert.ok(process.env.VCP_TEST_SERVER && directory.startsWith(process.env.TMPDIR+'/core-remote-test-'));
async function verify(){
    const {chat,pluginManager:pm}=host({url:'http://127.0.0.1:1'});
    let attempts=0;
    chat.executeTurn=async()=>{attempts++;throw Error('unexpected model request');};
    aa.initialize({PORT:'1',Key:'fixture-only'},{});
    const core=new CoreService({directory,workspace,chat,jevService:null});
    try{
        const row=core.store.db.prepare('SELECT * FROM core_aa_tasks WHERE id=?').get(taskId);
        const work=core.store.work(workId);
        assert.equal(row.work_id,workId);
        assert.equal(row.state,expected);
        assert.equal(native.projectInvitation(),undefined);
        const authority=()=>require(BOX+'/core/nativeCapabilityGrants').createWorkAuthority(core.readNativeGrants,workspace,'aa:PEER',()=>{});
        native.runCoreTurn({workId,coreNativeAuthority:authority(),assistantTransport(){},fence(){}},()=>{
            for(const command of ['AcceptInvitation','ReadCode','EditCode'])
                assert.throws(()=>forge.assertCoreAuthority({command,projectId:project,path:'idea.txt'}),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
        });
        if(expected==='unknown'){
            assert.equal(work.status,'review_required');
            assert.throws(()=>require(BOX+'/core/fileEffectFence').check(core.store,
                require(BOX+'/modules/fileOperationReceipt').projectEffect(process.env.VCP_CORE_R3_NATIVE_SPACE)),
                {code:'FILE_WRITE_REVIEW_REQUIRED'});
        } else {
            assert.equal(work.status,'completed');
            const receipt=core.runner.agentAssistant.checkedArchive(work,row);
            assert.match(receipt.resultContent,/REPORT_ONLY/);
            const fact=JSON.parse(receipt.resultContent.split('\n')[0]);
            assert.equal(fact.projectId,project);
            assert.equal(fact.owner,owner);
            assert.equal(fact.agentId,'aa:PEER');
            // Cold re-open without a previous ListFiles: exercise just the forge
            // binding. Real AA acceptance and live grants are checked in the parent.
            const offer=await forge.invite({owner,projectId:project,taskId:'cold-check',agentId:'aa:PEER',
                space:process.env.VCP_CORE_R3_NATIVE_SPACE,access:'read',check(){},
                confirmLegacy:id=>assert.ok(creator===null && core.readNativeGrants(workspace,owner).legacyProjectIds.includes(id))});
            assert.equal(offer.decision,'pending');
            offer.close();
            assert.throws(()=>offer.check(),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
        }
        assert.equal(attempts,0);
        console.log('COLD_OK',expected,'providerCalls='+attempts);
    } finally {
        await core.close();
        await forge.shutdown();
        await aa.shutdown();
        await pm.toolApprovalManager.shutdown();
        require(BOX+'/modules/toolCallRecordStore').shutdown();
    }
}
verify().then(()=>process.exit(0),err=>{console.error(err);process.exit(1);});
