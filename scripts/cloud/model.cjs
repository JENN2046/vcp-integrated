'use strict';
// The dedicated model binding belongs to the cloud operator. No inherited
// workstation config or credential is mounted into Core, tools or the client.
const fs=require('node:fs'),https=require('node:https');
// CloudNext uses the existing operator-managed test binding in place.
const {modelFile:file,root}=require('./volumes.cjs');
const host='newapi.skmt617.top';
const models=['doubao-seed-2.1-pro','doubao-seed-evolving','gemini-embedding-2'];
function load(){
    const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try{
        const st=fs.fstatSync(fd);
        if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o777)!==0o600||st.size>1024||st.nlink!==1)throw Error('MODEL_FILE_INVALID');
        const value=fs.readFileSync(fd,'utf8').trim();
        if(!/^[a-zA-Z0-9_.+=/-]{16,512}$/.test(value))throw Error('MODEL_FILE_INVALID');
        return value;
    }finally{fs.closeSync(fd)}
}
function binding(){try{load();return 'configured'}catch(e){return e.code==='ENOENT'?'absent':'invalid'}}
// The observed TCP handshake is close to Node's 250 ms address budget.
// Give a candidate address time to connect. Never issue a second HTTP POST.
const endpoint=Object.freeze({hostname:host,port:443,autoSelectFamily:true,autoSelectFamilyAttemptTimeout:2500});
function connect(){
    return {key:load(),endpoint,request:https.request};
}
function record(data){
    fs.appendFileSync(root+'/logs/models.ndjson',JSON.stringify(data)+'\n',{mode:0o600});
}
async function probe(mode){
    const results=[];
    const names=mode==='list'?['catalog']:models;
    for(const model of names){
        const embedding=model===models[2],list=model==='catalog';
        const payload=embedding?{model,input:['cloudnext synthetic harbour inventory'],dimensions:3072}:
            {model,messages:[{role:'user',content:'Reply with the sum of 12 and 17 in digits only.'}],stream:false};
        const options={headers:{authorization:'Bearer '+load(),'content-type':'application/json'},redirect:'error',signal:AbortSignal.timeout(120000)};
        if(!list)Object.assign(options,{method:'POST',body:JSON.stringify(payload)});
        const r=await fetch('https://'+host+'/v1/'+(list?'models':embedding?'embeddings':'chat/completions'),options);
        if(!r.ok){await r.body?.cancel();results.push({model,status:r.status});break;}
        const answer=await r.json();
        if(list){results.push({model,status:r.status,allowed:models.filter(n=>answer.data?.some(entry=>entry.id===n))});}
        else if(embedding)results.push({model,status:r.status,dimensions:answer.data?.[0]?.embedding?.length});
        else results.push({model,status:r.status,complete:answer.choices?.[0]?.finish_reason==='stop',correct:/\b29\b/.test(answer.choices?.[0]?.message?.content)});
    }
    return results;
}
module.exports={binding,connect,record,probe,models,endpoint};
