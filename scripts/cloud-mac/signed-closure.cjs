'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {verifyPackagedCdsAuthority,verifyPackagedRuntime} = require('../../apps/desktop/modules/bootstrap/packed-runtime');
const {resolveContainedPath,sha256Buffer} = require('../../apps/desktop/modules/bootstrap/runtime-closure');

const receipt = resources => path.join(resources,'vcp-runtime-closure.json');

async function verify(resourcesDirectory) {
    const manifest = JSON.parse(fs.readFileSync(receipt(resourcesDirectory)));
    const options = {resourcesDirectory,manifest};
    await verifyPackagedCdsAuthority(options);
    assert.deepEqual(verifyPackagedRuntime(options).failures,[]);
    return manifest;
}

// The pinned osx-sign signs each child serially, then calls optionsForFile(app)
// immediately before signing the enclosing bundle. Seal only the unpacked
// binaries it actually visited. Any unrelated change fails verification.
async function signPackage(app, sign, entitlements) {
    const resources = path.join(app,'Contents','Resources');
    const unpacked = path.join(resources,'app.asar.unpacked');
    const manifest = await verify(resources);
    const binary = resolveContainedPath(unpacked,manifest.rustRuntime);
    const sidecar = binary + '.authority.json';
    const original = fs.readFileSync(sidecar);
    const binaries = new Set([manifest.rustRuntime,manifest.voiceInputRuntime,
        ...manifest.files.filter(entry=>entry.path.endsWith('.node')).map(entry=>entry.path)]);
    const signed = new Set();
    let sealed = false;
    await sign({
        app, platform:'darwin', identity:'-', identityValidation:false,
        preEmbedProvisioningProfile:false, preAutoEntitlements:false,
        optionsForFile(file) {
            assert.ok(!sealed,'Unexpected signing pass after outer bundle');
            if (file === app) {
                assert.ok(signed.has(binary),'CDS missing from signing pass');
                assert.deepEqual(fs.readFileSync(sidecar),original);
                const authority = JSON.parse(original);
                authority.binarySha256 = sha256Buffer(fs.readFileSync(binary));
                // Replace only staged metadata, never a source or linked file.
                const replace = (name,value) => {
                    const tmp = name+'.cloudnext-tmp';
                    fs.writeFileSync(tmp,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
                    fs.renameSync(tmp,name);
                };
                replace(sidecar,authority);
                for (const entry of manifest.files) {
                    const staged = resolveContainedPath(unpacked,entry.path);
                    if (staged !== sidecar && !(binaries.has(entry.path) && signed.has(staged))) continue;
                    const content = fs.readFileSync(staged);
                    entry.size = content.length;
                    entry.sha256 = sha256Buffer(content);
                }
                assert.deepEqual(verifyPackagedRuntime({resourcesDirectory:resources,manifest}).failures,[]);
                replace(receipt(resources),manifest);
                sealed = true;
            } else if (file.startsWith(unpacked+path.sep)) {
                signed.add(file);
            }
            return {entitlements,hardenedRuntime:true,timestamp:'none'};
        }
    });
    assert.ok(sealed,'Outer bundle not signed');
    assert.deepEqual(await verify(resources),manifest);
}

module.exports = {verify,signPackage};
if (require.main === module) {
    verify(process.argv[2]).then(manifest=>{
        assert.equal(manifest.buildId,process.env.VCPCHAT_BUILD_ID);
        assert.equal(manifest.platform,'darwin');
        assert.equal(manifest.arch,'arm64');
        console.log('Verified signed runtime and CDS authority:',manifest.files.length,'files');
    }).catch(error=>{console.error(error);process.exitCode=1;});
}
