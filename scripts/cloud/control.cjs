'use strict';
const fs=require('node:fs'),net=require('node:net');
const {base,root,assertVolumes,assertData}=require('./volumes.cjs');
const {core,origin}=require('../unified/host/settings.cjs');
const authority=require('./authority.cjs');
const model=require('./model.cjs');
const socket=root+'/runtime/control.sock';
function state(cmd){
    return new Promise(resolve=>{
        const offline={root,core:'offline',authority:'unverified'};
        const c=net.connect(socket,()=>c.write(cmd));
        c.setTimeout(6000,()=>c.destroy());
        c.on('error',()=>resolve(offline)).on('close',()=>resolve(offline));
        c.on('data',b=>{
            c.end();
            if(cmd==='stop')return resolve(null);
            try{const s=JSON.parse(b);resolve(s.root===root?s:offline)}catch{resolve(offline)}
        });
    });
}
async function main(cmd){
    assertData(root);
    switch(cmd){
        case 'data':return {root,data:'verified'};
        case 'volumes': assertVolumes(root); return {root,volumes:'verified'};
        case 'status':{
            const result=await state(cmd);
            if(result.core!=='online')process.exitCode=3;
            return result;
        }
        case 'stop':return state(cmd);
        case 'client-info':return authority.metadata(({storageId})=>({
            origin,storageId,workspace:core.VCP_CORE_WORKSPACE,ownerId:'nobao',ca:root+'/host/ca.pem'
        }));
        case 'pair':{
            if((await state('status')).core!=='online')throw Error('CORE_OFFLINE');
            return require('../../apps/server/core/pairDevice').administer(core,['pair','desktop','--notifications','--approve-tools']);
        }
        case 'bind':{
            const input=fs.readFileSync(0,'utf8');
            if(input.length>2048)throw Error('PUBLIC_BINDING_REQUIRED');
            authority.provision(JSON.parse(input));return {provisioned:true};
        }
        case 'models':case 'probe':{
            if(model.binding()!=='configured')return {binding:model.binding()};
            return await model.probe(cmd==='models'?'list':'probe');
        }
        default:throw Error('UNKNOWN_ACTION');
    }
}
main(process.argv[2]).then(result=>{if(result)console.log(JSON.stringify(result))}).catch(error=>{
    console.error(/^[a-zA-Z0-9_-]{1,96}$/.test(error.message)?error.message:'CONTROL_FAILED');
    process.exitCode=1;
});
