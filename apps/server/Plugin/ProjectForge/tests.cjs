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
        return {available:false,verified:false,reason:'NO_NODE_TEST_FILES',output:'该项目没有自带的 Node 测试，未执行。'};
    }
    return withSnapshot(root,version,async dir=>{
        const {exit,output}=await require('./isolatedNode.cjs')(dir,signal,check);
        const tests=Number(output.match(/^ℹ tests (\d+)$/m)?.[1]);
        const passed=Number(output.match(/^ℹ pass (\d+)$/m)?.[1]);
        return {exit,verified:exit===0 && tests>0 && tests===passed,output:output.slice(-5000)};
    });
};
module.exports.withSnapshot=withSnapshot;
