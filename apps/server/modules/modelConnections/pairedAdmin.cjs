"use strict";
const {createHash}=require("node:crypto");
const {createAdminHandoff}=require("./adminHandoff.cjs");
const {createAdminProtocol}=require("./adminHttp.cjs");
const DEVICE=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Windows local Core uses the operator's device grant, independent of signing.
function attachCoreOwnerAdmin(remote,{listener,publicOrigin}){
    if(typeof listener!=="function")return null;
    const {core}=remote;
    const origin=publicOrigin || remote.url.origin,workspace=core.workspace,storageId=core.store.storageId;
    if(publicOrigin ? (publicOrigin===remote.url.origin || !remote.sessionOrigins.has(publicOrigin)) :
        remote.origins.size!==1)return null;
    const sessions=publicOrigin ? remote.sessionOrigins.get(publicOrigin) : remote.sessions;
    // Preserve only grant metadata in the session. A pairing recovery that
    // rotates the bearer changes this generation; old Admin sessions end too.
    const read=remote.db.prepare("SELECT id,expires,scopes,hash FROM mobile_sessions WHERE id=?");
    function liveOwner(deviceId){
        if(!DEVICE.test(deviceId||""))return null;
        try {
            const row=read.get(deviceId);
            if(!row)return null;
            const roleVersion=remote.ownerRole(row);
            if(!roleVersion)return null;
            return {kind:"desktop",owner:true,deviceId,expiresAt:row.expires,roleVersion,
                grantGeneration:row.hash,origin,workspace,storageId};
        } catch { return null; }
    }
    const handoff=createAdminHandoff({origin,workspace,storageId,
        resolvePair:bearer=>{
            const owner=liveOwner(sessions.sessionForToken(bearer)?.id);
            return owner?.grantGeneration===createHash("sha256").update(bearer).digest("hex")?owner:null;
        },
        liveOwner,isDraining:()=>core.runner.draining});
    return createAdminProtocol({handoff,listener,workspace,storageId});
}
module.exports={attachCoreOwnerAdmin};
