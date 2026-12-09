// Private Unix-socket RPC. No public port, desktop session, or generic ToolBox access.
import {createServer,request as httpRequest} from 'node:http';
const methods=new Set(['ensure','send','history','receipt','sticker']);
const shapes={ensure:1,send:4,history:1,receipt:2,sticker:3};
const hexId=/^[A-Za-z0-9_.:-]{1,160}$/;
const fail=(x='KAKA_CORE_UNAVAILABLE')=>new Error(x);
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const media=/^image\/(png|jpeg|gif|webp)$/;
const RPC_LIMIT=12*1024*1024;
function argsOk(method,args) {
  if(!Array.isArray(args)||args.length!==shapes[method])return false;
  if(method==='ensure')return typeof args[0]==='string'&&uuid.test(args[0]);
  if(typeof args[0]!=='string'||!hexId.test(args[0]))return false;
  if(method==='history')return true;
  if(method==='sticker')return typeof args[1]==='string'&&hexId.test(args[1])&&Number.isInteger(args[2])&&args[2]>=0&&args[2]<24;
  if(typeof args[1]!=='string'||!uuid.test(args[1]))return false;
  if(method==='receipt')return true;
  return typeof args[2]==='string'&&args[2].trim()&&args[2].length<=500
    &&args[3]&&typeof args[3]==='object'&&!Array.isArray(args[3])&&JSON.stringify(args[3]).length<=12000;
}
export function createKakaSocketClient({socketPath,storageId}) {
  if(!socketPath?.startsWith('/')||!socketPath.endsWith('.sock')||!hexId.test(storageId??''))throw fail('INVALID_KAKA_LINK');
  async function rpc(method,args){
    if(!argsOk(method,args))throw fail('INVALID_KAKA_QUERY');
    const data=JSON.stringify({method,args,storageId});
    return new Promise((resolve,reject)=>{
      const req=httpRequest({socketPath,path:'/kaka',method:'POST',signal:AbortSignal.timeout(12000),
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(data)}},res=>{
        let size=0;
        const chunks=[];
        res.on('error',reject);
        res.on('data',b=>{size+=b.length;if(size>RPC_LIMIT)res.destroy(fail());else chunks.push(b);});
        res.on('end',()=>{
          try {
            const result=JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if(res.statusCode!==200||result.storageId!==storageId||result.ok!==true)throw fail();
            const value=result.value;
            if(method==='sticker'&&value){
              if(!media.test(value.type)||typeof value.base64!=='string')throw fail();
              const bytes=Buffer.from(value.base64,'base64');
              if(!bytes.length||bytes.length>8*1024*1024)throw fail();
              return resolve({type:value.type,bytes});
            }
            resolve(value);
          }catch(e){reject(e);}
        });
      });
      req.on('error',reject);req.end(data);
    });
  }
  return Object.freeze({storageId,
    ensure(id,fence){fence();return rpc('ensure',[id]);},
    send(topic,id,text,facts,fence){fence();return rpc('send',[topic,id,text,facts]);},
    history(topic){return rpc('history',[topic]);},
    receipt(topic,id){return rpc('receipt',[topic,id]);},
    sticker(topic,id,index){return rpc('sticker',[topic,id,index]);}
  });
}
export function createKakaSocketServer(adapter) {
  if(!hexId.test(adapter?.storageId??'')||![...methods].every(k=>typeof adapter[k]==='function'))throw fail('INVALID_KAKA_ADAPTER');
  return createServer(async (req,res)=>{
    const reply=(status,value)=>res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'}).end(JSON.stringify(value));
    if(req.method!=='POST'||req.url!=='/kaka'||req.headers['content-type']!=='application/json')return reply(404,{ok:false});
    try{
      const parts=[];let size=0;
      for await(const b of req){size+=b.length;if(size>16384)return reply(413,{ok:false});parts.push(b);}
      let v;try{v=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{return reply(400,{ok:false});}
      if(!v||Object.keys(v).sort().join(',')!=='args,method,storageId'||!methods.has(v.method)||!argsOk(v.method,v.args))return reply(400,{ok:false});
      if(v.storageId!==adapter.storageId)return reply(409,{ok:false});
      // The filesystem restricts connect to the mounted, JSO-only socket. No
      // other process can claim a browser principal through this interface.
      const args=v.method==='send'||v.method==='ensure'?[...v.args,()=>{}]:v.args;
      let value=await adapter[v.method](...args);
      if(v.method==='sticker'&&value){
        if(!media.test(value.type)||!Buffer.isBuffer(value.bytes)||value.bytes.length>8*1024*1024)return reply(503,{ok:false});
        value={type:value.type,base64:value.bytes.toString('base64')};
      }
      return reply(200,{ok:true,storageId:adapter.storageId,value:value??null});
    }catch{return reply(503,{ok:false});}
  });
}
