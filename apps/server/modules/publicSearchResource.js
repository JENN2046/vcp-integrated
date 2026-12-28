'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {isIP}=require('node:net');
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
    return !sensitive.test(text) &&
        !/(?:[\\/]|<<<|>>>|%[a-f\d]{2}|\b(?:file|https?|ftp|data):|\b(?:localhost|[\w.-]+\.(?:local|internal|lan))\b|\b\d{1,3}(?:\.\d{1,3}){3}\b|\b[0-9a-f]{32,}\b|(?:^|\D)1[3-9]\d{9}(?:\D|$))/iu.test(text);
}

function publicSearchResource({file,endpoint,commands,eligible,anonymous=true}){
    const origin=new URL(endpoint).origin;
    const dir=path.dirname(file);
    const name=path.basename(dir);
    const command='node '+path.basename(file);
    return {
        origin,
        matches:p=>p.name===name && p.basePath===dir && p.pluginSource==='core' && !p.isDistributed &&
            !p.requiresAdmin && p.enabled!==false && p.agentCallable!==false && p.pluginType==='synchronous' &&
            p.communication?.protocol==='stdio' && p.entryPoint?.command===command &&
            fs.existsSync(file) && fs.realpathSync(file)===file,
        describeScope:scope=>scope.personal && allowsPublicOrigin(scope,origin) ? commands : null,
        assertCoreAuthority(args){
            if(!args || typeof args!=='object' || Array.isArray(args) || !eligible(args))throw denied();
            return {access:'read',origin};
        },
        environment:()=>({PATH:process.env.PATH,LANG:'C.UTF-8',...(anonymous && {VCP_PUBLIC_ANONYMOUS:'1'})})
    };
}

const envelope=new Set(['command','maid','valet']);
function only(args,fields){
    return Object.keys(args).every(k=>envelope.has(k) ? typeof args[k]==='string' : fields.includes(k));
}

module.exports={allowsPublicOrigin,publicSearchResource,only,publicHost,publicText,sensitive};
