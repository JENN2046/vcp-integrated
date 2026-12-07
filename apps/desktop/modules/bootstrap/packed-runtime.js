'use strict';

const fs = require('fs');
const path = require('path');
const { resolveContainedPath, runtimeExecutableRelative, sha256Buffer, verifyDirectoryAgainstManifest } = require('./runtime-closure');
const { verifyAuthorityBinary } = require('../services/chatDataService/authorityControl');

function readPackagedFile({ resourcesDirectory, relativePath, asar = null } = {}) {
    const unpacked = path.join(resourcesDirectory, 'app.asar.unpacked', relativePath);
    if (fs.existsSync(unpacked)) return fs.readFileSync(unpacked);
    const loose = path.join(resourcesDirectory, 'app', relativePath);
    if (fs.existsSync(loose)) return fs.readFileSync(loose);
    const asarPath = path.join(resourcesDirectory, 'app.asar');
    if (fs.existsSync(asarPath)) {
        const asarApi = asar || require('@electron/asar');
        // Closure manifests use portable '/' paths; @electron/asar resolves
        // archive entries with the host path separator (including on Windows).
        try { return asarApi.extractFile(asarPath, path.normalize(relativePath)); } catch { return null; }
    }
    return null;
}

function verifyPackagedRuntime({ resourcesDirectory, manifest, asar = null } = {}) {
    const failures = [];
    for (const entry of manifest.files || []) {
        const content = readPackagedFile({ resourcesDirectory, relativePath: entry.path, asar });
        if (!content) {
            failures.push({ path: entry.path, reason: 'missing from packaged runtime' });
            continue;
        }
        if (content.length !== entry.size) failures.push({ path: entry.path, reason: 'packaged size mismatch' });
        const actual = sha256Buffer(content);
        if (actual !== entry.sha256) failures.push({ path: entry.path, reason: 'packaged sha256 mismatch', actual, expected: entry.sha256 });
    }
    const runtimeManifestPath = path.join(resourcesDirectory, 'vcp-runtime-closure.json');
    if (!fs.existsSync(runtimeManifestPath)) failures.push({ path: runtimeManifestPath, reason: 'shipped closure manifest missing' });
    return { ok: failures.length === 0, failures };
}

async function verifyPackagedCdsAuthority({ resourcesDirectory, manifest }) {
    const binary = runtimeExecutableRelative(manifest.platform, manifest.arch);
    const sidecar = binary + '.authority.json';
    const files = (manifest.files || []).filter(entry => entry.path === binary || entry.path === sidecar);
    if (manifest.rustRuntime !== binary || files.length !== 2 ||
        !files.some(entry => entry.path === binary) || !files.some(entry => entry.path === sidecar)) {
        throw Object.assign(new Error('CDS binary and authority manifest are required in the runtime closure'),
            { code: 'HISTORY_AUTHORITY_BUILD_UNVERIFIED' });
    }

    // CDS opens these files directly from the filesystem at runtime.
    const root = path.join(resourcesDirectory, 'app.asar.unpacked');
    await verifyAuthorityBinary(resolveContainedPath(root, binary));
    const result = verifyDirectoryAgainstManifest({ root, manifest: { files } });
    if (!result.ok) {
        throw Object.assign(new Error('CDS authority differs from the runtime closure'),
            { code: 'HISTORY_AUTHORITY_BUILD_UNVERIFIED' });
    }
}

module.exports = { readPackagedFile, verifyPackagedRuntime, verifyPackagedCdsAuthority };
