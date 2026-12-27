'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {generateKeyPairSync,sign,createHash,randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {BOX,CHAT,host,localProvider,coreFixture,wait}=require('./coreSingleHarness.cjs');
const {provision,attach}=require(BOX+'/modules/commitments/host');
const {createHumanClientTransport}=require(CHAT+'/modules/services/trustedConversation/humanClientTransport.cjs');
const {createCommitmentReview}=require(CHAT+'/modules/services/trustedConversation/commitments.cjs');

function key() {
    const {privateKey,publicKey}=generateKeyPairSync('ed25519');
    const bytes=publicKey.export({format:'der',type:'spki'});
    return {fingerprint:createHash('sha256').update(bytes).digest('hex'),publicKeySpki:bytes.toString('base64url'),
        sign:body=>sign(null,body,privateKey).toString('base64url')};
}
async function setup(t,consent=false,reviewer,recovery=false,persistent=false){
    const provider=await localProvider(t,{assent:true});
    const {chat,events}=host(provider);
    const f=await coreFixture(t,chat,{recoveryAdvice:recovery});
    const {endpoint}=f;
    const a=await f.define({ownerId:'nobao',topicId:'a',...(recovery&&{config:{name:'Nobao',model:'doubao-seed-2.1-pro',systemPrompt:'Isolated fixture.'}})});
    const b=await f.define({ownerId:'nobao',topicId:'b',config:{name:'Nobao',systemPrompt:'Another model',model:'second'}});
    const c=await f.define({ownerId:'someoneElse',topicId:'c'});
    const localOwner=persistent==='local-owner';
    const desktop=await f.pair('desktop',localOwner?['read','execute','config']:['read','execute']);
    const headers={authorization:'Bearer '+desktop.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const route=(topic,suffix)=>'/core/api/personal/'+topic.key+'/'+suffix;
    async function call(topic,suffix,body) {
        const res=await f.request(route(topic,suffix),{headers,body});
        const value=await res.json();
        if(!res.ok)throw Object.assign(Error(value.error?.code),value.error);
        return value;
    }
    const state=async topic=>(await call(topic,'works')).responsibilities;
    assert.equal(await state(a),undefined);
    const windows=process.platform==='win32';
    const root=windows?require('node:path').join(f.root,'r3-test-'+randomUUID()):'/run/user/'+process.getuid()+'/r3-test-'+randomUUID();
    const anchor=windows?require('node:path').join(process.env.R3_TEST_ANCHOR_ROOT,'r3-test-'+randomUUID()):'/dev/shm/r3-test-'+randomUUID();
    t.after(async()=>{for(const dir of [root,anchor])await fs.rm(dir,{recursive:true,force:true});});
    const identity=key(),ctx={VCP_CORE_R3_REVIEW_MODEL:reviewer,VCP_CORE_R3_HOME:root,VCP_CORE_R3_ANCHOR:anchor,VCP_CORE_R3_FINGERPRINT:identity.fingerprint};
    if(persistent)ctx.VCP_CORE_R3_PERSISTENT='1';
    const device=(localOwner||persistent==='cloud')?{deviceId:desktop.deviceId,ownerId:'nobao'}:undefined;
    if(localOwner)Object.assign(ctx,{VCP_CORE_R3_LOCAL_OWNER_ID:device.deviceId,VCP_CORE_R3_NATIVE_OWNER:device.ownerId,
        VCP_R3_LOCAL_SIGNER_BINDING:'1',VCP_R3_ISOLATED_ENROLLMENT:'1'});
    else if(device)Object.assign(ctx,{VCP_CORE_R3_DEVICE_ID:device.deviceId,VCP_CORE_R3_NATIVE_OWNER:device.ownerId});
    provision(f.core,endpoint,root,anchor,identity.fingerprint,undefined,!!persistent,device);
    function mount(){
        attach(f.core,endpoint,ctx);
        f.core.remoteDesktopRouter=f.core.remote.router('desktop');
    }
    mount();
    f.core.commitments.progress.spaceOwner='nobao';
    const transportFor=(origin,signer)=>createHumanClientTransport(origin,signer,
        device?(url,init)=>fetch(url,{...init,headers:{...init.headers,...headers}}):undefined);
    const review=createCommitmentReview({identityFor:()=>identity,confirm:async()=>consent,transportFor});
    const transport=transportFor(endpoint,identity);
    if(device)await assert.rejects(createHumanClientTransport(endpoint,identity).enroll(),{code:'PAIR_REQUIRED'});
    await assert.rejects(transportFor(endpoint,key()).enroll(),{code:'TRUSTED_CLIENT_NOT_PROVISIONED'});
    const auth=await transport.enroll();
    assert.equal(auth.client.productionAdmission,'DENIED');
    assert.throws(()=>f.core.remote.trustedHuman.admission.nonce(auth.session.sessionId,'capability-mint'));
    const mobile=await f.mobile(),reader=await f.mobile(['read']);
    const control=(topic,intent,dispatch)=>review({origin:endpoint,workspace:'personal',owner:topic.descriptor.itemId,
        storageId:f.core.store.storageId,deviceId:desktop.deviceId,topic:topic.key,current:()=>true,
        send:dispatch || (body=>call(topic,'responsibilities',body))},intent);
    async function send(topic,text) {
        const work=await call(topic,'send',{text,requestId:randomUUID()});
        await wait(()=>f.core.store.work(work.id)?.status==='completed','message completion');
        return work.messageId;
    }
    return {f,events,provider,a,b,c,call,control,state,send,mount,ctx,desktop,mobile,reader,transport,allow(){consent=true;}};
}

async function aliasOwner(t,env){
    const fs=require('node:fs');
    const manager=env.f.core.local.configValidator.agentManager;
    const alias='SynthOwner',file='synthetic-persona.txt';
    const dir=fs.mkdtempSync(require('node:os').tmpdir()+'/persona-');
    const original=manager.agentDir;
    const marker='SYNTHETIC_PERSONA_'+randomUUID();
    assert.equal(manager.isAgent(alias),false);
    manager.setAgentDir(dir);
    manager.agentMap.set(alias,file);
    t.after(()=>{
        manager.promptCache.delete(alias);manager.agentMap.delete(alias);
        manager.setAgentDir(original);fs.rmSync(dir,{recursive:true,force:true});
    });
    const replace=text=>{fs.writeFileSync(dir+'/'+file,text);manager.promptCache.delete(alias);};
    replace(marker);
    await env.f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',systemPrompt:'{{agent:'+alias+'}}'},
        version:env.f.core.local.ownerRecord('agent','nobao').version},()=>{});
    return {alias,marker,replace};
}
module.exports={setup,key,aliasOwner};
