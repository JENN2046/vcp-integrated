'use strict';
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');

// The validation program is shipped code. Only its private tmpfs is writable.
// Regular ProjectForge tests retain their original read-only permissions.
module.exports=async(dir,signal,check,mode=false)=>{
    // The generated program always runs in the restricted test environment.
    // Only the exact legacy boolean selects the fixed, hash-pinned AA probe.
    const trial=mode===true,generated=mode==='generated';
    const args=['--cpu=10','--core=0','--fsize=4194304','--','/usr/bin/bwrap','--die-with-parent','--new-session',
        '--unshare-all','--cap-drop','ALL','--clearenv','--ro-bind',process.execPath,'/bin/node',
        '--ro-bind','/usr/lib/x86_64-linux-gnu','/lib/x86_64-linux-gnu','--ro-bind','/usr/lib64','/lib64',
        '--ro-bind',dir,'/project','--chdir','/project','--dev','/dev','--proc','/proc','--tmpfs','/tmp',
        '--setenv','PATH','/bin','--setenv','LANG','C.UTF-8','--','/bin/node','--max-old-space-size=128',...(trial ?
            // Native continuity requires fsync. Only the pinned release probe
            // uses this mode, never a workspace, plugin or model-supplied script.
            ['--disallow-code-generation-from-strings','/project/modules/commitments/aaProbe.cjs'] :
            ['--permission','--allow-fs-read=/project',...(generated?
                ['--no-addons','--disallow-code-generation-from-strings','/project/.experiment.cjs']:
                ['--test','--test-isolation=none','--test-reporter=spec'])])];
    check();
    let output,exit;
    try{
        const {stdout}=await promisify(execFile)('/usr/bin/prlimit',args,{env:{},cwd:dir,signal,timeout:15000,maxBuffer:32768});
        output=stdout;exit=0;
    }catch(error){
        if(generated||trial||error.code!==1||error.killed||!error.stdout)throw error;
        output=error.stdout+'\n'+error.stderr;exit=1;
    }
    check();
    return {exit,output};
};
