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
            const file=path.join(root,'Plugin',folder,'plugin-manifest.json.block');
            assert.equal(fs.realpathSync(file),file);
            const bytes=fs.readFileSync(file);
            assert.equal(digest(bytes),hashes[i]);
            return JSON.parse(bytes);
        });
        const saved=await state.read(folder);
        if (!saved) continue; // keep filename defaults on an unmanaged install
        const record={name:before.name,source:'core',folderName:folder,enabled:false};
        const nextState=state.migrateCommandCards(folder,before,after,saved);
        const base=old.apply({...record,manifest:before},saved);
        const trial=state.apply({...record,manifest:after},nextState);
        const rollback=old.apply({...record,manifest:before},nextState);
        assert(!base.staleState && !trial.staleState && !rollback.staleState);
        assert(base.enabled===trial.enabled && base.enabled===rollback.enabled);
        const {cardUpdate:current,...contents}=nextState;
        const {cardUpdate:previous,...original}=saved;
        assert.deepEqual(contents,original);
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
