'use strict';
const net = require('node:net');
const fs = require('node:fs');
const {createHmac,randomBytes,randomUUID,timingSafeEqual} = require('node:crypto');
const path = require('node:path');
const {paused,normalizeError} = require('../coreWsClient.cjs');
const {read,write} = require('./frames.cjs');
const windows=process.platform==='win32';
const socketName = 'share.sock';
// Only a refused connection to the same, private socket is evidence of a
// stale path. A timeout, live peer or unexpected file must leave it intact.
async function releaseStale(sock) {
    const prior=fs.lstatSync(sock,{throwIfNoEntry:false});
    if(!prior)return;
    if(!prior.isSocket()||prior.uid!==process.getuid()||prior.nlink!==1)throw Error('BROWSER_SOCKET_UNSAFE');
    const refused=await new Promise(resolve=>{
        const probe=net.createConnection(sock);
        const done=ok=>{probe.destroy();resolve(ok);};
        probe.once('connect',()=>done(false));
        probe.setTimeout(1000,()=>done(false));
        probe.once('error',e=>done(e.code==='ECONNREFUSED'));
    });
    const latest=fs.lstatSync(sock,{throwIfNoEntry:false});
    if(!latest)return;
    if(!refused||latest.dev!==prior.dev||latest.ino!==prior.ino)throw Error('BROWSER_SOCKET_BUSY');
    fs.unlinkSync(sock);
}
async function start({directory,getAccess}) {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || fs.realpathSync(directory)!==directory ||
        (!windows && (stat.uid!==process.getuid() || (stat.mode&0o077)))) throw Error('PRIVATE_DIRECTORY_REQUIRED');
    const metadata = JSON.parse(fs.readFileSync(path.join(directory,'host.json'),'utf8'));
    if(!/^chrome-extension:\/\/[a-p]{32}\/$/.test(metadata.origin))throw Error('BROWSER_HOST_REQUIRED');
    const secret=randomBytes(32);
    const mac=value=>createHmac('sha256',secret).update(value).digest('hex');
    const sock=windows ? '\\\\.\\pipe\\vcp-share-'+mac('pipe') : path.join(directory,socketName);
    if(!windows){
        if(Buffer.byteLength(sock)>100)throw Error('BROWSER_PATH_TOO_LONG');
        await releaseStale(sock);
    }
    const clients = new Set();
    let current,closed=false,status='waiting';
    function serve(local) {
        clients.add(local);
        let ws,timer,identity,attempt=0,pending,ready=false,accessState=()=>'blocked';
        const peer=randomUUID();
        const active=()=> !closed && !local.destroyed && current===local;
        const emit=m=>{
            if(active()&&['ready','offline','blocked','unavailable'].includes(m.type))status=m.type;
            try{write(local,m);}catch{local.destroy();}
        };
        const stop=()=>{
            clearTimeout(timer);
            if(ws?.readyState===1)ws.close(1000);
            else ws?.terminate();
            clients.delete(local);
            if(current===local){current=null;if(['connecting','ready','offline'].includes(status))status='waiting';}
        };
        local.on('error',()=>local.destroy()).once('close',stop);
        const end=()=>{ if(pending)emit({type:'end',id:pending});pending=null; };
        function retry(code) {
            if(!active())return;
            ready=false;
            // A transport outage is not a permission denial. Give the connector
            // a bounded recovery window without extending an existing approval.
            if(paused(code)||attempt>=7){
                end();emit({type:paused(code)?'blocked':'unavailable'});local.end();return;
            }
            emit({type:'offline'});
            timer=setTimeout(connect,Math.min(250*2**attempt++,12000));
        }
        function canForward(link) {
            const state=accessState();
            if(state==='authorized')return true;
            if(state==='offline'){
                // Keep the consent context in Chrome, not the page in Electron.
                // Re-enter the bounded ticket refresh path without a clean close.
                ready=false;
                link.terminate();
            }else{end();emit({type:'blocked'});local.end();}
            return false;
        }
        async function connect() {
            if (!active())return;
            try {
                let access=await getAccess();
                const offline=access?.error==='NETWORK_UNAVAILABLE';
                if (access?.deviceId && access.refresh && (offline || (access.authenticated && !access.browserRead))) {
                    await access.refresh();
                    access=await getAccess();
                }
                if (!active())return;
                if (access?.error==='NETWORK_UNAVAILABLE') return retry('NETWORK_UNAVAILABLE');
                if (!access?.deviceId||!access.authenticated||!access.browserRead||access.version!==1)
                    return retry('CORE_WS_FORBIDDEN');
                const key=JSON.stringify([access.origin,access.deviceId]);
                identity??=key;
                if(identity!==key)return retry('CORE_WS_CONNECTION_CHANGED');
                const link=await access.openSocket('browser',{isCurrent:active,maxPayload:8192});
                if(!active()){link.terminate();return;}
                accessState=access.browserAccessState;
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
                    if(!canForward(link))return;
                    try{
                        const m=JSON.parse(raw);
                        if(m.type==='ready'){
                            if(pending && pending!==m.pending)end();
                            // Lost request frame: there is no local preview to resume.
                            // Decline once instead of silently holding the device slot.
                            if(m.pending && !pending)link.send(JSON.stringify({type:'deny',id:m.pending}));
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
        emit({type:'challenge',challenge,...(windows&&{server:mac('server:'+challenge)})});
        read(local,m=>{
            if(!active()){
                if(closed||current||m.type!=='bind'||!/^[a-f0-9]{64}$/.test(m.proof)||
                    !timingSafeEqual(expected,Buffer.from(m.proof,'hex')))return local.destroy();
                current=local;status='connecting';local.setTimeout(0);void connect();return;
            }
            if(m.type==='disconnect')return local.destroy();
            if(!pending||m.id!==pending||!['approved','deny','result'].includes(m.type))return;
            if(!ready||ws?.readyState!==1)return;
            if(!canForward(ws))return;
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
                if(!windows)fs.chmodSync(sock,0o600);
                const key=path.join(directory,'channel.key');
                // We own the listening socket now. Replace only an abandoned,
                // private regular file, without reading its previous contents.
                const previous=fs.lstatSync(key,{throwIfNoEntry:false});
                if(previous&&(!previous.isFile()||previous.nlink!==1||
                    (!windows&&(previous.uid!==process.getuid()||(previous.mode&0o077)))))throw Error('BROWSER_CHANNEL_FILE_UNSAFE');
                const pendingKey=key+'.'+randomUUID();
                fs.writeFileSync(pendingKey,secret,{mode:0o600,flag:'wx'});
                try{fs.renameSync(pendingKey,key);}finally{fs.rmSync(pendingKey,{force:true});}
                const mine=fs.lstatSync(key);
                resolve({status:()=>status,close({disabled=false}={}){
                    if(closed)return;
                    closed=true;
                    for(const c of clients){
                        if(disabled&&c===current){
                            try{write(c,{type:'disabled'});c.end();c.setTimeout(1000,()=>c.destroy());}
                            catch{c.destroy();}
                        }else c.destroy();
                    }
                    try{
                        const latest=fs.lstatSync(key,{throwIfNoEntry:false});
                        if(latest&&latest.dev===mine.dev&&latest.ino===mine.ino)fs.unlinkSync(key);
                    }finally{server.close();}
                }});
            }catch(e){server.close();reject(e);}
        });
    });
}
module.exports = {start,releaseStale};
