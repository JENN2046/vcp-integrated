'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const linux=require('../apps/server/Plugin/LinuxShellExecutor/core/OutputFormatter');
for(const [exitCode,outcome] of [[0,'success'],[127,'failed'],[null,'unknown'],[undefined,'unknown']]) {
    test('018 Linux completed exit '+exitCode,()=>{
        const text=linux.formatHostBlock({hostId:'fixture',status:'completed',exitCode,output:''});
        assert.ok(text.includes('command='+outcome),text);
        assert.match(text,/无输出/);
        if(exitCode==null) assert.doesNotMatch(text,/exit: 0/);
    });
}
test('018 Linux a later zero cannot conceal an earlier failure',()=>{
    const text=linux.formatHostBlock({status:'completed',exitCode:0,exitCodes:[127,0],output:'first\nsecond',maxLines:1});
    assert.match(text,/command=failed/);
    assert.match(text,/output=truncated/);
});
test('018 native desktop receipts separate exit, cancellation and output',()=>{
    const render=require('../apps/desktop/VCPDistributedServer/shared/commandReceipt.cjs');
    const receipt={nativeExitCode:127,truncated:false,errorCount:0,terminatingError:false,durationMs:4};
    assert.match(render('completed',receipt),/output=complete.*nativeExit=127.*command=failed/);
    assert.match(render('completed',{...receipt,nativeExitCode:null}),/command=unknown/);
    assert.match(render('completed',{...receipt,nativeExitCode:0,truncated:true}),/output=truncated.*command=success/);
    assert.match(render('cancelled',{...receipt,nativeExitCode:0}),/command=cancelled/);
    assert.match(render('completed',{...receipt,terminatingError:true,nativeExitCode:0}),/command=failed/);
});
test('018 verified delegation keeps the reported blocker visible',async()=>{
    const {continuityLines}=await import('../apps/desktop/modules/renderer/workContinuity.mjs');
    const task={agentBaseName:'fixture',archive:'verified',state:'completed',summary:'ReadCode 未发起',highlight:'已提交报告'};
    const lines=continuityLines({continuity:{delegation:{verified:1,total:1}},nativeTasks:[task]}).join('\n');
    assert.match(lines,/ReadCode 未发起/);
    assert.match(lines,/目标.*待核对/);
});
