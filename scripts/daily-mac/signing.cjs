'use strict';

// Used by the Mac delta builder on the original machine. Never select a
// certificate by display name, export a key or edit a keychain ACL.
const {spawnSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

function run(program, args) {
    const result=spawnSync('/usr/bin/' + program, args, {encoding:'utf8', stdio:['ignore','pipe','pipe']});
    if (result.status!==0) throw Error(program+' failed during '+args[0]);
    return result.stdout + (program==='codesign' ? result.stderr : '');
}
function matches(bundle, requirement, execute) {
    try {
        execute('codesign', ['--verify', '--strict', '-R=' + requirement, bundle]);
        return true;
    } catch { return false; }
}
const leaf = hash => 'certificate leaf = H"' + hash + '"';
const id = 'com.vcp.chatdesktop';

// Local self-signed leaves have no system trust chain. Only accept a current
// self-signed code-signing leaf when pinned explicitly or by the installed app.
// This never adds a trust anchor or changes other clients' trust policies.
function localLeaves(execute) {
    const {X509Certificate}=require('node:crypto');
    const name='VCPChat Daily Signing 2026';
    const rows=execute('security',['find-identity','-p','codesigning']);
    const candidates=new Set(Array.from(rows.matchAll(/^\s*\d+\)\s+([A-Fa-f0-9]{40})\s+"VCPChat Daily Signing 2026"\s+\(CSSMERR_TP_NOT_TRUSTED\)\s*$/gm), m=>m[1].toUpperCase()));
    if (!candidates.size) return [];
    const pem=execute('security',['find-certificate','-a','-p','-c',name]);
    const hashes=[];
    for(const block of pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)||[]){
        const cert=new X509Certificate(block);
        const hash=cert.fingerprint.replaceAll(':','');
        if(candidates.has(hash) && cert.subject==='CN='+name && cert.issuer===cert.subject &&
            !cert.ca && cert.keyUsage?.length===1 && cert.keyUsage[0]==='1.3.6.1.5.5.7.3.3' &&
            Date.parse(cert.validFrom)<=Date.now() && Date.now()<Date.parse(cert.validTo) &&
            cert.verify(cert.publicKey)) hashes.push(hash);
    }
    return hashes;
}

function signingPlan(source, {fingerprint, rehearsal = false, execute = run} = {}) {
    execute('codesign', ['--verify', '--strict', '--deep', source]);
    const info = path.join(source, 'Contents/Info.plist');
    if (execute('plutil', ['-extract','CFBundleIdentifier','raw',info]).trim() !== id)
        throw Error('Unexpected desktop identity');
    const adhoc = /^Signature=adhoc$/m.test(execute('codesign',['-dvv',source]));
    if (rehearsal) {
        if (fingerprint) throw Error('Offline rehearsal does not use a signing identity');
        return {mode:'rehearsal', signer:'-'};
    }
    if (fingerprint && !/^[0-9a-f]{40}$/i.test(fingerprint)) throw Error('Invalid signing fingerprint');
    const output = execute('security', ['find-identity','-v','-p','codesigning']);
    const available = [...new Set(Array.from(output.matchAll(/^\s*\d+\)\s+([A-F0-9]{40})\s/gmi), m=>m[1].toUpperCase()))];
    if (!adhoc || fingerprint) available.push(...localLeaves(execute));
    const signer = fingerprint?.toUpperCase() || (!adhoc && available.find(hash => matches(source, leaf(hash), execute)));
    if (!signer || !available.includes(signer))
        throw Error('MAC_SIGNER_REQUIRED: select an available local signing identity by full fingerprint');
    if (!adhoc && !matches(source, leaf(signer), execute))
        throw Error('MAC_SIGNER_CHANGED: installed identity does not match');
    return {mode:adhoc?'first-signature':'continuity',signer};
}

// Apple development builds must satisfy the Mac development chain as
// well as the installed leaf. A common team alone cannot replace the signer.
const macDevelopment = 'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.1] and certificate leaf[field.1.2.840.113635.100.6.1.12]';
function verifyAppleDevelopment(bundle, signer, execute=run) {
    if (!/^[A-F0-9]{40}$/.test(signer) || !matches(bundle, macDevelopment+' and '+leaf(signer), execute))
        throw Error('MAC_DEVELOPMENT_SIGNER_MISMATCH');
}

function signCandidate(source, candidate, plan, execute=run) {
    if (fs.realpathSync(source)===fs.realpathSync(candidate)) throw Error('Never sign the installed application in place');
    execute('codesign', ['--force','--sign',plan.signer,candidate]);
    execute('codesign', ['--verify','--deep','--strict',candidate]);
    if (plan.mode==='rehearsal') return;
    verifyCandidateSigner(source, candidate, plan, execute);
}

function verifyCandidateSigner(source, candidate, plan, execute=run) {
    if (!matches(candidate, 'identifier "' + id + '" and ' + leaf(plan.signer), execute))
        throw Error('Unexpected candidate signer');
    if (plan.mode==='continuity') {
        if (matches(source, macDevelopment, execute)) verifyAppleDevelopment(candidate, plan.signer, execute);
        // Check the actual prior designated requirement, not just the bundle ID.
        const dr=execute('codesign',['-d','-r-',source]).match(/^#?\s*designated => (.+)$/m)?.[1];
        if (!dr || !matches(candidate,dr,execute)) throw Error('MAC_SIGNER_CONTINUITY_FAILED');
    }
}
module.exports={signingPlan,signCandidate,verifyCandidateSigner,verifyAppleDevelopment};
