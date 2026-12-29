'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {signingPlan,signCandidate}=require('./signing.cjs');
const fp='B'.repeat(40),other='A'.repeat(40);

function host({adhoc=false,available=[fp],changed=false}={}) {
    return (tool,args)=>{
        if(tool==='plutil')return 'com.vcp.chatdesktop';
        if(tool==='security')return available.map((s,i)=>'  '+(i+1)+') '+s+' "test"').join('\n');
        assert.equal(tool,'codesign');
        if(args[0]==='-dvv')return adhoc?'Signature=adhoc\n':'Authority=local\n';
        if(args[0]==='-d')return 'designated => test-rule\n';
        if(args.includes('-R=test-rule') && changed)throw Error('changed requirement');
        if(args.some(a=>a.startsWith('-R=') && a.includes(other)))throw Error('wrong identity');
        return '';
    };
}
test('first transition requires a pinned identity, no implicit ad hoc fallback',()=>{
    const execute=host({adhoc:true});
    assert.throws(()=>signingPlan('installed',{execute,fingerprint:undefined}),/MAC_SIGNER_REQUIRED/);
    assert.throws(()=>signingPlan('installed',{execute:host({adhoc:true,available:[]}),fingerprint:fp}),/MAC_SIGNER_REQUIRED/);
    assert.equal(signingPlan('installed',{execute,fingerprint:fp}).mode,'first-signature');
    assert.equal(signingPlan('installed',{execute,rehearsal:true}).mode,'rehearsal');
});
test('later builds keep the existing leaf even with multiple identities and verify the prior requirement',()=>{
    const execute=host({available:[other,fp]});
    const plan=signingPlan('installed',{execute});
    assert.deepEqual(plan,{mode:'continuity',signer:fp});
    assert.throws(()=>signingPlan('installed',{execute,fingerprint:other}),/MAC_SIGNER_CHANGED/);
    assert.throws(()=>signCandidate(__dirname,__dirname,plan,execute),/in place/);
    signCandidate(__dirname,__filename,plan,execute);
    assert.throws(()=>signCandidate(__dirname,__filename,plan,host({changed:true})),/CONTINUITY_FAILED/);
});
test('matching an untrusted identity by name alone cannot authorize a build',()=>{
    const execute=(tool,args)=>{
        if(tool==='security'){
            if(args[0]==='find-certificate')return '';
            return args.includes('-v')?'':' 1) '+fp+' "VCPChat Daily Signing 2026" (CSSMERR_TP_NOT_TRUSTED)';
        }
        return host({adhoc:true})(tool,args);
    };
    assert.throws(()=>signingPlan('installed',{execute,fingerprint:fp}),/MAC_SIGNER_REQUIRED/);
});
test('Mac Apple Development checks the pinned leaf and the issuing chain together',()=>{
    const {verifyAppleDevelopment}=require('./signing.cjs');
    verifyAppleDevelopment('probe',fp,host());
    assert.throws(()=>verifyAppleDevelopment('probe',other,host()),/SIGNER_MISMATCH/);
    assert.throws(()=>verifyAppleDevelopment('probe',fp,(tool,args)=>{
        if(args.some(a=>a.includes('anchor apple generic') && a.includes('100.6.1.12') && a.includes(fp)))throw Error('bad chain');
    }),/SIGNER_MISMATCH/);
});
