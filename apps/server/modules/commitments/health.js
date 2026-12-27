'use strict';

// Only the process that loaded the signer and the responsibility store can
// say whether it can still run. Export counts, never messages or identities.
function readHealth(core, fingerprint) {
    const result = { authority: 'unverified', responsibilities: 'unavailable' };
    try {
        const admission = core.remote.trustedHuman?.admission;
        const domain=core.commitments;
        if(domain?.daily){
            const {registry,profile,devices}=domain.daily;
            const registered=registry.snapshot().clients.filter(c=>c.implementationProfileId===profile &&
                domain.validSigner(c.clientEnrollmentId,'desktop:'+c.r3DeviceId,domain.daily.ownerId));
            result.signers={configured:devices.size,active:registered.length};
            result.authority=registered.length?'enrolled':'not-enrolled';
        } else if (admission && fingerprint)
            result.authority = admission.store.enrollmentStatus(fingerprint, 'vcp_chat.c2.r3');
        if (core.commitments?.device) {
            if (result.authority==='not-enrolled' && admission.store.snapshot().clients.some(client =>
                client.publicKeyFingerprint===fingerprint && client.enrollmentState==='REVOKED')) result.authority='revoked';
            else if (!core.commitments.deviceActive()) result.authority='device-inactive';
        }
    } catch {
        // A missing anchor blocks execution, not a count of stored responsibilities.
        result.authority='unverified';
    }
    try {
        if (core.commitmentUnavailable || !core.commitments || core.runner.draining) return result;
        const counts = {accepted:0, paused:0, expired:0, unconfirmed:0, blocked:0, nextDue:null};
        const now = Date.now();
        let until=0;
        // Read the same connection as Progress, not a separately opened file.
        for (const row of core.commitments.store.db.prepare('SELECT body,due FROM responsibilities').iterate()) {
            const item=JSON.parse(row.body);
            if(core.commitments.progress?.fulfillment?.(item)==='fulfilled'){
                counts.fulfilled=(counts.fulfilled||0)+1;
                continue;
            }
            const {state,progress:p}=item;
            if (state==='paused') counts.paused++;
            if (state!=='accepted') continue;
            counts.accepted++;
            if (!p) continue;
            if (p.state==='unknown' || p.unresolved) counts.unconfirmed++;
            if (p.policy.until<=now) { counts.expired++; continue; }
            const grant=core.commitments.daily && core.commitments.store.prior(p.renewal||p.grant);
            if (core.commitments.daily && (!grant || !core.commitments.validSigner(grant.controller,grant.principal,item.owner))) {
                counts.blocked++;continue;
            }
            if (result.authority!=='enrolled' || p.state==='blocked') { counts.blocked++; continue; }
            if(row.due!=null && Number.isSafeInteger(p.policy.until))until=Math.max(until,p.policy.until);
            if (row.due!=null && (counts.nextDue===null || row.due<counts.nextDue)) counts.nextDue=row.due;
        }
        result.responsibilities=counts;
        if(core.commitments.daily || result.authority==='enrolled')until=Math.max(until,core.commitments.progress?.activity?.backgroundUntil()||0);
        if(until)result.backgroundUntil=until;
    } catch { /* Read failure cannot produce a positive health claim. */ }
    return result;
}

function listen(core,fingerprint,channel=process) {
    const handle=message=>{
        if (!channel.connected || message?.kind!=='r3:status' ||
            typeof message.id!=='string' || !/^[a-f0-9-]{36}$/.test(message.id)) return;
        channel.send({kind:'r3:status-result',id:message.id,health:readHealth(core,fingerprint)},()=>{});
    };
    channel.on('message',handle);
    return ()=>channel.off('message',handle);
}
module.exports={readHealth,listen};
