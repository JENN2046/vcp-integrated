'use strict';
const fs=require('node:fs'),path=require('node:path');
const ffi=require('koffi'),adv=ffi.load('advapi32.dll'),kernel=ffi.load('kernel32.dll');
const get=adv.func('int GetFileSecurityW(str16,uint32_t,void *,uint32_t,_Out_ uint32_t *)');
const convert=adv.func('int ConvertSecurityDescriptorToStringSecurityDescriptorW(void *,uint32_t,uint32_t,_Out_ void **,void *)');
const free=kernel.func('void *LocalFree(void *)');
const move=kernel.func('int MoveFileExW(str16,str16,uint32_t)');
const sid=require('node:child_process').execFileSync(path.join(process.env.SystemRoot,'System32','whoami.exe'),
    ['/user','/fo','csv','/nh'],{windowsHide:true,encoding:'utf8'}).match(/S-1-5-21-\d+-\d+-\d+-\d+/)?.[0];
if(!sid)throw Error('WIN_USER_UNAVAILABLE');
function ownerOnly(file){
    const full=path.resolve(file);
    if(!/^[A-Za-z]:\\/.test(full)||fs.realpathSync.native(full)!==full)return false;
    const stat=fs.lstatSync(full);
    if(stat.isSymbolicLink()||(!stat.isDirectory()&&(!stat.isFile()||stat.nlink!==1)))return false;
    const buf=Buffer.alloc(65536),ptr=[null];
    if(!get(full,5,buf,buf.length,[0])||!convert(buf,1,5,ptr,null))return false;
    try{
        const s=ffi.decode(ptr[0],'char16_t',-1);
        const [owner,dacl]=s.split('D:');
        if(!['O:'+sid,'O:BA'].includes(owner)||!dacl||!dacl.includes(';;;'+sid+')'))return false;
        const entries=dacl.match(/\([^()]*\)/g);
        return !!entries && entries.every(ace=>{
            const fields=ace.slice(1,-1).split(';');
            return fields.length===6 && fields[0]==='A' && ['SY',sid].includes(fields[5]);
        });
    }finally{free(ptr[0]);}
}
function publish(temp,file,exclusive){
    if(!ownerOnly(temp)||!ownerOnly(path.dirname(file))||!move(temp,file,8|(exclusive?0:1)))
        throw Error('WIN_AUTHORITY_PUBLISH_FAILED');
}
module.exports={ownerOnly,publish};
