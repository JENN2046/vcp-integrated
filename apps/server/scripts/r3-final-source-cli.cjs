#!/usr/bin/env node
'use strict';

const fs=require('node:fs'),path=require('node:path');
const {createPrivateKey,generateKeyPairSync,randomBytes,randomUUID}=require('node:crypto');
const {FinalSource}=require('../modules/commitments/finalSource');
const {pathFor,privatePath,read,listen,request,fail}=require('../modules/commitments/finalSourceIpc');
const write=(file,body)=>fs.writeFileSync(file,body,{flag:'wx',mode:0o600});
const requireExact=(value,keys)=>{if(!value || Object.keys(value).sort().join()!==keys)throw fail();};
const secret=()=>randomBytes(32).toString('hex');

async function main([kind,dir,arg]){
    if(!dir || !path.isAbsolute(dir) || process.argv.length>(arg===undefined?4:5))throw fail();
    privatePath(dir,'dir');
    if(kind==='init' && arg===undefined){
        const source=path.join(dir,'source'),writer=path.join(dir,'writer'),receiver=path.join(dir,'receiver');
        for(const folder of [source,writer,receiver])fs.mkdirSync(folder,{mode:0o700});
        const token=secret(), transport=secret(), key=generateKeyPairSync('ed25519').privateKey,
            resource=randomUUID(), version=1;
        write(pathFor(source,'key.pem'),key.export({format:'pem',type:'pkcs8'}));
        write(pathFor(source,'enabled'),'yes\n');
        write(pathFor(source,'config.json'),JSON.stringify({token,transport,resource,version,receiver:pathFor(receiver,'receive.sock')}));
        write(pathFor(writer,'config.json'),JSON.stringify({token,resource,version,socket:pathFor(source,'write.sock')}));
        write(pathFor(receiver,'transport-secret'),transport+'\n');
        const store=new FinalSource({file:pathFor(source,'source.sqlite'),create:true,key,resource,version,writerToken:token,writerActive:()=>true});
        const binding=store.binding;store.close();
        write(pathFor(dir,'binding.json'),JSON.stringify(binding)+'\n');
        return binding;
    }
    const config=JSON.parse(read(pathFor(dir,'config.json')));
    if(kind==='serve' && arg===undefined){
        requireExact(config,'receiver,resource,token,transport,version');
        const {token,transport,resource,version,receiver}=config;
        privatePath(path.dirname(receiver),'dir');
        if(path.basename(receiver)!=='receive.sock'||!(/^[a-f0-9]{64}$/).test(transport))throw fail();
        const key=createPrivateKey(read(pathFor(dir,'key.pem')));
        const active=()=>{try{return read(pathFor(dir,'enabled')).trim()==='yes';}catch{return false;}};
        const source=new FinalSource({file:pathFor(dir,'source.sqlite'),key,resource,version,writerToken:token,writerActive:active});
        const transfer=async()=>{
            try{const envelope=source.envelope();if(envelope)await request(receiver,{envelope,token:transport});}
            catch(e){console.error('SOURCE_FINAL_RETAINED '+(/^R3_[A-Z0-9_]+$/.test(e.code)?e.code:'R3_SOURCE_TRANSFER_UNAVAILABLE'));}
        };
        const endpoint=await listen(dir,'write.sock',async body=>{
            if(body?.kind==='draft'){
                requireExact(body,'kind,resource,text,token,version');
                return source.draft(body.token,body);
            }
            if(body?.kind==='finalize'){
                requireExact(body,'hash,kind,resource,token,version');
                const result=source.finalize(body.token,body);
                await transfer();
                return result;
            }
            throw fail();
        });
        process.once('SIGTERM',()=>{endpoint.close();source.close();});
        process.once('SIGINT',()=>{endpoint.close();source.close();});
        console.log('R3_SOURCE_READY');
        await transfer(); // one exact replay after restart, never polling
        return;
    }
    requireExact(config,'resource,socket,token,version');
    const {resource,version,token,socket}=config;
    privatePath(path.dirname(socket),'dir');
    if(path.basename(socket)!=='write.sock')throw fail();
    if(kind==='draft' && arg!==undefined){
        // Read a single deliberately selected synthetic regular file, not a tree.
        const fd=fs.openSync(arg,fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        let text;
        try{
            const stat=fs.fstatSync(fd);
            if(!stat.isFile()||stat.size>4096)throw fail();
            const bytes=fs.readFileSync(fd);
            if(bytes.length>4096)throw fail();
            text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
        }finally{fs.closeSync(fd);}
        return request(socket,{kind,resource,version,token,text});
    }
    if(kind==='finalize' && /^[a-f0-9]{64}$/.test(arg||''))return request(socket,{kind,resource,version,token,hash:arg});
    throw fail();
}
main(process.argv.slice(2)).then(result=>{if(result)console.log(JSON.stringify(result));}).catch(e=>{
    console.error(/^R3_[A-Z0-9_]+$/.test(e.code)?e.code:'R3_SOURCE_COMMAND_FAILED');process.exitCode=1;
});
