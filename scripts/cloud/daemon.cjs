'use strict';
const fs=require('node:fs'),net=require('node:net'),https=require('node:https'),path=require('node:path');
const {spawn}=require('node:child_process'),{once}=require('node:events');
const {setTimeout:pause}=require('node:timers/promises');
const {base,root,assertVolumes}=require('./volumes.cjs');
const {origin}=require('../unified/host/settings.cjs');
const authority=require('./authority.cjs');
const model=require('./model.cjs');
const {relay}=require('../unified/relay.cjs');
const {randomUUID}=require('node:crypto');
const controlPath=root+'/runtime/control.sock';
const version=fs.readFileSync(path.resolve(__dirname,'../../../VERSION'),'utf8').trim();
let child,closing=false,ready=false;
const channel=relay({cloud:model});
let finish;
const end=new Promise(resolve=>finish=resolve);
function stop(){if(!closing){closing=true;ready=false;finish()}}
function online(){
    return new Promise(resolve=>{
        const ca=root+'/host/ca.pem';
        if(!fs.existsSync(ca))return resolve(false);
        const r=https.get(origin+'/mobile/api/connection',{ca:fs.readFileSync(ca),timeout:1200},res=>{res.resume();resolve(res.statusCode===200)});
        r.once('timeout',()=>r.destroy()).once('error',()=>resolve(false));
    });
}
async function status(){
    const core=ready&&await online()?'online':'offline';
    const data={root,version,pid:process.pid,core,model:model.binding(),authority:'unverified'};
    if(core!=='online'||!child?.connected)return data;
    return new Promise(resolve=>{
        const id=randomUUID();
        const done=health=>{clearTimeout(timer);child.off('message',onmessage);resolve({...data,...health})};
        const onmessage=m=>{if(m?.kind==='r3:status-result'&&m.id===id)done(m.health)};
        const timer=setTimeout(()=>done(),3000);
        child.on('message',onmessage);child.send({kind:'r3:status',id},err=>{if(err)done()});
    });
}
const control=net.createServer(c=>{
    c.on('error',()=>{});c.setTimeout(5000,()=>c.destroy());
    c.once('data',async raw=>{
        try{
            if(raw.toString().trim()==='stop'){c.end('stopping\n');stop();return}
            c.end(JSON.stringify(await status())+'\n');
        }catch{c.destroy()}
    });
});
async function run(){
    assertVolumes(root);
    // The unit has taken instance.lock. A concurrent installation may have
    // switched current since product.sh was entered.
    if(fs.realpathSync(base+'/current')!==path.resolve(__dirname,'../../..'))throw Error('CLOUD_RELEASE_CHANGED');
    authority.verifyOriginal();
    const pin=root+'/host/cloud-device.json';
    if(fs.existsSync(pin)&&model.binding()!=='configured')throw Error('CLOUD_MODEL_NOT_BOUND');
    fs.rmSync(controlPath,{force:true});
    control.listen(controlPath);await once(control,'listening');
    channel.server.listen(20159,'127.0.0.1');await once(channel.server,'listening');
    child=spawn(process.execPath,[path.resolve(__dirname,'../unified/host/start.cjs')],{
        env:{...process.env,R11_API_URL:'http://127.0.0.1:20159',R11_API_KEY:channel.token},
        cwd:root,stdio:['ignore','inherit','inherit','ipc']
    });
    child.done=once(child,'exit');
    child.done.then(([code,signal])=>{
        console.log(new Date().toISOString(),'R3_HOST_EXIT',JSON.stringify({code,signal,closing}));
        if(!closing||code!==0||signal)process.exitCode=1;
        stop();
    }).catch(()=>{process.exitCode=1;stop()});
    for(let i=0;i<180&&!closing;i++){
        if(await online()){authority.markStarted();ready=true;console.log(new Date().toISOString(),'Core online',version);break}
        await pause(350);
    }
    if(!ready&&!closing)throw Error('CLOUD_START_TIMEOUT');
    await end;
}
process.once('SIGTERM',stop).once('SIGINT',stop);
run().catch(error=>{console.error('CLOUD_STOP',error.code||error.message);process.exitCode=1}).finally(async()=>{
    closing=true;
    if(child&&child.exitCode===null&&!child.signalCode){child.kill('SIGTERM');await child.done}
    channel.server.close();channel.server.closeAllConnections();
    control.close();
    console.log(new Date().toISOString(),'Core stopped');
});
