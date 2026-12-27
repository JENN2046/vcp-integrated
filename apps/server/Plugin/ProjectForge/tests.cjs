'use strict';
// No command string is accepted. A private mount namespace exposes only a
// verified read-only snapshot, the Node executable and its runtime libraries.
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createHash}=require('node:crypto');

async function withSnapshot(root,version,run){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vcp-project-test-'));
    try {
        for(const file of version.files){
            const fd=fs.openSync(path.join(root,file.name),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
            try{
                const st=fs.fstatSync(fd);
                if(!st.isFile()||st.nlink!==1||st.size>4194304)throw Error('SOURCE_CHANGED');
                const data=Buffer.alloc(st.size);
                if(fs.readSync(fd,data,0,st.size,0)!==st.size||createHash('sha256').update(data).digest('hex')!==file.sha256)
                    throw Error('SOURCE_CHANGED');
                const dest=path.join(dir,file.name);
                fs.mkdirSync(path.dirname(dest),{recursive:true});
                fs.writeFileSync(dest,data,{flag:'wx'});
            } finally {fs.closeSync(fd);}
        }
        return await run(dir);
    }finally{fs.rmSync(dir,{recursive:true});}
}

module.exports=async(root,version,signal,check)=>{
    if(!version.files.some(x=>/\.test\.(?:c?js|mjs)$/.test(x.name))) {
        check();
        return {available:false,executed:false,verified:false,reason:'NO_NODE_TEST_FILES',output:'该项目没有自带的 Node 测试，未执行。'};
    }
    return withSnapshot(root,version,async dir=>{
        const {exit,output}=await require('./isolatedNode.cjs')(dir,signal,check);
        const tests=Number(output.match(/^ℹ tests (\d+)$/m)?.[1]);
        const passed=Number(output.match(/^ℹ pass (\d+)$/m)?.[1]);
        return {available:true,executed:true,exit,verified:exit===0 && tests>0 && tests===passed,output:output.slice(-5000)};
    });
};
module.exports.withSnapshot=withSnapshot;

// The direct-plugin envelope's status is the call result, not proof that the
// test runner executed, all tests passed, the source is still current or
// anything was delivered. Emit the actual test evidence next to that status.
module.exports.receipt=(tests,stale=false)=>{
    const executionStatus=tests.executed===true?'completed':'not_executed';
    const verificationStatus=stale?'stale':executionStatus==='not_executed'?'not_executed':
        tests.verified===true?'passed':tests.exit!==0?'failed':'unverified';
    const summary={
        stale:'测试查询已返回，但工程版本已变化；不可作为当前版本测试通过的依据。',
        not_executed:'工具调用已返回，但没有执行测试，不能认定测试通过。',
        passed:'隔离快照的 Node 测试已执行并验证通过。',
        failed:'隔离快照的测试运行失败，不能认定测试通过。',
        unverified:'测试运行器已返回，但没有充分的通过证据，不能认定测试通过。'
    }[verificationStatus];
    return {command:'RunTests',statusScope:'tool_call',executionStatus,
        verificationStatus,deliveryStatus:'not_applicable',summary};
};
