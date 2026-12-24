'use strict';

// Only code shipped in the isolated release. Paths come from this list,
// never from a tool request, an upstream tree, a workspace or a user profile.
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {fail}=require('./store');
const root=path.resolve(__dirname,'../..');
const prefix='@integrated/'; // '@' is excluded by the upstream catalog.
const paths=['core/agentAssistant.js','core/runner.js','Plugin/AgentAssistant/AgentAssistant.js',
    'modules/commitments/acceptance.js','modules/commitments/nativeWork.js','modules/commitments/progress.js'];
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
function bytes(name){
    if(!paths.includes(name))throw fail('R3_REFERENCE_CHANGED');
    const file=path.join(root,name);
    if(fs.realpathSync(file)!==file)throw fail('R3_REFERENCE_CHANGED');
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{
        const stat=fs.fstatSync(fd);
        if(!stat.isFile()||stat.size>800000)throw fail('R3_REFERENCE_CHANGED');
        return fs.readFileSync(fd);
    }finally{fs.closeSync(fd);}
}
// Called on the Git archive at packaging time, before any profile exists.
function manifest(revision){
    return {revision,files:Object.fromEntries(paths.map(name=>[prefix+name,hash(bytes(name))]))};
}
function read(ref,key){
    try{
        if(!Object.hasOwn(ref.files,key)||!key.startsWith(prefix))throw Error();
        const name=key.slice(prefix.length);
        if(!paths.includes(name)||!require.cache[path.join(root,name)]?.loaded)throw Error();
        const data=bytes(name);
        if(hash(data)===ref.files[key])return data.toString('utf8');
    }catch{ /* Do not disclose host paths or fallback to unverified files. */ }
    throw fail('R3_REFERENCE_CHANGED');
}
function available(raw){
    try{
        const ref=JSON.parse(raw);
        if(!/^[a-f0-9]{40}$/.test(ref.revision))return;
        const files={};
        for(const name of paths){
            const key=prefix+name;
            if(!require.cache[path.join(root,name)]?.loaded)continue;
            read(ref,key);
            files[key]=ref.files[key];
        }
        if(Object.keys(files).length)return {revision:ref.revision,files};
    }catch{ /* Other types of delegation do not require this capability. */ }
}
module.exports={manifest,available,read,prefix};
