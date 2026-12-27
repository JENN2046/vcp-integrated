'use strict';

// Use the native AnySearch process. Only its public API receives search
// terms or a public article URL. Never inherit the host's env or cookies.
const {denied}=require('../../core/nativeCapabilityGrants');
const {isIP}=require('node:net');
const origin='https://api.anysearch.com';
const fields=new Set(['maid','valet','command','query','url','zone','max_results','sub_domain']);
const commands=[
    {command:'search',description:'搜索公开资料或新鲜见闻。query 只写公共关键词。可选 zone 为 cn 或 intl，max_results 为 1 到 10。'},
    {command:'extract',description:'阅读公开网页正文。url 为公开网页的完整 HTTP(S) 地址，不含登录凭据。'}
];
const sensitive=/[\p{Cc}\p{Cf}]|(?:bearer\s|-----BEGIN|sk-[\w-]{12}|(?:password|token|authorization|cookie|secret|api[_-]?key|signature|credential|sessionid|x-amz-signature)\s*[:=]|\b[A-Z]:[\\/]|\/(?:home|Users|var|etc)\/|[\w.+-]+@[\w.-]+\.\w+)/iu;
function eligible(args){
    if(!args || Object.entries(args).some(([k,v])=>!fields.has(k)||!['string','number'].includes(typeof v)))return false;
    const command=args.command??(args.url?'extract':'search');
    if(command==='search'){
        return !Object.hasOwn(args,'url') && typeof args.query==='string' && !!args.query.trim() &&
            args.query.length<=256 && !sensitive.test(args.query) && !/:\/\/|<<<|>>>/.test(args.query) &&
            (args.zone===undefined || /^(cn|intl)$/.test(args.zone)) &&
            (args.max_results===undefined || /^(?:[1-9]|10)$/.test(args.max_results)) &&
            (args.sub_domain===undefined || /^[A-Za-z0-9_.-]{1,64}$/.test(args.sub_domain));
    }
    if(command!=='extract' || typeof args.url!=='string' || args.url.length>2048 ||
        ['query','zone','max_results','sub_domain'].some(k=>Object.hasOwn(args,k)))return false;
    try{
        const u=new URL(args.url),host=u.hostname.replace(/\.$/,'');
        return ['https:','http:'].includes(u.protocol) && !u.port && !u.username && !u.password &&
            !u.hash && !isIP(host) && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) &&
            !/(^|\.)(localhost|local|internal|lan|home|onion|test|invalid|arpa)$/.test(host) &&
            !sensitive.test(decodeURIComponent(args.url)) &&
            ![...u.searchParams.keys()].some(k=>/key|token|auth|sign|session|code|secret|pass|credential/i.test(k));
    }catch{return false;}
}
module.exports={
    origin,personalResource:'publicWeb',
    matches:p=>p.name==='AnySearch' && p.basePath===__dirname && p.pluginSource!=='external' && !p.isDistributed && !p.requiresAdmin &&
        p.agentCallable!==false && p.pluginType==='synchronous' && p.communication?.protocol==='stdio' &&
        p.entryPoint?.command==='node AnySearch.js',
    describeScope:scope=>scope.personal && scope.publicWeb===origin ? commands : null,
    assertCoreAuthority(args){
        if(!eligible(args))throw denied();
        return {access:'read',origin};
    },
    environment:()=>({PATH:process.env.PATH,LANG:'C.UTF-8'})
};
