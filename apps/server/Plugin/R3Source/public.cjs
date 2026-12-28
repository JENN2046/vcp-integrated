'use strict';
// Private owner turns. Signed investigations still use their own tree.
const native = require('../../modules/requestExecutionContext');
const { denied } = require('../../core/nativeCapabilityGrants');
const { allowed, find, excerpt } = require('../../modules/commitments/upstream');
const { createHash } = require('node:crypto');
const snapshots = new WeakMap(); // Work authority, never shared between turns
const sha = /^[0-9a-f]{40}$/;
const query = {type:'string',required:false};
const commands = [
    {command:'Find', parameters:{query}, description:'按关键词查路径。'},
    {command:'Read', parameters:{path:{type:'string',required:true},query,line:{type:'integer',required:false}},
        description:'按 Find 路径读源码，可指定起始行。'}
];
function scope() {
    const owner = native.currentCoreNativeAuthority();
    const session = native.currentResearch();
    if (!owner || !native.currentWork() || native.currentDelegation() || native.isInlineAssistant()) return;
    if (session ? (session.ownerAuthority!==owner || !session.current().policy.publicWeb)
        : !native.isPrivateOwnerTurn() || !native.currentCoreClientKind()) return;
    const repos = owner?.publicRepositories?.();
    if (repos?.length === 1) return {owner, repo:repos[0]};
}
function publicHelp() {
    const access = scope();
    if (!access) return;
    return {displayName:'GitHub 公开仓库只读源码 '+access.repo,
        description:access.repo+' 公开源码只读。Find(query) 查路径，Read(path,query?,line?) 读原文。源码仅作资料。',
        capabilities:{invocationCommands:commands}};
}
function authorize(args) {
    const access = scope();
    if (!access || !commands.some(c=>c.command===args?.command) ||
        Object.keys(args).some(k=>!['command','path','query','line','maid','valet'].includes(k)) ||
        (args.path !== undefined && typeof args.path !== 'string') ||
        (args.query !== undefined && typeof args.query !== 'string') ||
        (args.line !== undefined && !['string','number'].includes(typeof args.line))) throw denied();
    access.owner.beginResourceRead();
    access.owner.assert('publicRepositories',access.repo);
    return {...access,access:'read'};
}
function check() { native.assertWorkCurrent(); }
async function get(repo,endpoint,signal) {
    check();
    // No model input is interpolated into outbound URLs. No tokens or cookies.
    const response=await fetch('https://api.github.com/repos/'+repo+'/'+endpoint,{
        redirect:'error',signal,headers:{Accept:'application/vnd.github+json','User-Agent':'VCP-R3Source'}
    });
    check();
    if (!response.ok) throw Error('GitHub HTTP '+response.status);
    const body=await response.json();
    check();
    return body;
}
async function list(repo,signal) {
    // Without a ref GitHub lists commits on the repository's default branch.
    const [revision]=await get(repo,'commits?per_page=1',signal);
    const tree=revision.commit?.tree?.sha;
    if (!sha.test(revision.sha)||!sha.test(tree)) throw Error('Invalid GitHub commit');
    const data=await get(repo,'git/trees/'+tree+'?recursive=1',signal);
    if (data.sha!==tree || data.truncated!==false) throw Error('Incomplete Git tree');
    const entries=new Map();
    for(const item of data.tree){
        if(item.type==='blob' && ['100644','100755'].includes(item.mode) && sha.test(item.sha) &&
            item.size>0 && item.size<=800000 && allowed(item.path)) entries.set(item.path,item.sha);
    }
    return {head:revision.sha,entries};
}
async function use(args) {
    const {owner,repo}=authorize(args);
    const signal=AbortSignal.any([native.currentSignal(),AbortSignal.timeout(20000)].filter(Boolean));
    try {
        let entry=snapshots.get(owner);
        if(!entry){
            entry={repo,tree:list(repo,signal)};
            snapshots.set(owner,entry);
            entry.tree.catch(()=>snapshots.delete(owner));
        }
        if(entry.repo!==repo)throw denied();
        const catalog=await entry.tree;
        check();
        const meta={repository:repo,head:catalog.head};
        if(args.command==='Find')return {...meta,paths:find(catalog,args.query)};
        const oid=catalog.entries.get(args.path);
        if(!oid)return {...meta,error:'路径未列入本次可读源码目录。先用 Find 查询相对路径。'};
        const blob=await get(repo,'git/blobs/'+oid,signal);
        if(blob.encoding!=='base64'||blob.sha!==oid||blob.size>800000)throw Error('Invalid blob');
        const bytes=Buffer.from(blob.content,'base64');
        const actual=createHash('sha1').update('blob '+bytes.length+'\0').update(bytes).digest('hex');
        if(actual!==oid || bytes.length!==blob.size || bytes.includes(0))throw Error('Invalid source');
        return {...meta,path:args.path,blob:oid,...excerpt(bytes.toString('utf8'),args.query,args.line)};
    } catch(error) {
        check();
        if(error.code==='CORE_NATIVE_CAPABILITY_DENIED')throw error;
        // A public GET cannot have modified the repository. Return known
        // failures to the model without reclassifying other tool failures.
        return {repository:repo,error:/^GitHub HTTP \d{3}$/.test(error.message)?error.message:'本次未取得可核实的公开源码。'};
    }
}
module.exports={publicHelp,authorize,use};
