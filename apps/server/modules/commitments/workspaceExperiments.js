'use strict';

const {digest}=require('../approvalReceiptAuthority');
const {fail}=require('./store');
const {isDeepStrictEqual}=require('node:util');

const guide=`本次已授权在隔离工作区自行编写通用实验。用 ProjectForge 的 ReadCode 读规则和入口，按用户需要自己设计假设、正常对照、边界和反例。必须运行 ProjectForge 的 RunExperiment，不能用文字预测或现有测试代替执行。请求格式如下（内容自行填写，每项均用起止符）：
<<<[TOOL_REQUEST]>>>
tool_name:「始」ProjectForge「末」,
command:「始」RunExperiment「末」,
path:「始」刚才实际读取的相对路径「末」,
hypothesis:「始」简短可证伪假设「末」,
design:「始」生成用例的 JavaScript 函数体「末」,
probe:「始」测量的 JavaScript 函数体「末」
<<<[END_TOOL_REQUEST]>>>
design 中直接调用 check("名称", 输入, 预期值)，可写循环。提供 2 至 16 个不同输入，含对照。输入和预期都是短 JSON 值。第一段无权读项目，按需求独立算预期。probe 每次收到 input 和 subject，直接写 return 表达式; 不要再包一层函数。subject 是入口的模块导出、JSON 数据或其他文件的 UTF8 文本。实测必须使用 subject，不能重写目标逻辑、硬编码答案或自报通过。两段分开运行，共用不了变量。不得输出日志。每个输入需要一个可序列化的实测值。只读、离线 Node 环境，不安装依赖。
看到回执再作判断。程序报错需改进代码重试；出现 matched=false，先查测试是否合理，保留最初反例的输入和预期，加至少一个全新输入在同一路径复验，不能改预期抹掉差异。区分验证脚本问题和产品问题。用清楚的中文给出结论、代表性输入、预期与实测、适用范围和下一步。引用本次工具回执 [E1] 等，不虚构实验或声称已修复。不要修改项目。本次目标已经接纳并签署。报告只谈实验结果，不要再指导用户点击接纳、授权或等待资料按钮。`;

// Only a result recorded by the signed ProjectForge delegation and returned
// by Core for the same author, snapshot and program may support a report.
function verify(t,sources){
    const runs=sources.filter(s=>s.measurement);
    const records=t.measurements||[];
    if(runs.length!==records.length||new Set(runs.map(s=>s.measurement.key)).size!==records.length||
        runs.some(s=>!records.includes(s.measurement.key)||s.measurement.version!==t.snapshot))
        throw fail('R3_ACCEPTANCE_MISMATCH');
    return runs;
}
function feedback(t,sources){
    const runs=verify(t,sources);
    const done=runs.filter(s=>s.measurement.experiment.stage==='observed');
    if(!done.length)return '没有完整的实测回执。先读取入口，再调用 RunExperiment。若测量代码报错请依据错误修正并重试。';
    if(runs.at(-1)!==done.at(-1))return '最近一次实验没有成功执行。请修正测试后重测，不能把运行错误当作反例。';
    const first=done.find(s=>s.measurement.experiment.cases.some(c=>!c.matched));
    if(!first)return;
    const {file,experiment}=first.measurement;
    const old=experiment.cases;
    const repeated=done.slice(done.indexOf(first)+1).some(s=>{
        const run=s.measurement;
        if(run.file!==file)return false;
        return run.experiment.cases.some(c=>old.some(prev=>!prev.matched&&isDeepStrictEqual(prev.input,c.input)&&
            isDeepStrictEqual(prev.expected,c.expected))) &&
            run.experiment.cases.some(c=>!old.some(prev=>isDeepStrictEqual(prev.input,c.input)));
    });
    if(!repeated)return '发现差异。请针对 '+file+' 再运行一次，保留 '+first.id+' 至少一个反例的相同输入与预期，并增加新的输入。解释是否复现，勿修改原件。';
}
function receipts(sources){
    return sources.filter(s=>s.measurement).map(({id,invocation,measurement:m})=>({
        id,invocation,file:m.file,sha256:m.sha256,...m.experiment
    }));
}
function measured(id,result){
    return {key:digest([id,result]),...result};
}
module.exports={guide,verify,feedback,receipts,measured};
