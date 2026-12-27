'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { TrustedClientAuthorityStore } = require('../trustedClientAuthorityStore');
const { createTrustedHumanRouter } = require('../../core/trustedHuman');
const { CommitmentStore, fail } = require('./store');
const { Commitments } = require('./index');

function options(core, origin, root, anchorRoot, fingerprint, registryRoot=path.join(root,'signers'), device) {
    // Only an explicitly paired desktop can use an off-loopback R3 endpoint.
    const local = /^https:\/\/127\.0\.0\.1:\d+$/.test(origin);
    if (!local && (!device || !URL.canParse(origin) || new URL(origin).protocol !== 'https:' ||
        new URL(origin).origin !== origin || core.remote?.url?.origin !== origin))
        throw fail('R3_ISOLATED_CONFIG_INVALID');
    if (!path.isAbsolute(registryRoot) || !/^[a-f0-9]{64}$/.test(fingerprint) ||
        !path.isAbsolute(root) || !path.isAbsolute(anchorRoot)) throw fail('R3_ISOLATED_CONFIG_INVALID');
    if (device && (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(device.deviceId) ||
        typeof device.ownerId!=='string' || !device.ownerId.trim() || !core.workspace || !core.store.storageId))
        throw fail('R3_ISOLATED_CONFIG_INVALID');
    return {
        registryRoot, anchorRoot, file:path.join(root,'responsibilities.sqlite'),
        binding:{workspace:core.workspace,storageId:core.store.storageId,origin,fingerprint,
            ...(device && {device:Object.freeze({deviceId:device.deviceId,ownerId:device.ownerId,keyVersion:1})})}
    };
}

// Explicit offline provisioning only. Missing state on startup never means a
// new workspace, and a general trusted tool registration is never inherited.
function provision(core, origin, root, anchor, fingerprint, registryRoot, persistent=false, device) {
    if(device && !persistent)throw fail('R3_ISOLATED_CONFIG_INVALID');
    const opts=options(core,origin,root,anchor,fingerprint,registryRoot,device);
    for (const dir of [root,opts.registryRoot,anchor]) fs.mkdirSync(dir,{mode:0o700});
    if(persistent)opts.responsibilityHead=CommitmentStore.emptyHead(opts.binding);
    const registry=TrustedClientAuthorityStore.initialize(opts);
    if(persistent)opts.authorityStore=registry;
    new CommitmentStore({...opts,create:true},{
        ...opts.binding,authority:registry.snapshot().hostAuthorityId
    }).close();
}
function attach(core,origin,env) {
    if (env.VCP_CORE_R3_DAILY_SIGNERS) {
        require('./daily').attachDaily(core,env);
        try { return startProgress(core,env); }
        catch (error) {
            core.commitments.close();
            delete core.commitments;
            delete core.remote.dailySigners;
            throw error;
        }
    }
    if (core.remote.trustedHuman || env.VCP_CORE_TRUSTED_CLIENT_REGISTRY || env.VCP_CORE_PUBLIC_ORIGIN)
        throw fail('R3_ISOLATED_ONLY');
    const fingerprint=env.VCP_CORE_R3_FINGERPRINT;
    const persistent=env.VCP_CORE_R3_PERSISTENT==='1';
    const localId=env.VCP_R3_LOCAL_SIGNER_BINDING==='1' && env.VCP_R3_ISOLATED_ENROLLMENT==='1' && env.VCP_CORE_R3_LOCAL_OWNER_ID;
    const device=localId ? {deviceId:localId,ownerId:env.VCP_CORE_R3_NATIVE_OWNER} : env.VCP_CORE_R3_DEVICE_ID===undefined ? undefined :
        {deviceId:env.VCP_CORE_R3_DEVICE_ID,ownerId:env.VCP_CORE_R3_NATIVE_OWNER};
    if(device && (!persistent || (!localId && env.VCP_R3_ISOLATED_ENROLLMENT==='1')))throw fail('R3_ISOLATED_CONFIG_INVALID');
    const opts=options(core,origin,env.VCP_CORE_R3_HOME,env.VCP_CORE_R3_ANCHOR,fingerprint,env.VCP_CORE_R3_REGISTRY,device);
    const registry=new TrustedClientAuthorityStore({...opts,bindResponsibilities:persistent});
    const signer=createTrustedHumanRouter({ origin,store:registry,fingerprint,isolatedResearch:true,researchDeviceId:device?.deviceId });
    const snapshot=registry.snapshot();
    if(persistent)opts.authorityStore=registry;
    // A signer may need to revoke itself while the work database is offline.
    // Only expose the isolated session router early for an existing, matching
    // enrollment. An occupied registry rejects enrollment and never grants
    // production access. Missing or mismatched authority still fails closed.
    const registered=snapshot.clients.length===1 && snapshot.clients[0].implementationProfileId==='vcp_chat.c2.r3' &&
        snapshot.clients[0].publicKeyFingerprint===fingerprint;
    let store;
    try {
        store=new CommitmentStore(opts,{...opts.binding,authority:snapshot.hostAuthorityId});
    } catch(error) {
        if(registered && (!device || error.code==='COMMITMENT_STORE_MISSING'))core.remote.trustedHuman=signer;
        throw error;
    }
    core.commitments=new Commitments(core,store,signer.admission,fingerprint,opts.binding.device);
    core.remote.trustedHuman=signer;
    return startProgress(core,env);
}
function startProgress(core,env) {
    const {Progress}=require('./progress');
    core.commitments.progress=new Progress(core.commitments,env.VCP_CORE_R3_HOME,env.VCP_CORE_R3_REVIEW_MODEL);
    if(env.VCP_CORE_R3_NATIVE_SPACE && env.VCP_CORE_R3_NATIVE_OWNER && env.VCP_CORE_R3_REVIEW_MODEL) {
        const space=env.VCP_CORE_R3_NATIVE_SPACE;
        try{
            const stat=fs.lstatSync(space);
            if(path.isAbsolute(space) && fs.realpathSync(space)===space && stat.isDirectory() &&
                (process.platform==='win32' ? require('@vcp/core-rules/windows-private').ownerOnly(space) : stat.uid===process.getuid() && !(stat.mode&0o077))){
                core.commitments.progress.space=space;
                core.commitments.progress.spaceOwner=env.VCP_CORE_R3_NATIVE_OWNER;
            }
        }catch(error){
            // Remember the configured location, never recreate a missing mount.
            // Every use revalidates the signed directory identity.
            if(path.isAbsolute(space) && ['ENOENT','ESTALE','EIO','EACCES'].includes(error.code)){
                core.commitments.progress.space=space;
                core.commitments.progress.spaceOwner=env.VCP_CORE_R3_NATIVE_OWNER;
            }
        }
    }
    core.commitments.progress.reference=env.VCP_CORE_R3_INTEGRATED;
    if(env.VCP_CORE_R3_INTEGRATED)core.commitments.progress.trial=JSON.parse(env.VCP_CORE_R3_INTEGRATED).trial;
    const finalSourceDirectory=env.VCP_CORE_R3_FINAL_SOURCE_RECEIVER;
    if(!core.commitments.daily && finalSourceDirectory && env.VCP_CORE_R3_FINAL_SOURCE_ISOLATED==='1' && env.VCP_CORE_R3_PERSISTENT==='1'){
        const commitments=core.commitments;
        const ipc=require('./finalSourceIpc');
        commitments.sourceBindingRequired=env.VCP_CORE_R3_FINAL_SOURCE_BINDING_REQUIRED==='1';
        commitments.finalSourceOpening=Promise.resolve().then(()=>{
            let binding;
            if(commitments.sourceBindingRequired){
                binding=JSON.parse(ipc.read(ipc.pathFor(finalSourceDirectory,'binding.json')));
                if(!require('./finalSource').bindingValid(binding))throw Error('Invalid isolated source binding');
            }
            return ipc.receiver(commitments,finalSourceDirectory).then(endpoint=>({endpoint,binding}));
        }).then(({endpoint,binding})=>{
            if(commitments.progress.closed)endpoint.close();
            else {
                commitments.finalSourceReceiver=endpoint;
                commitments.configuredSourceBinding=binding;
            }
        }).catch(error=>{commitments.finalSourceError=error.code||'R3_SOURCE_IPC_FAILED';});
    }
    const {activity}=core.commitments.progress;
    if(activity && env.VCP_CORE_R3_REVIEWED_PROTOCOL){
        try { activity.resumeProtocol(env.VCP_CORE_R3_REVIEWED_PROTOCOL); }
        catch { console.warn('[R3] Protocol review not applied. Check current authority and receipts.'); }
    }
    if(activity) {
        try { activity.restoreFloor(); }
        catch (error) { console.warn('[R3] Existing personal activity could not resume:',error.code); }
    }
    core.commitments.progress.start();
    if(activity)core.local.onAgentModelChange=(id,model)=>activity.modelChanged(id,model);
}
module.exports={provision,attach};
