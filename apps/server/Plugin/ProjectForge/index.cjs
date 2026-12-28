'use strict';
const path=require('node:path');
const runtime=require('../../modules/requestExecutionContext');
const {denied}=require('../../core/nativeCapabilityGrants');
const {snapshot}=require('../../modules/commitments/nativeWork');
const commands=JSON.parse(require('node:fs').readFileSync(path.join(__dirname,'plugin-manifest.json'+(require('node:fs').existsSync(path.join(__dirname,'plugin-manifest.json'))?'':'.block')),'utf8')).capabilities.invocationCommands;
const root=process.env.VCP_CORE_R3_NATIVE_SPACE;
// Project id, directory, overwrite behavior and attribution come from the host.
const ownerActions=[
    {command:'GetProject',description:'读取本人独立工程首页、待办、改动统计和最近开发脉络，无需传 projectId。'},
    {command:'UpdateTodos',description:'更新本人项目待办。add 新增标题，doing、done、blocked、pending 使用已有序号，seq 配 title 或 note 修改。'},
    {command:'CreateFile',description:'在本人独立工程新建文件，path 相对路径、content 全文。已存在请先读再 EditCode。'},
    {command:'FindSymbol',description:'在本人独立工程按 name 查询符号。'},
    {command:'Trace',description:'在工程中按 target 追踪关联，例如 file:src/app.js。'},
    {command:'SearchHistory',description:'查询本人独立工程改动，可传 path。'},
    {command:'GetNodeDiff',description:'按 batch 查看本人独立工程改动差异。'}
];
const writable=new Set(['EditCode','CreateFile','Develop','UpdateTodos']);
function ownerCommands(){
    if(!root || runtime.currentCoreNativeAuthority()?.agentId!==process.env.VCP_CORE_R3_NATIVE_OWNER ||
        !runtime.isPrivateOwnerTurn() || runtime.isInlineAssistant() || !runtime.currentCoreClientKind())return [];
    return describeScope({personal:true,space:root,project:runtime.ownerProject(),chat:true}) || [];
}
let active;
const reads=new Map();
const {runExperiment}=require('./experiment.cjs');
const lab=require('node:crypto').createHash('sha256').update(JSON.stringify([
    process.versions.node,...['index.cjs','experiment.cjs','tests.cjs','isolatedNode.cjs','isolationHost.cjs','landlock.py'].map(name=>
        require('node:fs').readFileSync(path.join(__dirname,name),'utf8'))
])).digest('hex');

const build=require('node:crypto').createHash('sha256').update(lab).update(
    require('node:fs').readFileSync(path.join(__dirname,'develop.cjs'))).digest('hex');
function assertCoreAuthority(args) {
    runtime.assertWorkCurrent();
    const grant=runtime.currentDelegation();
    const personal=runtime.currentResearch();
    const owner=personal?.ownerAuthority;
    const creative=!!root && runtime.ownerProject()===root;
    if(owner && !creative && (personal.current?.().policy.project || args.command==='RunTests'))throw denied();
    if(!root||!runtime.isCoreTurn()||!runtime.currentWork()||
        runtime.currentCoreNativeAuthority()?.agentId!==process.env.VCP_CORE_R3_NATIVE_OWNER||
        (grant ? grant.space!==root : (!owner && (!runtime.currentCoreClientKind() || !runtime.isPrivateOwnerTurn())) || runtime.isInlineAssistant()))throw denied();
    if(!creative && args.command==='RunExperiment' && (grant?.lab!==lab || grant.access!=='read'))throw denied();
    if(!creative && args.command==='Develop' && (grant?.build!==build||grant.access!=='edit'))throw denied();
    if(args.command==='Develop' && args.operation!=='check' && !!grant?.group!==(args.operation==='group'))throw denied();
    if(!creative && args.command==='EditCode' && (grant?.access!=='edit'||grant.build))throw denied();
    if(!commands.some(c=>c.command===args.command) && !(creative && ownerActions.some(c=>c.command===args.command)))throw denied();
    if(['ReadCode','CreateFile','EditCode','Outline','RunExperiment','Develop'].includes(args.command) && (typeof args.path!=='string'||!args.path ||
        args.path.split('/').some(x=>!x||x.startsWith('.')||/[:\\,\x00-\x1f]/.test(x))))throw denied();
    return {space:root,access:writable.has(args.command)?'edit':'read'};
}
async function project() {
    if(!active)active=(async()=>{
        const ws={id:'isolated',alias:'isolated',path:root,enabled:true};
        let forge,projects;
        try {
            const desktop=path.resolve(path.dirname(require.resolve('@vcp/native-history-window')),'../../..');
            forge=require(path.join(desktop,'VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService'));
            forge.initialize({dbPath:path.join(process.env.VCP_CORE_DATA_DIR,'projectforge.sqlite'),
                workspaceService:{list:()=>[ws],getActiveWorkspaceId:()=>ws.id}});
            projects=await forge.gui.listProjects();
        } catch {
            // Only boot and read-only discovery have run. CreateProject and all
            // user operations stay outside this boundary, even on transport loss.
            if (forge) await forge.cleanup().catch(()=>{});
            return null;
        }
        if(projects.length>1)throw Error('AMBIGUOUS_ISOLATED_PROJECT');
        const item=projects[0]||(await forge.processToolCall({command:'CreateProject',workspace:ws.alias,name:'Isolated'})).details.project;
        if(!item.id||item.workspace_id!==ws.id||item.subpath)throw Error('UNBOUND_PROJECT');
        return {forge,projectId:item.id};
    })().catch(error=>{active=null;throw error;});
    const attempt=active;
    const ready=await attempt;
    if (!ready) {
        if (active===attempt) active=null;
        // Mark each waiter in its own invocation scope, not the shared promise.
        throw runtime.notSent('ProjectForge','工程服务未就绪，本次操作尚未发送。可继续其他活动。');
    }
    return ready;
}
function result(value,receipt){
    if(value.version)runtime.currentDelegation()?.observed(value.version);
    return {status:'success',...(receipt&&{receipt}),result:JSON.stringify(value)};
}
async function processToolCall(args){
    assertCoreAuthority(args);
    const {forge,projectId}=await project();
    assertCoreAuthority(args);
    const {command,path:file}=args;
    if(['RunTests','RunExperiment','Develop'].includes(command) && process.env.VCP_FORGE_ISOLATION_FD!=='3' &&
        !require('node:fs').existsSync('/usr/bin/bwrap') && !require('./isolationHost.cjs').useLandlock() &&
        (command!=='RunTests'||snapshot(root).files.some(f=>/\.test\.[cm]?js$/.test(f.name))))
        return result({unavailable:true,executed:false,applied:false,reason:'FORGE_SANDBOX_UNAVAILABLE',
            message:'当前宿主的隔离运行器未就绪，未执行测试或写入。可使用已授权的普通文件命令。'});
    if(command==='ListWorkspaces'){
        const view=await forge.processToolCall({command});
        assertCoreAuthority(args);
        return result(view.details);
    }
    const state=snapshot(root);
    const version=state.version;
    if(command==='ListFiles')return result({projectId,version,files:state.files});
    if(command==='RunTests'){
        const runTests=require('./tests.cjs');
        const tests=await runTests(root,state,runtime.currentSignal(),()=>assertCoreAuthority(args));
        const stale=snapshot(root).version!==version;
        return result(stale?{stale:true,version}:{projectId,version,tests},runTests.receipt(tests,stale));
    }
    const src=state.files.find(x=>x.name===file);
    const key=runtime.currentWork()+'|'+file;
    if(command==='Develop'){
        if(src && reads.get(key)!==src.sha256)return result({requiresRead:true,file,version});
        return result(await require('./develop.cjs')({root,state,src,args,projectId,forge,
            hasRead:item=>reads.get(runtime.currentWork()+'|'+item.name)===item.sha256,
            signal:runtime.currentSignal(),grant:runtime.currentDelegation(),personal:runtime.ownerProject()===root,check:()=>assertCoreAuthority(args)}));
    }
    if(command==='CreateFile'){
        if(src)return result({alreadyExists:true,file,version});
        if(typeof args.content!=='string'||!args.content.trim() || state.files.length>=1000 ||
            Buffer.byteLength(args.content)+state.files.reduce((n,f)=>n+require('node:fs').statSync(path.join(root,f.name)).size,0)>4194304)
            return result({invalidContent:true,file,version});
        return writeFile({forge,projectId,file,command,args,version});
    }
    if(ownerActions.some(c=>c.command===command)){
        const {name,target,batch}=args;
        const fields=command==='UpdateTodos'?Object.fromEntries(Object.entries(args).filter(([k])=>
            ['add','doing','done','blocked','pending','seq','title','note'].includes(k))):{};
        if(command==='UpdateTodos' && !Object.keys(fields).length)return result({invalidTodo:true});
        const view=await forge.processToolCall({command,projectId,name,target,batch,...fields,path:file,maid:runtime.currentCoreNativeAuthority().agentId});
        assertCoreAuthority(args);
        if(snapshot(root).version!==version)return result({stale:true,version});
        return result({projectId,version,text:view.content.filter(p=>p.type==='text').map(p=>p.text).join('\n')});
    }
    if(!src)return result({missing:true,file});
    if(command==='Outline'){
        const view=await forge.processToolCall({command,projectId,path:file});
        assertCoreAuthority(args);
        if(snapshot(root).version!==version)return result({stale:true,version});
        const entry=view.details?.files?.find(item=>item.path===file);
        if(!entry || entry.isBinary)return result({unavailable:true,file});
        return result({projectId,version,file,sha256:src.sha256,outline:entry.symbols?.slice(0,100),
            lines:entry.lineCount,truncated:entry.symbols?.length>100});
    }
    if(command==='ReadCode'){
        const view=await forge.processToolCall({command,projectId,paths:file,showLine:false});
        assertCoreAuthority(args);
        if(snapshot(root).version!==version)return result({stale:true,version});
        const text=view.content.filter(c=>c.type==='text').slice(1).map(c=>c.text).join('\n');
        if(!text||text.length>24000)return result({unavailable:true,file});
        if(reads.size>512)reads.clear();
        reads.set(key,src.sha256);
        return result({projectId,version,file,sha256:src.sha256,text});
    }
    if(reads.get(key)!==src.sha256)return result({requiresRead:true,file});
    if(command==='RunExperiment'){
        const grant=runtime.currentDelegation();
        const check=()=>{
            assertCoreAuthority(args);
            if(snapshot(root).version!==version)throw Object.assign(Error('SOURCE_CHANGED'),{code:'SOURCE_CHANGED'});
        };
        if(grant && !grant.beginExperiment(version,file,args))return result({duplicate:true,version,file});
        const outcome=await runExperiment(root,state,file,args,runtime.currentSignal(),check);
        check();
        const receipt={version,file,sha256:src.sha256,...outcome};
        if(grant && receipt.experiment)grant.recordExperiment(receipt);
        return result(receipt);
    }
    if(!args.target?.trim() || typeof args.content!=='string' || args.target===args.content)
        return result({invalidEdit:true});
    reads.delete(key);
    return writeFile({forge,projectId,file,command,args,version,src});
}
async function writeFile({forge,projectId,file,command,args,version,src}){
    assertCoreAuthority(args);
    const edit=await forge.processToolCall({command,projectId,path:file,content:args.content,
        ...(src?{expectedHash:src.sha256,target:args.target}:{overwrite:false}),
        reason:'Independent project',maid:runtime.currentCoreNativeAuthority().agentId},{
        beforeFileDispatch(params,dir){
            assertCoreAuthority(args);
            return dir===root && params.projectId===projectId && params.filePath===file &&
                (src?params.expectedHash===src.sha256:params.overwrite===false) && snapshot(root).version===version;
        }
    });
    const after=snapshot(root);
    return result({projectId,batch:edit.details.batchId,file,previous:src?.sha256,
        sha256:after.files.find(x=>x.name===file)?.sha256,version:after.version});
}
module.exports={ownerCommands,personalResource:'workspace',personalWorkspace:root,personalOwner:process.env.VCP_CORE_R3_NATIVE_OWNER,assertCoreAuthority,processToolCall,lab,build,
    // A read after an observed edit is a new question. Never vary the idempotency
    // key of a write just because the target now looks different.
    readRevision:args=>['ListFiles','ReadCode','Outline','RunTests','RunExperiment'].includes(args.command) ?
        snapshot(assertCoreAuthority(args).space).version : undefined,
    describeScope,async shutdown(){if(active)await (await active)?.forge.cleanup();active=null;reads.clear();}};
function describeScope(policy){
    return policy.personal && (!root || policy.space!==root ||
        runtime.currentCoreNativeAuthority()?.agentId!==process.env.VCP_CORE_R3_NATIVE_OWNER) ? null :
        (policy.personal && policy.project===root ? [...commands,...ownerActions] : commands.filter(c=>
        c.command==='RunTests'?(!policy.personal||policy.chat===true):c.command==='Develop'?policy.build===build:
        c.command==='RunExperiment'?policy.lab===lab:c.command!=='EditCode'||policy.access==='edit'&&!policy.build))
        .map(c=>policy.personal && c.command==='Develop'?{...c,description:c.description+
            ' 新建用 create，修改用 repair。design 调用 check(名称,输入,期望值) 至少两次，probe 用 return subject(input) 调用导出函数。先 ReadCode 再修改。'}:
            c.command==='Develop' && policy.group?{...c,description:'多文件委托。operation 为 group 或 check。path 为已读取的公共入口。group 还要 changes（JSON 数组，2–8 项，每项含 path、operation(create/repair)、content，repair 另给唯一 target）。另给 hypothesis、design、probe。'}:c);
}
