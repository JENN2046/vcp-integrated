'use strict';
// The product sees a disposable loopback capability. The host credential is
// never passed to Electron, plugins, the installation or the child environment.
const fs=require('node:fs');
const http=require('node:http');
const {randomBytes}=require('node:crypto');
const {pipeline}=require('node:stream/promises');
const models=['doubao-seed-2.1-pro','gemini-3.5-flash-lite','doubao-seed-evolving'];
const embedding='gemini-embedding-2';
function hostKey(){
    const rows=fs.readFileSync('/home/jenn/AGENTS_OS_Workspace/runtime/VCPToolBox/config.env','utf8').split(/\r?\n/);
    function field(name){
        const match=rows.filter(line=>line.split('=',1)[0].trim()===name);
        if(match.length!==1)throw Error('Host model binding unavailable');
        return match[0].slice(match[0].indexOf('=')+1).trim().replace(/^(['"])(.*)\1$/,'$2');
    }
    if(!/^http:\/\/(localhost|127\.0\.0\.1):3000$/.test(field('API_URL')))throw Error('Host binding changed');
    const key=field('API_Key');
    if(!/^[A-Za-z0-9_.\/+=-]{8,512}$/.test(key))throw Error('Invalid host binding');
    return key;
}
function relay({fixture,guest=false,managed=false,cloud}={}){
    const token=randomBytes(32).toString('hex');
    let seq=0;
    const server=http.createServer(async(req,res)=>{
        const finish=(code,error)=>{if(!res.headersSent)res.writeHead(code,{'Content-Type':'application/json'}).end(JSON.stringify({error:{code:error}}));else res.destroy()};
        if((!managed || typeof server.address()!=="string") && req.headers.authorization!=='Bearer '+token)return finish(401,'denied');
        if(req.method==='GET'&&req.url==='/v1/models')return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({object:'list',data:models.filter(id=>!cloud||cloud.models.includes(id)).map(id=>({id,object:'model',owned_by:'isolated'}))}));
        const embed=req.url==='/v1/embeddings';
        if(req.method!=='POST'||(!embed&&req.url!=='/v1/chat/completions'))return finish(404,'not_found');
        let size=0,parts=[];
        try{
            for await(const c of req){
                size+=c.length;if(size>20*1024*1024)return finish(413,'size');
                parts.push(c);
            }
            const data=Buffer.concat(parts),body=JSON.parse(data);
            if(embed ? body.model!==embedding || (body.dimensions!=null && body.dimensions!==3072) :
                !models.includes(body.model)||!Array.isArray(body.messages))return finish(400,'model_not_available');
            if(fixture && await fixture(body,res,req))return;
            const id=cloud?require('node:crypto').randomUUID():++seq;
            let settled=false,stage='connect',attempts=0,timeouts=0,upstreamStatus;
            const log=(status,tokens,error)=>{
                if(settled)return;
                settled=status!=='sent';
                const data={at:Date.now(),id,model:body.model,status,tokens};
                if(cloud&&settled){
                    // Only record phases and counts. Never log requests, host IPs or error text.
                    const code=typeof error?.code==='string'&&/^E[A-Z0-9_]{1,48}$/.test(error.code)?error.code:undefined;
                    Object.assign(data,{stage,attempts,timeouts,upstreamStatus,code});
                }
                if(cloud)cloud.record(data);else console.log(JSON.stringify(data));
            };
            if(cloud&&!cloud.models.includes(body.model))return finish(400,'model_not_available');
            const {key,endpoint,request}=cloud?cloud.connect():{
                key:guest?null:hostKey(),request:http.request,
                endpoint:guest?{socketPath:'/run/user/'+process.getuid()+'/cold3-model.sock'}:{host:'127.0.0.1',port:3000}
            };
            log('sent');
            // Jenn-home NewAPI routes the same embedding model by its qualified name.
            // Leave the guest socket protocol and other upstreams unchanged.
            const payload=embed&&!cloud&&!guest
                ? Buffer.from(JSON.stringify({...body,model:'google/'+embedding})) : data;
            const run=request({...endpoint,method:'POST',path:req.url,agent:false,
                headers:{...(key&&{authorization:'Bearer '+key}),'content-type':'application/json','content-length':payload.length},
                signal:AbortSignal.timeout(240000)},async upstream=>{
                stage='response';upstreamStatus=upstream.statusCode;
                const code=upstream.statusCode;
                if(code>=300&&code<400){ upstream.resume(); log('redirect refused');return finish(502,'upstream_redirect'); }
                const mime=upstream.headers['content-type']||'';
                if(!/^application\/json|^text\/event-stream/i.test(mime)){upstream.resume();log('unexpected response');return finish(502,'upstream_unknown');}
                try{
                    if(mime.startsWith('text/event-stream')){
                        res.writeHead(code,{'content-type':mime}); await pipeline(upstream,res);log(code);return;
                    }
                    const chunks=[]; let n=0;
                    for await (const chunk of upstream){ n+=chunk.length; if(n>32*1024*1024)throw Error();chunks.push(chunk); }
                    const out=Buffer.concat(chunks);
                    if((key&&out.includes(key))||!upstream.complete)throw Error();
                    const parsed=JSON.parse(out);
                    log(code,parsed.usage?.total_tokens);
                    if(code>=400) return finish(code,/^[a-z0-9_]{1,64}$/i.test(parsed.error?.code||'')?parsed.error.code:'upstream_refused');
                    res.writeHead(code,{'content-type':'application/json'}).end(out);
                }catch(e){log('unconfirmed',undefined,e);res.destroy();}
            });
            res.once('close',()=>{if(!res.writableFinished)run.destroy();});
            run.once('error',e=>{log('unconfirmed',undefined,e);res.destroy()});
            run.end(payload);
        }catch{finish(503,'binding_unavailable');}
    });
    return {server,token};
}
module.exports={relay};
if(require.main===module){
    const {server,token}=relay();
    server.listen(0,'127.0.0.1',()=>fs.writeFileSync(process.argv[2],JSON.stringify({R11_API_KEY:token,R11_API_URL:'http://127.0.0.1:'+server.address().port}),{flag:'wx',mode:0o600}));
}
