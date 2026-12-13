'use strict';
const net = require('node:net');
const fs = require('node:fs');
const {createHmac,randomBytes,randomUUID,timingSafeEqual} = require('node:crypto');
const path = require('node:path');
const {paused,normalizeError} = require('../coreWsClient.cjs');
const {read,write} = require('./frames.cjs');
const socketName = 'share.sock';
function start({directory,getAccess}) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || fs.realpathSync(directory)!==directory ||
        stat.uid!==process.getuid() || (stat.mode&0o077)) throw Error('PRIVATE_DIRECTORY_REQUIRED');
    const metadata = JSON.parse(fs.readFileSync(path.join(directory,'host.json'),'utf8'));
    if(!/^chrome-extension:\/\/[a-p]{32}\/$/.test(metadata.origin))throw Error('BROWSER_HOST_REQUIRED');
    const sock = path.join(directory,socketName);
    if (Buffer.byteLength(sock)>100) throw Error('BROWSER_PATH_TOO_LONG');
    const secret = randomBytes(32);
    const clients = new Set();
    let current,closed=false;
    function serve(local) {
        clients.add(local);
        let ws,timer,identity,attempt=0,pending,ready=false,authorized=()=>false;
        const peer=randomUUID();
        const active=()=> !closed && !local.destroyed && current===local;
        const emit=m=>{try{write(local,m);}catch{local.destroy();}};
        const stop=()=>{
            clearTimeout(timer);
            if(ws?.readyState===1)ws.close(1000);
            else ws?.terminate();
            clients.delete(local);
            if(current===local)current=null;
        };
        local.on('error',()=>local.destroy()).once('close',stop);
        const end=()=>{ if(pending)emit({type:'end',id:pending});pending=null; };
        function retry(code) {
            if(!active())return;
            ready=false;
            if(paused(code)||attempt>=5){
                end();emit({type:'blocked'});local.end();return;
            }
            emit({type:'offline'});
            timer=setTimeout(connect,Math.min(250*2**attempt++,3000));
        }
        async function connect() {
            if (!active())return;
            try {
                let access=await getAccess();
                if (access?.authenticated && !access.browserRead && access.refresh) {
                    await access.refresh();
                    access=await getAccess();
                }
                if (!active())return;
                if (!access?.deviceId||!access.authenticated||!access.browserRead||access.version!==1)
                    return retry('CORE_WS_FORBIDDEN');
                const key=JSON.stringify([access.origin,access.deviceId]);
                identity??=key;
                if(identity!==key)return retry('CORE_WS_CONNECTION_CHANGED');
                const link=await access.openSocket('browser',{isCurrent:active,maxPayload:8192});
                if(!active()){link.terminate();return;}
                authorized=access.browserCurrent;
                ws=link;
                const connected=()=>link.send(JSON.stringify({type:'hello',peer}));
                link.on('error',()=>link.terminate());
                link.once('close',code=>{
                    if(ws!==link)return;
                    ws=null;
                    retry(link.coreWsError||([4401,4403,4408,4409].includes(code)?'CORE_WS_FORBIDDEN':null));
                });
                link.on('message',raw=>{
                    if(!active()||ws!==link)return;
                    if(!authorized())return local.destroy();
                    try{
                        const m=JSON.parse(raw);
                        if(m.type==='ready'){
                            if(pending && pending!==m.pending)end();
                            ready=true;attempt=0;emit({type:'ready'});return;
                        }
                        if(!ready||typeof m.id!=='string')return;
                        if(m.type==='request'){
                            end();pending=m.id;
                            emit({type:'request',id:m.id,work:m.work,agent:m.agent,deadline:m.deadline});
                        }else if(m.id===pending&&['read','resume','end'].includes(m.type)){
                            if(m.type==='end')end();else emit({type:m.type,id:m.id,permitted:m.permitted===true});
                        }
                    }catch{link.terminate();}
                });
                if(link.readyState===1)connected();
                else if(link.readyState===0)link.once('open',connected);
                else {ws=null;retry(link.coreWsError);}
            }catch(e){retry(normalizeError(e));}
        }
        const challenge=randomBytes(32).toString('hex');
        const expected=createHmac('sha256',secret).update(challenge).digest();
        local.setTimeout(4000,()=>local.destroy());
        emit({type:'challenge',challenge});
        read(local,m=>{
            if(!active()){
                if(closed||current||m.type!=='bind'||!/^[a-f0-9]{64}$/.test(m.proof)||
                    !timingSafeEqual(expected,Buffer.from(m.proof,'hex')))return local.destroy();
                current=local;local.setTimeout(0);void connect();return;
            }
            if(m.type==='disconnect')return local.destroy();
            if(!pending||m.id!==pending||!['approved','deny','result'].includes(m.type))return;
            if(!ready||ws?.readyState!==1)return;
            if(!authorized())return local.destroy();
            const msg={type:m.type,id:pending};
            if(m.type==='result'){
                if(typeof m.text!=='string'||!m.text.trim()||m.text.length>4000)return local.destroy();
                msg.text=m.text;
            }
            ws.send(JSON.stringify(msg));
        },()=>local.destroy());
    }
    const server=net.createServer(serve);
    server.maxConnections=4;
    return new Promise((resolve,reject)=>{
        server.once('error',reject);
        server.listen(sock,()=>{
            try{
                fs.chmodSync(sock,0o600);
                const key=path.join(directory,'channel.key');
                fs.writeFileSync(key,secret,{mode:0o600,flag:'wx'});
                resolve({close(){
                    if(closed)return;
                    closed=true;
                    for(const c of clients)c.destroy();
                    server.close();
                    try{fs.unlinkSync(key);}catch(e){if(e.code!=='ENOENT')throw e;}
                }});
            }catch(e){server.close();reject(e);}
        });
    });
}
module.exports = {start};
