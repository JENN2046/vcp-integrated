'use strict';

// Use the native AnySearch process. Only its public API receives search
// terms or a public article URL. Never inherit the host's env or cookies.
const {publicSearchResource,publicText,publicHost,sensitive}=require('../../modules/publicSearchResource');
const origin='https://api.anysearch.com';
const {normalizeCommand,compileSearchTasks,buildExtractArguments}=require('./AnySearch');
const common=['maid','valet','command','action','tool','mode'];
const search=new Set([...common,'query','q','text','Query','zone','Zone','max_results','maxResults','sub_domain','subDomain','subdomain']);
const extract=new Set([...common,'url','URL','link']);
const commands=[
    {command:'search',description:'搜索公开资料或新鲜见闻。query 只写公共关键词。可选 zone 为 cn 或 intl，max_results 为 1 到 10。'},
    {command:'extract',description:'阅读公开网页正文。url 为公开网页的完整 HTTP(S) 地址，不含登录凭据。'}
];
// These checks run before approval and the stdio spawn. Never echo input
// into the diagnostic or suggest retrying a rejected resource.
function invalid(hint){
    throw Object.assign(new Error('AnySearch 未执行。'+hint),{code:'ANYSEARCH_INVALID_ARGUMENT',status:400});
}
function eligible(args){
    if(!args || Object.values(args).some(v=>!['string','number'].includes(typeof v)))return false;
    const command=normalizeCommand(args);
    const fields=command==='search'?search:command==='extract'?extract:null;
    if(!fields || Object.keys(args).some(k=>!fields.has(k)))return false;
    // Check the actual outbound payload. The native parser owns aliases,
    // limits and format errors, both here and in the stdio child.
    if(command==='search'){
        const tasks=compileSearchTasks(args);
        if(tasks.length!==1)return false;
        const [{query,sub_domain}]=tasks;
        if(!publicText(query))return false;
        if(query.length>256)invalid('query 最多填写 256 个字符的公开关键词。');
        return !sub_domain || /^[A-Za-z0-9_.-]{1,64}$/.test(sub_domain);
    }
    const {url}=buildExtractArguments(args);
    if(url.length>2048)invalid('url 最多 2048 个字符。');
    if(!URL.canParse(url)){
        if(sensitive.test(url))return false;
        invalid('url 格式不正确，请填写完整的公开 HTTP(S) 网页地址。');
    }
    try{
        const u=new URL(url),host=u.hostname.replace(/\.$/,'');
        return ['https:','http:'].includes(u.protocol) && !u.port && !u.username && !u.password &&
            !u.hash && publicHost(host) &&
            !sensitive.test(decodeURIComponent(url)) &&
            !/(?:[a-z]+:\/\/|%[0-9a-f]{2})/i.test(decodeURIComponent(u.pathname+u.search)) &&
            ![...u.searchParams.keys()].some(k=>/key|token|auth|sign|session|code|secret|pass|credential/i.test(k));
    }catch{return false;}
}
module.exports=publicSearchResource({file:require.resolve('./AnySearch'),endpoint:origin,commands,eligible,anonymous:false});
