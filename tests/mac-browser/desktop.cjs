'use strict';
// Exercise the actual desktop main-process runtime without loading the user's
// app settings or keychain. Only the synthetic paired fixture is passed by pipe.
const {app}=require('electron');
const fs=require('node:fs/promises'),path=require('node:path'),tls=require('node:tls');
const data=process.env.BROWSER_TEST_DATA;
app.setPath('userData',path.join(data,'user'));
app.dock?.hide();
const {HistoryMutationQueue}=require('../../apps/desktop/modules/services/historyMutationQueue');
const {openLocalCore}=require('../../apps/desktop/modules/services/localCoreRuntime');
const {start}=require('../../apps/desktop/modules/services/browserShare/desktop.cjs');
const channel=process.env.BROWSER_TEST_PIPE;
if(channel&&!/^\\\\\.\\pipe\\vcp-fixture-[a-f0-9-]{36}$/.test(channel))throw Error('EXPECTED_TEST_PIPE');
const control=channel?require('node:net').connect(channel):null;
const reply=o=>(control||process.stdout).write('VCP_RESULT '+JSON.stringify(o)+'\n');
let gate,unlock,offlineUntil=0;
let runtime,host,activeSocket,dropNext=false,drops=0,sockets=0,failOnce=false,ticketFaults=0;
const fetchLocal=global.fetch;
global.fetch=(url,options)=>{
 if((failOnce||Date.now()<offlineUntil) && String(url).endsWith('/ws-ticket')){
    failOnce=false;ticketFaults++;return Promise.reject(new TypeError('synthetic connection loss'));
 }
 return fetchLocal(url,options);
};
async function main(){
 await app.whenReady();
 const queue=new HistoryMutationQueue({userDataDir:path.join(data,'UserData')});
 const owner=(id)=>path.join(data,'Agents',id,'config.json');
 const stream=require('node:readline').createInterface({input:control||process.stdin});
 for await(const line of stream){
  const m=JSON.parse(line);
  if(m.cmd==='pair'){
   if(!/^https:\/\/127\.0\.0\.1:\d+$/.test(m.origin))throw Error('INVALID_TEST_ENDPOINT');
   tls.setDefaultCACertificates([m.ca]);
   runtime=await openLocalCore({queue,appDataRoot:data,workspace:'personal',readSettings:async()=>({}),
    remoteOrigin:m.origin,remoteToken:m.token,notify(){},notifyGroupEvent(){},notifyExecutionStatus(){},
    readAgent:async id=>JSON.parse(await fs.readFile(owner(id),'utf8')),
    readGroup:async()=>{},writeOwner:async(kind,id,config)=>{
     await fs.mkdir(path.dirname(owner(id)),{recursive:true});await fs.writeFile(owner(id),JSON.stringify(config));}});
   const a=runtime.getNativeWsAccess();
   reply({authenticated:a.authenticated,same:a.deviceId===m.deviceId,grant:a.browserRead});
  }else if(m.cmd==='start'){
   host=await start({directory:m.root,getAccess:()=>{
    const access=runtime.getNativeWsAccess();
    return {...access,openSocket:async(...args)=>{
     if(gate)await gate;
     const ws=await access.openSocket(...args);
     activeSocket=ws;sockets++;
     const send=ws.send.bind(ws);
     ws.send=(buf,...rest)=>{
      if(dropNext && JSON.parse(buf).type==='result'){
       dropNext=false;drops++;failOnce=!gate;ws.terminate();return;
      }
      return send(buf,...rest);
     };
     return ws;
    }};
   }});
   reply({started:true});
  }else if(m.cmd==='host-stop'){
   host.close({disabled:m.disabled===true});reply({stopped:true});
  }else if(m.cmd==='network-stop'){
   offlineUntil=Date.now()+(m.ms||0);failOnce=true;activeSocket.terminate();reply({dropped:true});
  }else if(m.cmd==='drop'){
   dropNext=true;reply({armed:true});
  }else if(m.cmd==='drop-and-hold'){
   dropNext=true;
   gate=new Promise(resolve=>{unlock=resolve;});reply({armed:true});
  }else if(m.cmd==='continue'){
   unlock();gate=null;reply({resumed:true});
  }else if(m.cmd==='stats'){
   const access=runtime.getNativeWsAccess();
   reply({status:host?.status(),drops,sockets,ticketFaults,same:access.deviceId===m.deviceId,grant:access.browserRead});
  }else if(m.cmd==='send'){
   const result=await runtime.coreSingle.send(m.descriptor,{id:require('node:crypto').randomUUID(),role:'user',content:'Read the approved page once.'});
   reply({work:result.serverSession.executionId});
  }else if(m.cmd==='exit')break;
 }
}
main().then(async()=>{host?.close();await runtime?.close();app.exit(0);},e=>{
 reply({error:e.code||e.name,location:e.stack.split('\n')[1]?.trim().split('/').pop()});
 app.exit(1);
});
