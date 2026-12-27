'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createHash}=require('node:crypto');
const BOX=process.env.VCP_TEST_SERVER || path.resolve(__dirname,'../../apps/server');
const runTests=require(BOX+'/Plugin/ProjectForge/tests.cjs');

async function fixture(t,files) {
    const root=await fs.mkdtemp(path.join(os.tmpdir(),'forge-receipt-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const inventory=[];
    for(const [name,source] of Object.entries(files)){
        await fs.writeFile(path.join(root,name),source);
        inventory.push({name,sha256:createHash('sha256').update(source).digest('hex')});
    }
    return {root,state:{files:inventory}};
}
function assertReceipt(outcome,expected,stale=false){
    const {summary,...fields}=runTests.receipt(outcome,stale);
    assert.deepEqual(fields,{command:'RunTests',statusScope:'tool_call',deliveryStatus:'not_applicable',...expected});
    assert(summary);
}
test('RunTests: absent inventory is not executed or verified, without launching a runner',async t=>{
    const {root,state}=await fixture(t,{'answer.js':'module.exports=1;'});
    let checks=0;
    const out=await runTests(root,state,undefined,()=>checks++);
    assert.equal(checks,1);
    assert.equal(out.available,false);
    assert.equal(out.executed,false);
    assert.equal(out.verified,false);
    assert.equal(out.reason,'NO_NODE_TEST_FILES');
    assertReceipt(out,{executionStatus:'not_executed',verificationStatus:'not_executed'});
});
for(const passed of [true,false])test('RunTests: actual isolated snapshot distinguishes '+(passed?'pass':'failed assertion'),async t=>{
    const {root,state}=await fixture(t,{
        'answer.cjs':'module.exports=1;',
        'answer.test.cjs':"require('node:test')('answer',()=>require('node:assert').equal(require('./answer.cjs'),"+(passed?1:2)+"));\n"
    });
    const out=await runTests(root,state,new AbortController().signal,()=>{});
    assert.equal(out.available,true);
    assert.equal(out.executed,true);
    assert.equal(out.exit,passed?0:1);
    assert.equal(out.verified,passed);
    assertReceipt(out,{executionStatus:'completed',verificationStatus:passed?'passed':'failed'});
    assertReceipt(out,{executionStatus:'completed',verificationStatus:'stale'},true);
});
test('RunTests: a zero exit without verified positive evidence is not passed',()=>{
    assertReceipt({available:true,executed:true,exit:0,verified:false},
        {executionStatus:'completed',verificationStatus:'unverified'});
});
