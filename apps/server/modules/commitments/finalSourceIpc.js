'use strict';

const fs=require('node:fs'), path=require('node:path'), net=require('node:net');
const {createHash,timingSafeEqual}=require('node:crypto');
const {once}=require('node:events');
const limit=48*1024;
const fail=(code='R3_SOURCE_IPC_INVALID')=>Object.assign(Error(code),{code});
function need(ok,code){if(!ok)throw fail(code);}
function privatePath(file,wanted){
    need(path.isAbsolute(file) && fs.realpathSync(file)===file);
    const stat=fs.lstatSync(file);
    need(stat.uid===process.getuid() && !(stat.mode&0o077) && (wanted==='dir'?stat.isDirectory():stat.isFile() && stat.nlink===1));
}
function read(file){
    privatePath(path.dirname(file),'dir');privatePath(file,'file');
    need(fs.statSync(file).size<=4096);
    return fs.readFileSync(file,'utf8');
}
function pathFor(dir,base){
    privatePath(dir,'dir');
    const value=path.join(dir,base);
    // macOS sockaddr_un's 104-byte buffer is smaller than Linux's.
    need(Buffer.byteLength(value)<100);
    return value;
}
function match(token,secret){
    if(typeof token!=='string' || token.length>128)return false;
    const hash=text=>createHash('sha256').update(text).digest();
    return timingSafeEqual(hash(token),hash(secret));
}
function frame(socket){return new Promise((resolve,reject)=>{
    let length=0, parts=[];
    const error=err=>{parts=[];reject(err);};
    socket.setTimeout(2500,()=>socket.destroy(fail('R3_SOURCE_IPC_TIMEOUT')));
    socket.on('error',error);
    socket.on('close',()=>reject(fail('R3_SOURCE_IPC_CLOSED')));
    const read=data=>{
        length+=data.length;
        if(length>limit){socket.destroy(fail());return;}
        parts.push(data);
        if(data[data.length-1]!==10)return;
        socket.removeListener('data',read);
        try{resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));}catch(e){error(fail());}
    };
    socket.on('data',read);
});}
function encode(value){
    const output=JSON.stringify(value)+'\n';
    need(Buffer.byteLength(output)<=limit);
    return output;
}
async function request(file,body){
    const socket=net.createConnection(file);
    try{
        const response=frame(socket);
        socket.write(encode(body));
        const result=await response;
        if(!result.ok)throw fail(result.code);
        return result.result;
    }finally{socket.destroy();}
}
async function listen(dir,base,handler){
    const file=pathFor(dir,base);
    need(!fs.lstatSync(file,{throwIfNoEntry:false}),'R3_SOURCE_SOCKET_IN_USE');
    const sockets=new Set();
    const server=net.createServer(socket=>{
        sockets.add(socket);
        socket.once('close',()=>sockets.delete(socket));
        frame(socket).then(handler).then(
            result=>socket.end(encode({ok:true,result})),
            e=>{if(!socket.destroyed)socket.end(encode({ok:false,code:/^R3_[A-Z0-9_]+$/.test(e.code)?e.code:'R3_SOURCE_IPC_FAILED'}));}
        ).catch(()=>socket.destroy());
    });
    server.listen(file);
    await once(server,'listening');
    fs.chmodSync(file,0o600);
    const inode=fs.lstatSync(file).ino;
    let closed=false;
    return {file,close(){
        if(closed)return;
        closed=true;for(const socket of sockets)socket.destroy();
        // Node closes and usually removes its bound Unix socket itself.
        server.close(()=>{
            const stat=fs.lstatSync(file,{throwIfNoEntry:false});
            if(stat?.isSocket() && stat.ino===inode && stat.uid===process.getuid())fs.unlinkSync(file);
        });
    }};
}
async function receiver(commitments,dir){
    const secret=read(pathFor(dir,'transport-secret')).trim();
    need(/^[a-f0-9]{64}$/.test(secret));
    return listen(dir,'receive.sock',body=>{
        need(body && Object.keys(body).sort().join()==='envelope,token' && match(body.token,secret),
            'R3_SOURCE_TRANSPORT_FORBIDDEN');
        return commitments.receiveFinalSourceEnvelope(body.envelope);
    });
}
module.exports={pathFor,read,privatePath,match,listen,receiver,request,fail};
