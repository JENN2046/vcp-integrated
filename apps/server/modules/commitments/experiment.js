'use strict';

const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {digest}=require('../approvalReceiptAuthority');
const {fail}=require('./store');
const isolatedNode=require('../../Plugin/ProjectForge/isolatedNode.cjs');
const root=path.resolve(__dirname,'../..');
const files=['core/agentAssistant.js','core/aaAttemptState.js','core/store.js','core/nativeCapabilityGrants.js','core/turnSink.js',
    'modules/requestExecutionContext.js','modules/commitments/aaProbe.cjs','Plugin/AgentAssistant/delegationContinuity.js',
    'Plugin/NativeSync/sync/protocol.js','Plugin/NativeSync/sync/contracts.generated.cjs',
    'Plugin/NativeSync/sync/canonical/canonical.js','Plugin/NativeSync/sync/canonical/hash.js',
    'Plugin/ProjectForge/isolatedNode.cjs','Plugin/ProjectForge/isolationHost.cjs','modules/commitments/experiment.js'];

function fingerprint(dest){
    const manifest={};
    for(const name of files){
        const file=path.join(root,name);
        if(fs.realpathSync(file)!==file || !fs.lstatSync(file).isFile())throw fail('R3_REFERENCE_CHANGED');
        const bytes=fs.readFileSync(file);
        manifest[name]=createHash('sha256').update(bytes).digest('hex');
        if(dest){
            const out=path.join(dest,name);
            fs.mkdirSync(path.dirname(out),{recursive:true});
            fs.writeFileSync(out,bytes,{flag:'wx',mode:0o400});
        }
    }
    return digest(manifest);
}

function steps(text){
    if(typeof text!=='string'||text.length>160)return;
    const ops=text.split(/[,，\s]+/u).filter(Boolean);
    if(!ops.length||ops.length>10)return;
    let done=false,hidden=false,reopened=false;
    for(const op of ops){
        if(op==='finish'||op==='fail'){
            if(done||reopened)return;
            done=true;
        }else if(op==='hide'||op==='restore'){
            if(!done || hidden===(op==='hide'))return;
            hidden=!hidden;
        }else if(op==='reopen')reopened=true;
        else if(!['online','offline','refresh'].includes(op))return;
    }
    return ops;
}

function design(args){
    const {hypothesis,initial,predict}=args;
    const control=steps(args.control),variant=steps(args.variant);
    if(!control||!variant||control.join()===variant.join()||
        ![...control,...variant].some(op=>['finish','fail'].includes(op))||
        typeof hypothesis!=='string'||!hypothesis.trim()||hypothesis.length>300||/[{}<>\u0000-\u001f]/u.test(hypothesis)||
        !['covered','adopt','defer'].includes(initial)||typeof predict!=='string')return;
    const predictions=predict.split(/[,，\s]+/u).filter(Boolean);
    if(predictions.length!==2||!predictions.every(x=>['visible','hidden'].includes(x)))return;
    return {hypothesis,initial,control,variant,predictions};
}

async function run(plan,policy,signal,check) {
    check();
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'r3-trial-'));
    try{
        if(fingerprint(dir)!==policy.trial)throw fail('R3_REFERENCE_CHANGED');
        fs.writeFileSync(path.join(dir,'plan.json'),JSON.stringify({control:plan.control,variant:plan.variant}),{flag:'wx'});
        const {output}=await isolatedNode(dir,signal,check,true);
        const observations=JSON.parse(output);
        const matched=['control','variant'].map((group,i)=>{
            const result=observations[group];
            if(typeof result?.visible!=='boolean'||result.otherTopic!==false)throw fail('R3_EXPERIMENT_INVALID');
            return result.visible===(plan.predictions[i]==='visible');
        });
        return {revision:policy.integrated.revision,program:policy.trial,plan,observations,matched};
    }finally{fs.rmSync(dir,{recursive:true});}
}
module.exports={fingerprint,design,run};
