'use strict';

// The sole remote is part of the signed scope. Model inputs are matched to a
// tree entry first. No checkout, hook, build script or free-form Git command.
const fs=require('node:fs');
const path=require('node:path');
const {execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);
const {fail}=require('./store');
const remote='https://github.com/lioensky/VCPToolBox.git';
const sha=/^[0-9a-f]{40}$/;
const allowed=name=>name.length<240 && /^[\p{L}\p{N}_./ -]+$/u.test(name) &&
    !name.split('/').some(n=>!n||n.startsWith('.')) &&
    !/^(?:Agent|dailynote|knowledge|TVStxt|config|ToolConfigs)\//i.test(name) &&
    !/(?:^|\/)(?:node_modules|vendor|dist|build|credentials|secrets)(?:\/|$)/i.test(name) &&
    !/\.min\./i.test(name) && /(?:\.(?:[cm]?js|ts|tsx|vue|md|py|rs|go)|(?:^|\/)plugin-manifest\.json)$/i.test(name);
const words=value=>String(value||'').toLowerCase().split(/[,，|\s]+/).filter(Boolean).slice(0,16);

class PublicTree {
    constructor(root,check,signal) {
        this.repo=path.join(root,'upstream.git');
        this.check=check; this.signal=signal;
    }
    async git(...args) {
        this.signal.throwIfAborted();this.check();
        const st=fs.lstatSync(this.repo);
        if(!st.isDirectory()||st.uid!==process.getuid()||st.mode&0o077||fs.realpathSync(this.repo)!==this.repo)
            throw fail('R3_UNSAFE_MIRROR');
        const env={PATH:'/usr/bin:/bin',LANG:'C.UTF-8',GIT_NO_LAZY_FETCH:'1',GIT_TERMINAL_PROMPT:'0',
            GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_ALLOW_PROTOCOL:'https'};
        const {stdout}=await exec('/usr/bin/git',['-c','credential.helper=','-c','core.hooksPath=/dev/null',
            '-c','http.followRedirects=false','-c','gc.auto=0',...args],{
            cwd:this.repo,env,signal:this.signal,timeout:args[0]==='fetch'?90000:20000,maxBuffer:4*1024*1024
        });
        this.check();this.signal.throwIfAborted();
        return stdout;
    }
    async fetch(...flags) {
        return this.git('fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head',
            '--no-auto-maintenance',...flags);
    }
    async observe(base) {
        this.check();
        if(!fs.existsSync(this.repo))fs.mkdirSync(this.repo,{mode:0o700});
        if(!fs.existsSync(path.join(this.repo,'HEAD')))await this.git('init','--bare','--quiet');
        const head=(await this.git('ls-remote','--exit-code',remote,'refs/heads/main')).split(/\s/)[0];
        if(!sha.test(head)||base&&!sha.test(base))throw fail('R3_BAD_REVISION');
        if(head===base)return {head};
        try {await this.git('cat-file','-e',head+'^{commit}');}
        catch {await this.fetch('--depth=96','--filter=blob:none',remote,head);}
        await this.git('cat-file','-e',head+'^{commit}');
        if(base) {
            try {await this.git('merge-base','--is-ancestor',base,head);}
            catch {throw fail('R3_HISTORY_UNCONFIRMED');}
        }
        const changed=base?await this.changes(base,head):[];
        return {head,unchanged:!!base && !changed.length,changed};
    }
    async changes(base,head) {
        if(!sha.test(head)||!sha.test(base))throw fail('R3_BAD_REVISION');
        return (await this.git('diff','--name-only','--no-renames','--no-ext-diff','-z',base,head))
            .split('\0').filter(allowed);
    }
    async catalog(head,base) {
        if(!sha.test(head)||base&&!sha.test(base))throw fail('R3_BAD_REVISION');
        const tree=await this.git('ls-tree','-r','-z',head);
        const entries=new Map();
        for(const entry of tree.split('\0')){
            const m=/^100(?:644|755) blob ([0-9a-f]{40})\t(.+)$/.exec(entry);
            if(m&&allowed(m[2]))entries.set(m[2],m[1]);
        }
        if(!entries.size)throw fail('R3_EMPTY_CATALOG');
        const changed=base?await this.changes(base,head):[];
        return {entries,changed};
    }
    async read(entries,name) {
        const oid=entries.get(name);
        if(!oid||!sha.test(oid))throw fail('R3_PATH_OUTSIDE_TREE');
        let size;
        try{size=await this.git('cat-file','-s',oid);}
        catch{await this.fetch(remote,oid);size=await this.git('cat-file','-s',oid);}
        if(!Number.isSafeInteger(Number(size))||Number(size)>800000)throw fail('R3_TEXT_TOO_LARGE');
        const text=await this.git('cat-file','blob',oid);
        if(text.includes('\0')||!text.trim())throw fail('R3_NOT_TEXT');
        return text;
    }
}

function find(catalog,query) {
    const terms=words(query);
    const ranked=[];
    for(const name of catalog.entries.keys()){
        const lower=name.toLowerCase(),file=lower.split('/').at(-1);
        const score=terms.reduce((v,t)=>v+(file.includes(t)?3:lower.includes(t)?1:0),0);
        if(score || !terms.length)ranked.push({name,score});
    }
    return ranked.sort((a,b)=>b.score-a.score||a.name.localeCompare(b.name)).map(r=>r.name).slice(0,55);
}
function excerpt(text,query,line) {
    const terms=words(query);
    const lines=text.split(/\r?\n/);
    const start=line===undefined?1:Number(line);
    if(!Number.isSafeInteger(start)||start<1||start>lines.length)
        return {total:lines.length,lines:[],rangeError:true};
    const selected=new Set();
    for(let i=start-1;i<lines.length&&selected.size<50;i++){
        if(terms.length&&!terms.some(t=>lines[i].toLowerCase().includes(t)))continue;
        for(let j=Math.max(0,i-1);j<=Math.min(i+1,lines.length-1);j++)selected.add(j);
    }
    const matches=[...selected].filter(i=>lines[i].trim()).map(i=>[i+1,lines[i].slice(0,320)]);
    let chars=0;
    return {total:lines.length,lines:matches.filter(([,s])=>(chars+=s.length+8)<=3600)};
}
module.exports={PublicTree,remote,find,excerpt,allowed};
