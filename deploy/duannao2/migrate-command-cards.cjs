'use strict';

// Invoke only for reviewed pairs of bundled manifests, under the release
// switch lock. Pin both inputs before touching operator-owned settings.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const assert = require('node:assert/strict');
const [prior,next,plan,mode] = process.argv.slice(2);
const digest = buf => createHash('sha256').update(buf).digest('hex');

async function main() {
    assert(['preview','commit','verify'].includes(mode));
    const state = require(next+'/modules/nativePluginState');
    const old = require(prior+'/modules/nativePluginState');
    const entries = JSON.parse(fs.readFileSync(plan,'utf8'));
    const queue=[];
    for (const [folder,hashes] of Object.entries(entries)) {
        assert(/^[\w-]+$/.test(folder));
        const [before,after]=[prior,next].map((root,i)=>{
            const active=path.join(root,'Plugin',folder,'plugin-manifest.json');
            const file=fs.existsSync(active)?active:active+'.block';
            assert.equal(fs.realpathSync(file),file);
            const bytes=fs.readFileSync(file);
            assert.equal(digest(bytes),hashes[i]);
            const manifest=JSON.parse(bytes);
            return {manifest,name:manifest.name,source:'core',folderName:folder,pluginPath:path.dirname(file),enabled:file===active};
        });
        const saved=await state.read(folder);
        if (!saved) continue; // keep filename defaults on an unmanaged install
        // Establish equivalence once from a reviewed input-only release.
        // Subsequent upgrades and rollbacks use the existing proof.
        const nextState=saved.inputRelease || state.inputOnly(before.manifest)
            ? state.attestInputRelease({priorDir:before.pluginPath,nextDir:after.pluginPath,
                priorManifest:before.manifest,nextManifest:after.manifest,saved})
            : state.migrateCommandCards(folder,before.manifest,after.manifest,saved);
        const base=old.apply(before,saved);
        const trial=state.apply(after,nextState);
        const rollback=old.apply(before,nextState);
        assert(!base.staleState && !trial.staleState && !rollback.staleState);
        assert(base.enabled===trial.enabled && base.enabled===rollback.enabled);
        const {resourceContract:current,inputRelease:newProof,...contents}=nextState;
        const {resourceContract:previous,inputRelease:oldProof,...original}=saved;
        assert.deepEqual(contents,original);
        if (oldProof) assert.deepEqual(newProof,{tree:newProof.tree,...oldProof});
        assert.equal(rollback.managedState?.contract,saved.contract);
        assert.deepEqual(trial.managedState,nextState);
        // Exercise a real admin save in memory, including rollback. No
        // mutation or command execution is needed for this compatibility check.
        const toggled=state.updateSettings(trial,{enabled:!trial.enabled});
        for(const [host,record] of [[old,before],[state,after]]){
            const view=host.apply(record,toggled);
            assert(!view.staleState && view.enabled===!trial.enabled);
            assert.deepEqual(view.managedState,toggled);
        }
        if (nextState!==saved) queue.push({folder,saved,nextState});
    }
    if (mode==='verify') assert.equal(queue.length,0);
    if (mode==='commit') {
        for (const row of queue) {
            assert.deepEqual(await state.read(row.folder),row.saved);
            await state.write(row.folder,row.nextState);
            assert.deepEqual(await state.read(row.folder),row.nextState);
        }
    }
    console.log('native command metadata', mode, 'verified',Object.keys(entries).length,'changes',queue.length);
}
main().catch(e=>{console.error('Native card upgrade failed',e.code || e.name);process.exitCode=1;});
