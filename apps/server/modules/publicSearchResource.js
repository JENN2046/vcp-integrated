'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {isIP}=require('node:net');
const parser=require('./vcpLoop/toolCallParser');
const {denied}=require('../core/nativeCapabilityGrants');

// A legacy publicWeb grant identifies one recipient, never every public API.
// Extra recipients come only from the host's live resource scope.
function allowsPublicOrigin(scope,origin){
    return !!scope?.publicWeb && (scope.publicWeb===origin ||
        Array.isArray(scope.publicOrigins) && scope.publicOrigins.includes(origin));
}

const sensitive=/[\p{Cc}\p{Cf}]|(?:bearer\s|-----BEGIN|sk-[\w-]{12}|(?:password|passwd|token|authorization|cookie|secret|api[_-]?key|signature|credential|sessionid|x-amz-signature|密码|密钥|验证码|口令)\s*[:=：]|(?:\b[A-Z]:[\\/]|\\\\|(?:^|[\s"'=])(?:[~.]?\/|\.\.\/))|\/(?:home|Users|var|etc|tmp|root)\/|[\w.+-]+@[\w.-]+\.\w+|(?:gh[pousr]_|github_pat_)[\w-]{12,})/iu;
const internal=/(^|\.)(localhost|local|internal|lan|home|onion|test|invalid|arpa|localdomain)$/i;
function publicHost(host){
    return typeof host==='string' && !isIP(host) && !internal.test(host) &&
        /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(host);
}
function publicText(value){
    if(typeof value!=='string'||!value.trim())return false;
    const text=value.normalize('NFKC');
    // Do not forward credentials, nested URLs, paths, contact details,
    // protocol blocks or encoded payloads as free-text search terms.
    // A single lexical slash is common in HTTP/2, AC/DC or owner/repo.
    // Keep URL, absolute, hidden, multi-component and file paths private.
    if (/(?:^|[^\p{L}\p{N}_-])\/|\/(?:$|[^\p{L}\p{N}_-])|\/[\p{L}\p{N}_-]+(?:\/|\.\p{L})|\b[a-z\d-]+\.[a-z]{2,}\//iu.test(text)) return false;
    return !sensitive.test(text) &&
        !/(?:\\|<<<|>>>|%[a-f\d]{2}|\b(?:file|https?|ftp|data):|\b(?:localhost|[\w.-]+\.(?:local|internal|lan))\b|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b[0-9a-f]{32,}\b|(?:^|\D)1[3-9]\d{9}(?:\D|$))/iu.test(text);
}

// Project the registered native card. Never publish an example that would
// be denied at dispatch (including multi-route or authenticated examples).
function approvedExamples(name,source,validateInput){
    const examples=[];
    if(typeof source==='string')for(let offset=0;offset<source.length;){
        const block=parser.extractNextToolBlock(source,offset);
        if(!block)break;
        offset=block.nextOffset;
        const parsed=parser.parseBlock(block.blockContent);
        if(parsed?.name!==name || parsed.archery || parsed.river || parsed.vref)continue;
        try { validateInput(parsed.args); } catch { continue; }
        examples.push(source.slice(block.startIndex,offset));
    }
    return examples.join('\n');
}

// Select transport only for a fixed public endpoint. This never adds an
// origin to the caller's scope or copies the host's general proxy settings.
function searchEnvironment(origin,anonymous){
    const env={PATH:process.env.PATH,LANG:'C.UTF-8',...(anonymous && {VCP_PUBLIC_ANONYMOUS:'1'})};
    const selected=(process.env.VCP_PUBLIC_SEARCH_PROXY_ORIGINS || '').split(',').some(x=>x.trim()===origin);
    if (!selected) return env;
    const proxy=(process.env.VCP_PUBLIC_SEARCH_PROXY || '').trim();
    // Local HTTP CONNECT only. Keep credentials, redirects and network
    // options out of model arguments and out of the parent Node process.
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/?$/.test(proxy) || !URL.canParse(proxy) ||
        !process.allowedNodeEnvironmentFlags.has('--use-env-proxy'))
        throw Object.assign(Error('Invalid public search proxy or unsupported Node runtime.'),
            {code:'PUBLIC_SEARCH_PROXY_INVALID'});
    return {...env,HTTPS_PROXY:proxy,NODE_USE_ENV_PROXY:'1'};
}

function publicSearchResource({file,endpoint,action,fields,eligible,anonymous=true,notes={}}){
    const origin=new URL(endpoint).origin;
    const dir=path.dirname(file);
    const name=path.basename(dir);
    const command='node '+path.basename(file);
    function validateInput(args){
        if(!args || typeof args!=='object' || Array.isArray(args) ||
            (action && args.command!==action) || !only(args,fields) || !eligible(args))throw denied();
        return {access:'read',origin};
    }
    function describeScope(scope,declared){
        if(!scope.personal || !allowsPublicOrigin(scope,origin) || !Array.isArray(declared))return null;
        const cards=declared.filter(c=>c.commandIdentifier===(action||name));
        if(cards.length!==1)return null;
        const [card]=cards;
        if(!Array.isArray(card?.parameters) || (action ?
            card.command!==action || card.invocation?.command!==action || card.invocation.routeKey!=='command' ||
            card.invocation.injectCommand!==true : card.invocation?.injectCommand!==false))return null;
        const parameters=card.parameters.filter(p=>fields.includes(p.name)).map(p=>
            Object.hasOwn(notes,p.name)?{...p,description:notes[p.name]}:p);
        if(!parameters.length || card.parameters.some(p=>p.required && !fields.includes(p.name)))return null;
        const {commandIdentifier,invocation,shortDescription}=card;
        return [{commandIdentifier,invocation,shortDescription,parameters,...(action && {command:card.command}),
            description:shortDescription+'（仅限公开资料，匿名）',
            example:approvedExamples(name,card.example,validateInput)}];
    }
    return {
        origin,
        matches:p=>p.name===name && p.basePath===dir && p.pluginSource==='core' && !p.isDistributed &&
            !p.requiresAdmin && p.enabled!==false && p.agentCallable!==false && p.pluginType==='synchronous' &&
            p.communication?.protocol==='stdio' && p.entryPoint?.command===command &&
            fs.existsSync(file) && fs.realpathSync(file)===file,
        describeScope,validateInput,assertCoreAuthority:validateInput,
        environment:()=>searchEnvironment(origin,anonymous)
    };
}

const envelope=new Set(['command','maid','valet']);
function only(args,fields){
    return Object.keys(args).every(k=>envelope.has(k) ? typeof args[k]==='string' : fields.includes(k));
}

module.exports={allowsPublicOrigin,publicSearchResource,publicHost,publicText,sensitive};
