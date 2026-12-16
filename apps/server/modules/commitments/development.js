'use strict';
const {fail}=require('./store');

const guide=`你正执行已签署的创造与修复委托。每期至多写入一个 JS 模块，不能改测试、配置或删除文件。先用 ProjectForge 的 ReadCode 读取需求、存在的目标文件和相关测试。选择能解决问题的最小改动。通过 ProjectForge 的 Develop 提交候选，参数逐行写，标记包裹全部参数：
<<<[TOOL_REQUEST]>>>
tool_name:「始」ProjectForge「末」,
command:「始」Develop「末」,
operation:「始」repair「末」,
path:「始」目标相对路径「末」,
target:「始」只在 repair 时填写，从原文精确复制唯一待替换片段「末」,
content:「始」替换片段或新文件完整内容「末」,
hypothesis:「始」需要实测的假设「末」,
design:「始」生成输入和预期的 JavaScript 函数体「末」,
probe:「始」返回实测值的 JavaScript 函数体「末」
<<<[END_TOOL_REQUEST]>>>
operation 新文件用 create（不要 target），精确修改现有文件用 repair，仅核对已有正确实现用 check（不要 target 和 content）。建议新模块使用 CommonJS。design 单独在无项目文件的环境内运行，直接写多条 check("用例名",输入,预期)，用 2–16 个不同输入，覆盖正常对照和可能的反例。预期根据需求独立推导。probe 接收 input 和 subject（当前被测模块的导出），直接写 return 表达式，必须实际调用 subject，直接返回与预期相同形状的实测值，不要额外包装对象或附带输入；不重写算法、不打印日志、仅返回短 JSON 值。脚本不能访问网络。
系统会在临时副本上验证并自动运行工程自带的 Node 测试。成功才会由 ProjectForge 写入隔离目录。若返回未通过，依据实际失败调整实现，重试时仍以未改的原文件为准，已有效的实验会自动沿用，不要更改断言。不要并行发写请求。回执中 applied 为真后必须再用 ReadCode 核对实际文件，不能重复修改。结论须引用原件和每次 Develop 的实际 [E1] 等编号，说明原始问题、变更、验证、失败后的调整及局限。无自带测试需如实说明。不可将试改说成已落盘，不要再引导接纳，未授权部署或合并。`;

function attempts(t,sources){
    const rows=sources.filter(s=>s.development);
    const keys=new Set(rows.map(s=>s.buildKey));
    if(rows.length!==(t.builds||[]).length || keys.size!==rows.length || t.builds?.some(k=>!keys.has(k)))
        throw fail('R3_ACCEPTANCE_MISMATCH');
    return rows;
}
function files(d){
    return d.operation==='group'?d.changes:[{path:d.file,expectedHash:d.original,candidateHash:d.candidate}];
}
function refs(d){
    const refs=files(d).flatMap(f=>[[f.path,f.expectedHash],[f.path,d.applied&&f.candidateHash]]);
    if(d.operation==='group')refs.push([d.file,d.original]);
    return refs.filter(([,hash])=>hash);
}
function feedback(t,sources){
    const last=attempts(t,sources).at(-1);
    if(!last)return '没有可核实的 Develop 回执。请按协议执行并检查结果。';
    const d=last.development;
    if(!d.verified)return '候选仍未通过。'+d.reason+' 根据原回执调整并继续验证。';
    if(d.applied){
        if(t.applied!==d.candidate||t.snapshot!==d.candidateVersion)throw fail('R3_ACCEPTANCE_MISMATCH');
        const after=sources.slice(sources.indexOf(last)+1);
        const missing=files(d).filter(f=>!after.some(s=>s.file?.name===f.path&&s.file.sha256===f.candidateHash));
        if(missing.length)return '已写入，不能重写。请用 ReadCode 读回 '+missing.map(f=>f.path).join('、')+' 确认实际内容。';
    }else if(d.operation!=='check'||t.applied||d.base!==t.snapshot)throw fail('R3_ACCEPTANCE_MISMATCH');
}
function required(t,sources,draft){
    const rows=attempts(t,sources),last=rows.at(-1)?.development;
    const required=new Set([...draft.mentions,...rows.map(s=>s.id)]);
    if(last)for(const [file,hash] of refs(last)){
        const ref=sources.find(s=>s.file?.name===file&&s.file.sha256===hash);
        if(ref)required.add(ref.id);
    }
    return [...required];
}
function covered(t,sources,basis){
    const rows=attempts(t,sources);
    const last=rows.at(-1)?.development;
    if(!last||feedback(t,sources))return false;
    return rows.every(s=>basis.includes(s.id)) && refs(last).every(([file,hash])=>
        sources.some(s=>s.file?.name===file&&s.file.sha256===hash&&basis.includes(s.id)));
}
function details(t,sources){
    return attempts(t,sources).map(({id,invocation,development:d})=>({
        id,invocation,file:d.file,operation:d.operation,reason:d.reason,applied:d.applied,verified:d.verified,
        ...(d.changes&&{changes:d.changes.map(({path,expectedHash,candidateHash})=>({path,expectedHash,candidateHash})),
            operationId:d.operationId||null}),
        original:d.original,candidate:d.candidate||null,batch:d.batch||null,hypothesis:d.hypothesis,
        before:d.before||null,after:d.after||null,testsBefore:d.testsBefore,testsAfter:d.testsAfter||null
    }));
}
const groupGuide=`本期已签署多文件创造与修复。先用 ListFiles、Outline 与 ReadCode 沿真实入口依赖阅读源文件、需求和原测试。同一轮可并列多个独立 ReadCode 工具块，Develop 必须单独一轮，预留读回和收尾轮次。保留原有测试与配置，不删除文件。仅在隔离工程已有目录内，新建或精确修改 2–8 个普通 JS 源文件。
使用 ProjectForge 的 Develop：operation 为 group，path 为已读取的公共测量入口；changes 是 JSON 数组，每项为 {"path":"相对路径","operation":"create","content":"完整源码"} 或 {"path":"已读取文件","operation":"repair","target":"唯一原文片段","content":"替换片段"}。无须改动时仅用 check 核实。禁止分次写入。
hypothesis 说明影响面和目标，design 用 check("名称",输入,预期) 独立给出 2–16 个不同用例，probe 写 return 表达式调用 subject（真实入口导出），直接返回与预期相同形状的实测值，不要额外包装对象或附带输入。首次测量后入口和断言固定；修改候选可用 append 追加至少两条不同反例，不得删除旧用例。总计至多 16 条。
候选在断网副本验证。只有 applied 才能称落盘，必须按文件逐一 ReadCode 核实并引用原件、每次 Develop 和读回编号。prepared 仅代表保存了验证过的差异，停止修改，明确尚未落盘。区分无原测试、已有失败及新回归。`;
module.exports={groupGuide,guide,attempts,feedback,required,covered,details};
