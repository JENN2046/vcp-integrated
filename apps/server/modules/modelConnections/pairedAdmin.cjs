"use strict";
const {createHash}=require("node:crypto");
const {createAdminHandoff}=require("./adminHandoff.cjs");
const {createAdminProtocol}=require("./adminHttp.cjs");
const DEVICE=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const FINGERPRINT=/^[0-9a-f]{64}$/;

/**
 * The Core must opt in with a specific native R3 Owner device, never a generic
 * paired desktop, and must have a verified HTTPS ingress. No forwarded header
 * is a proof of ingress. This owns only the paired Admin session protocol.
 */
function attachPairedAdmin(remote,{deviceId,listener}){
    const {core}=remote, signer=remote.trustedHuman, commitments=core.commitments;
    const origin=remote.url.origin, workspace=core.workspace, storageId=core.store.storageId;
    if (!DEVICE.test(deviceId||"") || signer?.deviceId!==deviceId || commitments?.device?.deviceId!==deviceId ||
        commitments.device.keyVersion!==1 || !FINGERPRINT.test(commitments.fingerprint||"") ||
        commitments.admission!==signer.admission || remote.origins.size!==1 || typeof listener!=="function")
        return null;

    // Preserve only grant metadata in the session. A pairing recovery that
    // rotates the bearer changes this generation; old Admin sessions end too.
    const read=remote.db.prepare("SELECT id,expires,scopes,hash FROM mobile_sessions WHERE id=?");
    function liveOwner(id){
        if(id!==deviceId)return null;
        try {
            if (core.commitmentUnavailable || core.commitments!==commitments || remote.trustedHuman!==signer ||
                signer.admission.store.enrollmentStatus(commitments.fingerprint,"vcp_chat.c2.r3")!=="enrolled")
                return null;
            const row=read.get(deviceId);
            remote.actor(row,"desktop",workspace,"read");
            remote.actor(row,"desktop",workspace,"config");
            return {kind:"desktop",owner:true,deviceId,expiresAt:row.expires,roleVersion:commitments.device.keyVersion,
                grantGeneration:row.hash,origin,workspace,storageId};
        } catch { return null; }
    }
    const handoff=createAdminHandoff({origin,workspace,storageId,
        resolvePair:bearer=>{
            const owner=liveOwner(remote.sessions.sessionForToken(bearer)?.id);
            return owner?.grantGeneration===createHash("sha256").update(bearer).digest("hex")?owner:null;
        },
        liveOwner,isDraining:()=>core.runner.draining});
    return createAdminProtocol({handoff,listener,workspace,storageId});
}
module.exports={attachPairedAdmin};
