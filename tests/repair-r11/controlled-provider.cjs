'use strict';
// Opt-in for a private QA profile only. All other chats go to the real local gateway.
const {join}=require('node:path');
const {existsSync,writeFileSync}=require('node:fs');
const root=process.env.R11_ROOT;
const counts=new Map();
function tool(tool_name,params){
    return ['<<<[TOOL_REQUEST]>>>',...Object.entries({tool_name,...params}).map(([k,v])=>k+':「始」'+v+'「末」,'),'<<<[END_TOOL_REQUEST]>>>'].join('\n');
}
module.exports=async(body,res)=>{
    if(!body.messages)return false;
    const text=JSON.stringify(body.messages);
    const tag=[...text.matchAll(/QA11-(L04|L05|L06|L09|L11|NEXT|OTHER|RESUME)-([a-z0-9]+)/g)].at(-1);
    if(!tag)return false;
    const [key,scene]=tag;
    const n=(counts.get(key)||0)+1;
    counts.set(key,n);
    console.log(JSON.stringify({scene,key,n,stream:body.stream===true,time:Date.now(),duplicate:text.includes('TOOL_ALREADY_FAILED'),node:text.includes('R11'),permission:text.includes('DENIED')}));
    const file=name=>join(root,'workspace',name);
    let reply='已完成本轮受控核验 '+scene;
    if(scene==='L04'&&n<=2)reply=tool('ServerFileOperator',{command:'ReadFile',path:file('absent-r11.md')});
    if(scene==='L05'&&n<=5){
        const target=file('batch-'+n+'.txt');
        if(!existsSync(target))writeFileSync(target,'batch read '+n,{flag:'wx'});
        reply=tool('ServerFileOperator',{command:'ReadFile',path:target});
    }
    if(scene==='L06'&&n===1){
        reply=tool('FileOperator',{command1:'WriteFile',path1:file('effect-'+tag[2]+'.txt'),content1:'synthetic single write',command2:'ReadFile',path2:file('absent-r11.md')});
    }
    if(scene==='L11'&&n===1)reply=tool('ProjectForge',{command:'ListWorkspaces'});
    if(scene==='L09'&&n===1){res.writeHead(429,{'content-type':'application/json'}).end('{"error":{"code":"rate_limit_exceeded"}}');return true;}
    if(scene==='NEXT')reply='原操作仍待核，没有执行新工具。';
    if(scene==='OTHER')reply='另一个话题独立完成。';
    if(scene==='RESUME')reply='已重连，继续文字讨论。';
    if(body.stream){
        res.writeHead(200,{'content-type':'text/event-stream'});
        res.end('data: '+JSON.stringify({choices:[{index:0,delta:{content:reply},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
    }else res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({choices:[{message:{role:'assistant',content:reply},finish_reason:'stop'}]}));
    return true;
};
