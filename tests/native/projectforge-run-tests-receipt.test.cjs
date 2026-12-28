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
    assert.equal(out.verified,false);
    assert.equal(out.reportedPass,passed);
    if(passed)assert.deepEqual(out.reported,{tests:1,suites:0,passed:1,failed:0,cancelled:0,skipped:0,todo:0,source:'runner_stdout',independent:false});
    assertReceipt(out,{executionStatus:'completed',verificationStatus:passed?'unverified':'failed'});
    assertReceipt(out,{executionStatus:'completed',verificationStatus:'stale'},true);
});
test('RunTests: a zero exit without verified positive evidence is not passed',()=>{
    assertReceipt({available:true,executed:true,exit:0,verified:false},
        {executionStatus:'completed',verificationStatus:'unverified'});
});

const footer='ℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\nℹ duration_ms 1\n';
for(const [name,source,reportedPass] of [
    ['early spoof then all skipped',`console.log(${JSON.stringify(footer)});require('node:test')('skip',{skip:true},()=>{});process.once('exit',()=>console.log('cleanup complete'));`,false],
    // Node counts a loaded test file without registered tests as one passing file.
    ['no registered tests',"console.log('no tests registered');",true],
    ['full forged footer then exit',`process.stdout.write(${JSON.stringify(footer)});process.exit(0);`,true],
])test('RunTests: '+name+' cannot verify passing tests',async t=>{
    const {root,state}=await fixture(t,{'answer.test.cjs':source});
    const out=await runTests(root,state,new AbortController().signal,()=>{});
    assert.equal(out.exit,0);
    assert.equal(out.verified,false);
    assert.equal(out.reportedPass,reportedPass);
    if(name==='early spoof then all skipped')assert.equal(out.reported.skipped,1);
    if(name==='no registered tests')assert.equal(out.reported.tests,1);
    assertReceipt(out,{executionStatus:'completed',verificationStatus:'unverified'});
});
test('RunTests: reject missing or internally inconsistent final runner footer',()=>{
    for(const text of ['ℹ tests 1\nℹ pass 1\n',footer.replace('ℹ skipped 0','ℹ skipped 1'),footer+footer.replace('ℹ skipped 0','ℹ skipped 1')+'cleanup complete\n'])assert.equal(runTests.reportedSummary(text),null);
});

test('RunTests: isolated real passing test permits ordinary exit cleanup logs without independent verification',async t=>{
    const {root,state}=await fixture(t,{'answer.test.cjs':"require('node:test')('pass',()=>{});process.once('exit',()=>console.log('cleanup complete'));"});
    const out=await runTests(root,state,new AbortController().signal,()=>{});
    assert.equal(out.exit,0);
    assert.match(out.output,/ℹ duration_ms [^\n]+\ncleanup complete\s*$/);
    assert.equal(out.reportedPass,true);
    assert.equal(out.reported.passed,1);
    assert.equal(out.verified,false);
    assertReceipt(out,{executionStatus:'completed',verificationStatus:'unverified'});
});
