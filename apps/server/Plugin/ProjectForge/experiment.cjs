'use strict';
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {isDeepStrictEqual}=require('node:util');
const {createHash}=require('node:crypto');
const {withSnapshot}=require('./tests.cjs');
const isolatedNode=require('./isolatedNode.cjs');
const hash=s=>createHash('sha256').update(s).digest('hex');
const limit=16;
const header="'use strict';\n";
const jsonCheck=`
function json(_,v){
    if(typeof v==='number'&&!Number.isFinite(v) || ['undefined','bigint','function','symbol'].includes(typeof v))
        throw Error('Return finite JSON values only');
    return v;
}
`;

// No model code enters the server's JavaScript runtime. In particular, do not
// execute a generated oracle inside a project or pass its expected values on.
async function run(dir,body,signal,check){
    fs.writeFileSync(path.join(dir,'.experiment.cjs'),header+body,{flag:'wx',mode:0o400});
    const {output}=await isolatedNode(dir,signal,check,'generated');
    return JSON.parse(output);
}
function invalid(message){throw Object.assign(Error(message),{input:true});}
function validate(rows){
    if(!Array.isArray(rows)||rows.length<2||rows.length>limit)invalid('需要 2 至 16 个用例。');
    if(JSON.stringify(rows).length>6000)invalid('用例过长，请缩小输入或预期。');
    for(const row of rows){
        if(!row||typeof row!=='object'||Object.keys(row).sort().join()!=='expected,input,label'||
            typeof row.label!=='string'||!row.label.trim()||row.label.length>100)invalid('使用 check(名称, 输入, 预期)。');
    }
    for(let i=0;i<rows.length;i++)for(let j=0;j<i;j++)
        if(isDeepStrictEqual(rows[i].input,rows[j].input))invalid('请使用不同输入，不重复同一用例。');
}
async function generate(code,signal,check){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vcp-design-'));
    try{
        const rows=await run(dir,jsonCheck+`
const cases=[];
function check(label,input,expected){
    if(cases.length>=${limit})throw Error('Too many cases');
    cases.push({label,input,expected});
}
(function design(){
${code}
})();
process.stdout.write(JSON.stringify(cases,json));`,signal,check);
        validate(rows);
        return rows;
    }finally{fs.rmSync(dir,{recursive:true});}
}
function measure(root,version,file,code,inputs,signal,check){
    const source='./'+file;
    const load=/\.(?:[mc]?js|json)$/i.test(file)?'require('+JSON.stringify(source)+')':
        "require('node:fs').readFileSync("+JSON.stringify(source)+",'utf8')";
    return withSnapshot(root,version,dir=>run(dir,jsonCheck+`
const subject=${load};
async function probe(input){
${code}
}
(async()=>{
    const results=[];
    for(const input of JSON.parse(${JSON.stringify(JSON.stringify(inputs))})){
        const value=await probe(input);
        results.push(JSON.parse(JSON.stringify(value,json)));
    }
    process.stdout.write(JSON.stringify(results,json));
})();`,signal,check));
}

async function runExperiment(root,version,file,args,signal,check,frozen){
    const {hypothesis,design,probe}=args;
    if(![hypothesis,design,probe].every(x=>typeof x==='string'&&x.trim()&&x.length<=4000) || hypothesis.length>400)
        return {invalid:'提供简短的 hypothesis、design 和 probe。每段代码最多 4000 字符。'};
    const experiment={hypothesis,design,probe,program:hash(JSON.stringify([file,design,probe])),stage:'design'};
    try{
        const rows=frozen||await generate(design,signal,check);
        if(frozen)validate(rows);
        check();
        experiment.stage='measure';
        const values=await measure(root,version,file,probe,rows.map(r=>r.input),signal,check);
        if(!Array.isArray(values)||values.length!==rows.length||JSON.stringify(values).length>6000)
            invalid('测量端应为每个用例返回一个简短 JSON 值。');
        experiment.cases=rows.map((r,i)=>({...r,actual:values[i],matched:isDeepStrictEqual(r.expected,values[i])}));
        experiment.stage='observed';
    }catch(error){
        signal?.throwIfAborted();check();
        if(error.code==='SOURCE_CHANGED'||error.message==='SOURCE_CHANGED')throw error;
        if(!error.input && !(error instanceof SyntaxError) && typeof error.code!=='number' &&
            !error.killed && error.code!=='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')throw error;
        experiment.error=error.input?error.message:error.killed?'执行超时，请缩小实验。':
            String(error.stderr||'输出不是有效 JSON，请勿打印日志。').slice(0,750);
    }
    return {experiment};
}
module.exports={runExperiment,generate,validate};
