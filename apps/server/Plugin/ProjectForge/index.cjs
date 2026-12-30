'use strict';
const path=require('node:path');
const runtime=require('../../modules/requestExecutionContext');
const {denied}=require('../../core/nativeCapabilityGrants');
const {snapshot}=require('../../modules/commitments/nativeWork');
const commands=JSON.parse(require('node:fs').readFileSync(path.join(__dirname,'plugin-manifest.json'+(require('node:fs').existsSync(path.join(__dirname,'plugin-manifest.json'))?'':'.block')),'utf8')).capabilities.invocationCommands;
const root=process.env.VCP_CORE_R3_NATIVE_SPACE;
const desktop=path.resolve(path.dirname(require.resolve('@vcp/native-history-window')),'../../..');
const forgeDir=path.join(desktop,'VCPDistributedServer/Plugin/ProjectForge');
const nativeArgs=require(path.join(forgeDir,'args.js'));
const catalog=require(path.join(forgeDir,'plugin-manifest.json')).capabilities.invocationCommands;

// A desktop card documents a command; it cannot grant a new operation. Only
// forward inputs supported by this binding. Project, workspace, overwrite,
// reason and attribution remain host-owned, including in full ToolQuery help.
const inputs=new Map([
    ['ListProjects',[]],['GetProject',[]],
    ['UpdateTodos',['add','doing','done','blocked','pending','seq','title','note']],
    ['CreateFile',['path','content']],['FindSymbol',['name']],['Trace',['target']],
    ['SearchHistory',['path','batch']],['GetNodeDiff',['batch']]
]);
const writable=new Set(['EditCode','CreateFile','Develop','UpdateTodos']);
const select=(command,args)=>Object.fromEntries(inputs.get(command).filter(k=>Object.hasOwn(args,k)).map(k=>[k,args[k]]));
const ownerActions=new Map();
for(const {command,description,example} of catalog){
    if(!inputs.has(command))continue;
    const fields=inputs.get(command);
    const usage=command==='UpdateTodos'?'新增用 add 直接传标题文本（如 add=检查结果），不用 title。状态用序号，修改已有项用 seq 加 title 或 note。':
        command==='CreateFile'?'已存在请先读再 EditCode。':'';
    // The desktop example may carry projectId, a path outside this project,
    // or optional desktop-only flags. Project just its bound arguments.
    const sample=example && require('../../modules/vcpLoop/toolCallParser').parse(example)[0];
    const args=sample?.args?.command===command ? select(command,sample.args) : {};
    const summary=command==='ListProjects'?'列出本人独立工程':description.replace('某个节点或批次','某个批次').split(/[。；（]/u,1)[0];
    ownerActions.set(command,{command,description:summary+'。'+usage,
        parameters:{type:'object',properties:Object.fromEntries(fields.map(k=>[k,{type:'string'}])),
            required:['UpdateTodos','SearchHistory'].includes(command)?[]:fields},
        ...(Object.keys(args).length && {example:JSON.stringify({tool_name:'ProjectForge',command,...args})})});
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
// An invitation is live only for the named native AA task. It never changes
// the private owner, daily grants or the database's project membership.
const decisions=[{command:'AcceptInvitation',description:'接受本次指定工程的邀请。'},
    {command:'DeclineInvitation',description:'拒绝本次邀请，不读取或修改工程。'}];
const sharedReads=['ListFiles','ReadCode','Outline'];
const sharedEdits=['CreateFile','EditCode'];
async function invite({owner,space,agentId,projectId,access,check,taskId,confirmLegacy}){
    if(space!==root || owner!==module.exports.personalOwner || !['read','edit'].includes(access))throw denied();
    check();
    // After a cold start resolve the existing project, never create one on invitation.
    const binding=await project(true);
    const issued=active;
    if(!binding || binding.projectId!==projectId)throw denied();
    const items=await binding.forge.gui.listProjects();
    const item=items[0];
    if(items.length!==1 || item.id!==projectId || item.workspace_id!=='isolated' ||
        item.subpath || item.root!==root || item.created_by!==binding.creator ||
        (item.created_by!=null && item.created_by!==owner))throw denied();
    // Legacy CreateProject did not set maid. Only the operator's explicit
    // association may corroborate an unattributed row. Never rewrite its author.
    let closed=false;
    const close=()=>{
        closed=true;
        for(const key of reads.keys())if(key.startsWith(taskId+'|'))reads.delete(key);
    };
    const live=()=>{
        if(closed)throw denied();
        try {
            check();
            if(active!==issued)throw denied();
            if(item.created_by==null)confirmLegacy(projectId);
        } catch(error){close();throw error;}
    };
    live();
    let decision='pending',lastBatch;
    const allowed=access==='edit'?[...sharedReads,...sharedEdits]:sharedReads;
    return {owner,agentId,projectId,taskId,access,check:live,close,
        receipt:()=>({owner,agentId,projectId,access,decision,lastBatch}),
        written:batch=>{lastBatch=batch;},
        get decision(){return decision;},
        cards: [...decisions,...[...commands,...ownerActions.values()].filter(c=>allowed.includes(c.command))],
        authorize(args){
            live();
            if(runtime.currentCoreNativeAuthority()?.agentId!==agentId || !runtime.isAssistantRound() ||
                runtime.isInlineAssistant() || runtime.currentDelegation() ||
                ['projectId','project_id','project','id'].some(k=>Object.hasOwn(args,k) && args[k]!==projectId) ||
                args.maid!==undefined && args.maid!==agentId ||
                ['workspace','workspaceId','dir','overwrite'].some(k=>Object.hasOwn(args,k)))throw denied();
            if(decisions.some(c=>c.command===args.command)){
                if(decision!=='pending')throw denied();
            }else if(decision!=='accepted'||!allowed.includes(args.command))throw denied();
        },
        decide(args){
            this.authorize(args);
            decision=args.command==='AcceptInvitation'?'accepted':'declined';
            return {decision,projectId,agentId,access};
        }};
}
function assertCoreAuthority(args) {
    runtime.assertWorkCurrent();
    const grant=runtime.currentDelegation();
    const personal=runtime.currentResearch();
    const owner=personal?.ownerAuthority;
    const invitation=runtime.projectInvitation();
    if(!root || !runtime.isCoreTurn() || !runtime.currentWork())throw denied();
    if(invitation){
        invitation.authorize(args);
    }else{
        const creative=!!root && runtime.ownerProject()===root;
        if(owner && !creative && (personal.current?.().policy.project || args.command==='RunTests'))throw denied();
        if(runtime.currentCoreNativeAuthority()?.agentId!==process.env.VCP_CORE_R3_NATIVE_OWNER||
            (grant ? grant.space!==root : (!owner && (!runtime.currentCoreClientKind() || !runtime.isPrivateOwnerTurn())) || runtime.isInlineAssistant()))throw denied();
        if(!creative && args.command==='RunExperiment' && (grant?.lab!==lab || grant.access!=='read'))throw denied();
        if(!creative && args.command==='Develop' && (grant?.build!==build||grant.access!=='edit'))throw denied();
        if(args.command==='Develop' && args.operation!=='check' && !!grant?.group!==(args.operation==='group'))throw denied();
        if(!creative && args.command==='EditCode' && (grant?.access!=='edit'||grant.build))throw denied();
        if(!commands.some(c=>c.command===args.command) && !(creative && ownerActions.has(args.command)))throw denied();
    }
    if(['ReadCode','CreateFile','EditCode','Outline','RunExperiment','Develop'].includes(args.command) && (typeof args.path!=='string'||!args.path ||
        args.path.split('/').some(x=>!x||x.startsWith('.')||/[:\\,\x00-\x1f]/.test(x))))throw denied();
    return {space:root,access:writable.has(args.command)?'edit':'read'};
}
async function project(existingOnly=false) {
    if(!active)active=(async()=>{
        const ws={id:'isolated',alias:'isolated',path:root,enabled:true};
        let forge,projects;
        try {
            forge=require(path.join(forgeDir,'ProjectForgeService'));
            forge.initialize({dbPath:path.join(process.env.VCP_CORE_DATA_DIR,'projectforge.sqlite'),
                workspaceService:{list:()=>[ws],getActiveWorkspaceId:()=>ws.id}});
            projects=await forge.gui.listProjects();
        } catch {
            // Only boot and read-only discovery have run. CreateProject and all
            // user operations stay outside this boundary, even on transport loss.
            if (forge) await forge.cleanup().catch(()=>{});
            return null;
        }
        if(existingOnly && !projects.length){
            await forge.cleanup();
            return null;
        }
        if(projects.length>1)throw Error('AMBIGUOUS_ISOLATED_PROJECT');
        const item=projects[0]||(await forge.processToolCall({command:'CreateProject',workspace:ws.alias,name:'Isolated',maid:runtime.currentCoreNativeAuthority()?.agentId})).details.project;
        if(!item.id||item.workspace_id!==ws.id||item.subpath)throw Error('UNBOUND_PROJECT');
        return {forge,projectId:item.id,creator:item.created_by};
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
// Use the native parser before any write. A title without a sequence
// is ambiguous: never turn a requested revision into an insertion.
function todoOperation(fields){
    try {
        const lists=['add','doing','done','blocked','pending'].map(k=>nativeArgs.list(nativeArgs.pick(fields,k)));
        const seq=nativeArgs.pick(fields,'seq');
        const patch=nativeArgs.pick(fields,'title','note')!==undefined;
        if ((seq!==undefined)!==patch) return false;
        return patch || lists.some(list=>list.length);
    } catch { return false; }
}

async function processToolCall(args){
    assertCoreAuthority(args);
    const invitation=runtime.projectInvitation();
    if(invitation && decisions.some(c=>c.command===args.command))return result(invitation.decide(args));
    const fields=ownerActions.has(args.command) && select(args.command,nativeArgs.lowerKeys(args));
    if(args.command==='UpdateTodos' && !todoOperation(fields))
        throw runtime.notSent('ProjectForge','待办未修改。新增用 add 直接传标题文本，修改已有项用 seq 加 title 或 note。');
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
    const key=(invitation?.taskId || runtime.currentWork())+'|'+file;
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
    if(ownerActions.has(command)){
        const view=await forge.processToolCall({command,projectId,...fields,
            ...(command==='ListProjects' && {workspace:'isolated'}),maid:runtime.currentCoreNativeAuthority().agentId});
        assertCoreAuthority(args);
        if(snapshot(root).version!==version)return result({stale:true,version});
        if(command==='ListProjects'){
            const rows=view.details?.projects;
            if(rows?.length!==1 || rows[0].id!==projectId || rows[0].workspace_id!=='isolated')throw denied();
        }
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
    runtime.projectInvitation()?.written(edit.details.batchId);
    return result({projectId,batch:edit.details.batchId,file,previous:src?.sha256,
        sha256:after.files.find(x=>x.name===file)?.sha256,version:after.version});
}
module.exports={invite,personalResource:'workspace',personalWorkspace:root,personalOwner:process.env.VCP_CORE_R3_NATIVE_OWNER,assertCoreAuthority,processToolCall,lab,build,
    // A read after an observed edit is a new question. Never vary the idempotency
    // key of a write just because the target now looks different.
    readRevision:args=>['ListFiles','ReadCode','Outline','RunTests','RunExperiment'].includes(args.command) ?
        snapshot(assertCoreAuthority(args).space).version : undefined,
    describeScope,async shutdown(){if(active)await (await active)?.forge.cleanup();active=null;reads.clear();}};
function describeScope(policy,declared){
    const invitation=runtime.projectInvitation();
    if(invitation && policy.chat)return invitation.cards;
    if(policy.chat && (!runtime.isPrivateOwnerTurn() || runtime.isInlineAssistant() || !runtime.currentCoreClientKind()))return null;
    const base=commands.map(c=>declared?.find?.(d=>d.command===c.command) || c);
    return policy.personal && (!root || policy.space!==root ||
        runtime.currentCoreNativeAuthority()?.agentId!==process.env.VCP_CORE_R3_NATIVE_OWNER) ? null :
        (policy.personal && policy.project===root ? [...base,...ownerActions.values()] : base.filter(c=>
        c.command==='RunTests'?(!policy.personal||policy.chat===true):c.command==='Develop'?policy.build===build:
        c.command==='RunExperiment'?policy.lab===lab:c.command!=='EditCode'||policy.access==='edit'&&!policy.build))
        .map(c=>policy.personal && c.command==='Develop'?{...c,description:c.description+
            ' 新建用 create，修改用 repair。design 调用 check(名称,输入,期望值) 至少两次，probe 用 return subject(input) 调用导出函数。先 ReadCode 再修改。'}:
            c.command==='Develop' && policy.group?{...c,description:'多文件委托。operation 为 group 或 check。path 为已读取的公共入口。group 还要 changes（JSON 数组，2–8 项，每项含 path、operation(create/repair)、content，repair 另给唯一 target）。另给 hypothesis、design、probe。'}:c);
}
