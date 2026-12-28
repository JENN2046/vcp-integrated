'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {snapshot}=require('../../modules/commitments/nativeWork');
const {digest}=require('../../modules/approvalReceiptAuthority');
const tests=require('./tests.cjs');
const {runExperiment,generate,validate}=require('./experiment.cjs');
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

// Never expose a generic file writer, overwrite switch or a test replacement.
function eligible(file){
    return typeof file==='string' && file.length<=200 && /\.(?:[cm]?js)$/.test(file) &&
        file.split('/').every(s=>/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(s) &&
            !/^(?:node_modules|__tests__|tests?|dist|build|vendor|coverage|config)$/i.test(s) &&
            !/(?:^|[._-])(?:test|spec|config)(?:[._-]|$)/i.test(s));
}
const ok=r=>r?.stage==='observed' && r.cases.every(c=>c.matched);
// Preserve the existing ordinary Develop regression gate; a normal runner
// report is not independent certification, nor a new authorisation.
const passing=r=>r?.reportedPass===true||r?.reason==='NO_NODE_TEST_FILES';
function summary(t){
    return t.available===false?t:{exit:t.exit,verified:t.reportedPass,reportedPass:t.reportedPass,
        verificationScope:'runner_report_only',independentVerified:false,reported:t.reported,output:t.output.slice(-1800)};
}


// Accept only an explicit object wrapper around a direct call. An object
// returned by the module itself can be the defect; never project it away.
// The author must submit the unwrapped call and reproduce every old value.
function wrappedProbe(attempt){
    if(attempt?.before?.stage!=='observed'||attempt.applied||attempt.verified)return;
    const body=/^return\s*\{([^{}]+)\}\s*;?$/.exec(attempt.probe.trim());
    if(!body)return;
    const fields=body[1].split(',').map(s=>s.trim());
    if(fields.at(-1)==='')fields.pop();
    let key,call;
    for(const field of fields){
        if(/^(?:[\w$]+\s*:\s*)?input$/.test(field))continue;
        const match=/^([\w$]+)\s*:\s*(subject(?:\.[\w$]+)*\s*\(\s*input\s*\))$/.exec(field);
        if(!match||call)return;
        [,key,call]=match;
    }
    if(!call)return;
    const observed=[attempt.before,attempt.after].filter(run=>run?.stage==='observed');
    if(!observed.every(run=>run.cases.length===attempt.rows.length && run.cases.every(row=>
        row.matched===false && ['number','string','boolean'].includes(typeof row.expected) &&
        row.actual && typeof row.actual==='object' && !Array.isArray(row.actual) &&
        Object.hasOwn(row.actual,key) && typeof row.actual[key]===typeof row.expected)))return;
    return {key,call,reason:'测量值全部多包了一层对象。保留原用例与预期，仅更正 probe，直接返回原调用的值：return '+call+'; 再重测原件与候选。'};
}

// Plan against the immutable inventory, never paths obtained from a generated
// program. Only the private verified copy will be modified during regression.
function groupPlan(args,state,hasRead){
    if(typeof args.changes!=='string'||Buffer.byteLength(args.changes)>24000)return {reason:'changes 必须是 24KB 以内的 JSON 数组。'};
    let list;
    try{list=JSON.parse(args.changes);}catch{return {reason:'changes JSON 无效。'};}
    if(!Array.isArray(list)||list.length<2||list.length>8)return {reason:'整组应为 2–8 个文件。'};
    const changes=[],seen=new Set();
    for(const item of list){
        const {path:file,operation,content,target}=item||{};
        const repair=operation==='repair';
        if(!eligible(file)||seen.has(file.toLowerCase())||(!repair && operation!=='create') ||
            Object.keys(item).sort().join()!==(repair?'content,operation,path,target':'content,operation,path')||
            typeof content!=='string'||!content.trim()||content.includes('\0')||
            repair&&(typeof target!=='string'||!target.trim()||content===target))
            return {reason:'仅限不同 JS 源文件的新建或唯一片段替换。测试、配置及额外字段不可用。'};
        seen.add(file.toLowerCase());
        const current=state.files.find(x=>x.name===file),parent=path.dirname(file);
        if(repair!==!!current)return {reason:'文件存在性与操作不一致：'+file};
        if(current&&!hasRead(current))return {requiresRead:true,reason:'请先读取：'+file,file};
        if(parent!=='.'&&!state.files.some(x=>x.name.startsWith(parent+'/')))return {reason:'仅支持已有源码目录：'+parent};
        changes.push({...item,expectedHash:current?.sha256||null});
    }
    return {changes};
}

function assemble(dir,changes){
    for(const change of changes){
        const {path:file,expectedHash,target,content}=change;
        const name=path.join(dir,file);
        let next=content;
        if(expectedHash){
            const old=fs.readFileSync(name,'utf8');
            if(sha(old)!==expectedHash||old.indexOf(target)<0||old.indexOf(target)!==old.lastIndexOf(target))
                return 'target 必须与当前 UTF-8 文件的唯一原文完全一致：'+file;
            next=old.replace(target,()=>content);
        }else fs.mkdirSync(path.dirname(name),{recursive:true});
        if(Buffer.byteLength(next)>24000||next.includes('\0')||!next.isWellFormed())return '候选过大或含非文本内容。';
        fs.writeFileSync(name,next,{flag:expectedHash?'w':'wx'});
        change.candidateHash=sha(next);
    }
}
// Only ProjectForge owns the durable journal and can finish a known prepared
// plan. A transport failure is not a reason to send a second mutation.
async function applyGroup({root,forge,attempt,grant,check,fence,signal}){
    const {projectId,changes,base,candidateVersion,directories}=attempt;
    const operationId=attempt.operationId=grant.pinGroup(attempt);
    const manifest=digest(changes);
    const request={command:'ApplyGroup',operationId,projectId,changes,reason:'Signed isolated group',maid:'Nobao'};
    const matches=files=>Array.isArray(files)&&files.length===changes.length&&changes.every(c=>files.some(f=>
        f.filePath===c.path&&f.beforeHash===c.expectedHash&&f.afterHash===c.candidateHash));
    const bound=(params,dir)=>dir===root && params.kind==='applyGroup' && params.operationId===operationId &&
        params.projectId===projectId && digest(params.changes)===manifest;
    const unknown=()=>{throw Error('PROJECT_GROUP_UNCONFIRMED');};
    const status=async()=>{
        signal.throwIfAborted();check();
        const s=await forge.operationStatus(operationId);
        signal.throwIfAborted();check();
        if(s?.operationId!==operationId||s.projectId!==projectId||!matches(s.files))unknown();
        return s;
    };
    let admitted=false;
    try{
        await forge.processToolCall(request,{
            beforeGroupDispatch:bound,
            beforeFileDispatch:(params,dir)=>{
                fence();
                if(admitted||!bound(params,dir))return false;
                admitted=true;
                return true;
            }
        });
    }catch(e){
        if(!admitted)throw e;
        // Never infer success from exception text or from matching files alone.
    }
    if(!admitted)unknown();
    let s=await status();
    if(s.state==='prepared' && typeof forge.resumeApplyGroup==='function'){
        let resumed=false;
        try{
            await forge.resumeApplyGroup(request,{
                beforeGroupDispatch:bound,
                beforeFileDispatch:(params,dir)=>{
                    signal.throwIfAborted();check();
                    if(resumed||!bound(params,dir))return false;
                    const now=snapshot(root);
                    if(now.directories!==directories)return false;
                    // Reconstruct only the original inventory in memory. A changed
                    // dependency or a third version of any target blocks recovery.
                    const before=[];
                    for(const f of now.files){
                        const c=changes.find(x=>x.path===f.name);
                        if(!c){before.push(f);continue;}
                        if(f.sha256!==c.expectedHash && f.sha256!==c.candidateHash)return false;
                        if(c.expectedHash)before.push({name:f.name,sha256:c.expectedHash});
                    }
                    if(digest(before)!==base)return false;
                    resumed=true;
                    return true;
                }
            });
        }catch(e){if(!resumed)throw e;}
        if(!resumed)unknown();
        s=await status();
    }
    const r=s.result;
    if(r?.operationId!==operationId||r.kind!=='applyGroup'||r.projectId!==projectId||!matches(r.files))unknown();
    if(s.state==='syntaxRejected'&&r.status==='syntaxRejected'&&r.review?.syntaxRejected===true&&!r.batchId){
        fence();
        attempt.rejected='syntaxRejected';
        return;
    }
    if(s.state!=='committed'||r.status!=='ok'||!r.batchId)unknown();
    const after=snapshot(root);
    if(after.version!==candidateVersion||after.directories!==directories ||
        !changes.every(c=>after.files.some(f=>f.name===c.path&&f.sha256===c.candidateHash)))unknown();
    attempt.batch=r.batchId;
    attempt.applied=attempt.verified=true;
    return after;
}
module.exports=async({root,state,src,args,projectId,forge,signal,grant,personal=false,check,hasRead})=>{
    // The activity already owns a fenced Work and its private invocation receipts.
    // Only delegated builds participate in proposal acceptance and group recovery.
    if(!grant && !personal)throw Error('MISSING_PROJECT_AUTHORITY');
    const {path:file,operation,content,target}=args;
    const version=state.version;
    const reject=reason=>({file,version,applied:false,reason});
    if(!eligible(file))return reject('仅限普通 .js、.cjs、.mjs 源文件，测试与配置不可改。');
    const group=operation==='group';
    if(operation!=='check' && group!==!!grant?.group)return reject('操作与签署范围不符。');
    if(!['create','repair','check','group'].includes(operation))return reject('无效操作。');
    const plan=group?groupPlan(args,state,hasRead):null;
    if(plan?.reason)return {...reject(plan.reason),...plan};
    if((operation==='create')===!!src)return reject(src?'文件已存在，不能覆盖。':'请确认新文件使用 create。');
    if(!group && operation!=='check' && (typeof content!=='string'||!content.trim()||content.length>24000))return reject('请提供有效的 content。');
    if(operation==='repair' && (typeof target!=='string'||!target.trim()||target.length>24000||content===target))
        return reject('repair 要求唯一原文 target 和不同的 content。');
    function fence(){
        signal.throwIfAborted();
        check();
        const now=snapshot(root);
        if(now.version!==version || grant?.group && now.directories!==state.directories)throw Object.assign(Error('SOURCE_CHANGED'),{code:'SOURCE_CHANGED'});
    }
    const start=grant?grant.beginBuild(version,file,args,state.directories):{};
    if(start.reason)return reject(start.reason);
    try{
        const previous=start.frozen;
        const {hypothesis,design}=previous||args;
        const correction=wrappedProbe(previous);
        const probe=correction?args.probe:(previous||args).probe;
        if(correction && (typeof probe!=='string' || !/^return[ \t]+/.test(probe.trim()) ||
            probe.replace(/\s/g,'').replace(/;$/,'')!=='return'+correction.call.replace(/\s/g,'')))
            return reject(correction.reason);
        if(![hypothesis,design,probe].every(v=>typeof v==='string'&&v.trim()&&v.length<=4000)||hypothesis.length>400)
            return reject('需要 hypothesis、design、probe，代码每段最多 4000 字符。');
        let rows=previous?.rows;
        if(!rows || group && args.append){
            try{
                if(!rows)rows=await generate(design,signal,fence);
                else{
                    if(typeof args.append!=='string'||args.append.length>4000)return reject('追加用例过长。');
                    rows=rows.concat(await generate(args.append,signal,fence));
                    validate(rows);
                }
            }
            catch(e){
                fence();
                if(!e.input && !e.stderr && !(e instanceof SyntaxError))throw e;
                return reject('用例生成失败，请修改 design。'+String(e.stderr||e.message).slice(0,650));
            }
        }
        const attempt={file,operation,base:version,original:src?.sha256||null,
            hypothesis,design,probe,rows,applied:false,verified:false,
            ...(group&&{projectId,directories:state.directories,changes:plan.changes})};
        const before=await tests(root,state,signal,fence);
        attempt.testsBefore=summary(before);
        async function measure(dir,tree){
            const {experiment}=await runExperiment(dir,tree,file,{hypothesis,design,probe},signal,fence,rows);
            if(!experiment)throw Error('INVALID_EXPERIMENT');
            return experiment.stage==='observed'?{stage:'observed',cases:experiment.cases}:
                {stage:experiment.stage,error:experiment.error};
        }
        if(src)attempt.before=await measure(root,state);
        if(correction && (attempt.before?.stage!=='observed' ||
            !previous.before.cases.every((row,i)=>row.actual[correction.key]===attempt.before.cases[i]?.actual)))
            return reject('更正后的 probe 未复现原件的逐项观测值，保留原用例，不写入。');
        const finish=(reason,after=state)=>{
            const receipt={version:after.version,file,development:{...attempt,reason:wrappedProbe(attempt)?.reason||reason}};
            grant?.recordBuild(receipt);
            return receipt;
        };
        if(operation==='check'){
            attempt.verified=passing(before)&&ok(attempt.before);
            return finish(attempt.verified?'当前版本通过检查，未改动。':'检查发现差异，请核实后修复。');
        }
        if(src&&ok(attempt.before)&&passing(before))return finish('未复现缺陷，不写入。请补充能复现的用例或仅核对。');
        const failure=await tests.withSnapshot(root,state,async dir=>{
            const changes=group?plan.changes:[{path:file,expectedHash:src?.sha256,target,content}];
            const reason=assemble(dir,changes);
            if(reason)return reason;
            const tree=snapshot(dir);
            attempt.candidate=group?tree.version:changes[0].candidateHash;
            attempt.candidateVersion=tree.version;
            if(!group)attempt.change={...(src&&{target}),content};
            attempt.after=await measure(dir,tree);
            attempt.testsAfter=summary(await tests(dir,tree,signal,fence));
            if(group && !passing(attempt.testsAfter))return passing(before)?'候选引入工程测试失败，未写入。':'原版与候选都有工程测试失败，无法排除回归，未写入。';
            if(!ok(attempt.after)||!passing(attempt.testsAfter))return '候选未通过，原件未改。依据结果调整内容并重试。';
            if(src && attempt.before.stage!=='observed' && before.exit!==1)
                return '原版测量没有完成，请先区分脚本错误和项目错误。';
        });
        if(failure)return finish(failure);
        // All sandbox processes have exited. Recheck the live grant and the
        // complete input snapshot immediately before the native mutation.
        fence();
        if(group){
            const supported=typeof forge.operationStatus==='function' && typeof forge.resumeApplyGroup==='function' &&
                await forge.supportsApplyGroup?.()===true;
            fence();
            if(!supported){
                attempt.prepared=true;
                return finish('整组候选通过，当前宿主不支持可靠整组提交。差异已保留，原件未改。');
            }
            const after=await applyGroup({root,forge,attempt,grant,check,fence,signal});
            if(attempt.rejected)return finish('原生语法校验拒绝了本组候选，原件未变。请调整后再测。');
            return finish('整组已写入，原生回执、逐文件摘要和候选整树一致。请逐个读回。',after);
        }
        const change=src?{command:'EditCode',target,expectedHash:src.sha256}:
            {command:'CreateFile',overwrite:false};
        const edited=await forge.processToolCall({...change,projectId,path:file,content,
            reason:'Signed isolated development',maid:'Nobao'},{
            beforeFileDispatch(params,dir){
                fence();
                return dir===root && params.projectId===projectId && params.filePath===file &&
                    (src?params.expectedHash===src.sha256:params.overwrite===false);
            }
        });
        check();
        const after=snapshot(root);
        if(after.version!==attempt.candidateVersion||after.files.find(x=>x.name===file)?.sha256!==attempt.candidate)
            throw Error('PROJECT_WRITE_UNCONFIRMED');
        attempt.applied=true;
        attempt.verified=true;
        attempt.batch=edited.details.batchId;
        return finish('落盘内容与通过验证的候选快照一致。',after);
    }finally{grant?.endBuild();}
};
module.exports.eligible=eligible;
module.exports.groupPlan=groupPlan;
module.exports.wrappedProbe=wrappedProbe;
