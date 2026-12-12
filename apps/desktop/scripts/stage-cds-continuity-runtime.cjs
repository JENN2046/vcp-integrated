'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { verifyPackagedCdsAuthority } = require('../modules/bootstrap/packed-runtime');

async function stage(resourcesDirectory, buildId) {
    assert(resourcesDirectory && /^[a-f0-9]{40}$/.test(buildId), 'Pass resources directory and CDS source commit');
    const manifestPath = path.join(resourcesDirectory, 'vcp-runtime-closure.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.platform, process.platform);
    assert.equal(manifest.arch, process.arch);
    await verifyPackagedCdsAuthority({ resourcesDirectory, manifest });

    const nativePaths = [manifest.rustRuntime, manifest.rustRuntime + '.authority.json'];
    for (const relative of nativePaths) {
        const from = path.resolve(__dirname, '..', relative);
        const to = path.join(resourcesDirectory, 'app.asar.unpacked', relative);
        fs.copyFileSync(from, to);
        const data = fs.readFileSync(to);
        Object.assign(manifest.files.find(entry => entry.path === relative), {
            size: data.length,
            sha256: crypto.createHash('sha256').update(data).digest('hex'),
        });
    }
    const archivedBuild = manifest.buildId;
    manifest.buildId = buildId;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    await verifyPackagedCdsAuthority({ resourcesDirectory, manifest });
    console.log(JSON.stringify({ archivedBuild, cdsBuild: buildId, verified: nativePaths }));
}

stage(...process.argv.slice(2)).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
