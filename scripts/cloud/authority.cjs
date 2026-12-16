'use strict';
const fs=require('node:fs');
const {DatabaseSync}=require('node:sqlite');
const {root,anchor,assertVolumes,assertData}=require('./volumes.cjs');
const {host,origin,core,files}=require('../unified/host/settings.cjs');
const home=host+'/responsibility', binding=host+'/cloud-device.json', file=host+'/core/core.sqlite';
const exists=p=>Boolean(fs.lstatSync(p,{throwIfNoEntry:false}));
function check(ok,code='CLOUD_BINDING_MISMATCH'){if(!ok)throw Error(code)}
function privateFile(p,dir=false){
    const st=fs.lstatSync(p);
    check(st.uid===process.getuid() && fs.realpathSync(p)===p && !(st.mode&0o077)
        && (dir?st.isDirectory():st.isFile()&&st.nlink===1&&st.size>0),'CLOUD_ORIGINAL_STATE_REQUIRED');
}
function metadata(fn){
    privateFile(file);
    const db=new DatabaseSync(file,{readOnly:true});
    try{
        const read=k=>db.prepare('SELECT value FROM core_metadata WHERE key=?').get(k)?.value;
        const storageId=read('storage_id');
        check(storageId&&read('local_workspace')===core.VCP_CORE_WORKSPACE&&read('remote_origin')===origin&&read('authority')==='local');
        return fn({db,storageId});
    }finally{db.close()}
}
function verifyOriginal(){
    assertData(root);
    if(exists(binding)||exists(home)||exists(anchor)||exists(host+'/launched')){
        privateFile(host,true);privateFile(host+'/core',true);privateFile(host+'/ca.pem');privateFile(host+'/tls.key');
        metadata(()=>{});
    }
}
function markStarted(){
    if(!exists(host+'/launched'))fs.writeFileSync(host+'/launched','cloudnext\n',{flag:'wx',mode:0o600,flush:true});
}
function verifyPin(pin,db,storageId){
    const {deviceId,ownerId,fingerprint}=pin;
    check(Object.keys(pin).sort().join() === 'deviceId,fingerprint,origin,ownerId,storageId,workspace');
    check(pin.workspace==='cloudnext'&&pin.origin===origin&&ownerId==='nobao'&&pin.storageId===storageId&&
        /^[0-9a-f]{64}$/.test(fingerprint)&&/^[0-9a-f-]{36}$/.test(deviceId));
    const row=db.prepare('SELECT expires,scopes FROM mobile_sessions WHERE id=?').get(deviceId);
    check(row && row.expires>Date.now() && ['desktop','shared:cloudnext:read','shared:cloudnext:execute'].every(s=>JSON.parse(row.scopes).includes(s)),'PAIRED_DESKTOP_REQUIRED');
}
function provision(pin){
    verifyOriginal();assertVolumes(root);
    check(!exists(binding)&&!exists(home)&&!exists(anchor),'EXISTING_TRUST_DO_NOT_REPLACE');
    metadata(({db,storageId})=>{
        verifyPin(pin,db,storageId);
        const {fingerprint,deviceId,ownerId,workspace}=pin;
        require('../../apps/server/modules/commitments/host').provision({workspace,store:{storageId}},origin,home,anchor,fingerprint,undefined,true,{deviceId,ownerId});
        fs.writeFileSync(binding,JSON.stringify(pin),{flag:'wx',mode:0o600,flush:true});
    });
}
function disabled(authority){
    return {authority,env:{VCP_R3_ANCHOR_LOST:'1'},mount:[],start(){}};
}
function layout(){
    try{
        assertVolumes(root);
        if(!exists(binding))return disabled(exists(home)||exists(anchor)?'identity-mismatch':'not-enrolled');
        privateFile(binding);privateFile(home,true);
        if(!exists(anchor)||!exists(anchor+'/anchor.json'))return disabled('anchor-lost');
        privateFile(anchor,true);privateFile(anchor+'/anchor.json');
        const pin=JSON.parse(fs.readFileSync(binding,'utf8'));
        metadata(({db,storageId})=>verifyPin(pin,db,storageId));
        return {mount:['--bind',anchor,anchor],env:{
            VCP_CORE_R3_HOME:home,VCP_CORE_R3_ANCHOR:anchor,VCP_CORE_R3_NATIVE_SPACE:files,
            VCP_CORE_R3_PERSISTENT:'1',VCP_CORE_R3_NATIVE_OWNER:pin.ownerId,
            VCP_CORE_R3_FINGERPRINT:pin.fingerprint,VCP_CORE_R3_DEVICE_ID:pin.deviceId,
            VCP_CORE_R3_STATUS_IPC:'1',VCP_CORE_R3_REVIEW_MODEL:'doubao-seed-evolving'
        },start(){}};
    }catch(e){return disabled(e.message==='PAIRED_DESKTOP_REQUIRED'?'device-inactive':'identity-mismatch')}
}
module.exports={layout,verifyOriginal,markStarted,metadata,provision};
