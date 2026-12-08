'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const asar = require('@electron/asar');
const { createRuntimeClosureManifest, runtimeExecutableRelative, sha256Buffer } = require('../modules/bootstrap/runtime-closure');
const { verifyPackagedCdsAuthority } = require('../modules/bootstrap/packed-runtime');
const { assembleDelta } = require('../scripts/vcpchat-assemble-delta.cjs');

const binary = runtimeExecutableRelative();
const sidecar = binary + '.authority.json';
const receipt = 'vcp-runtime-closure.json';
const rejected = { code: 'HISTORY_AUTHORITY_BUILD_UNVERIFIED' };
const payload = Buffer.from('CDS build fixture');
const authority = Buffer.from(JSON.stringify({
    authorityProtocol: 1, birthState: 'unknown', sourceSha256: '1'.repeat(64), binarySha256: sha256Buffer(payload)
}));

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-cds-closure-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const baseResources = path.join(root, 'base');
    const outputResources = path.join(root, 'output');
    const baseArchive = path.join(baseResources, 'app.asar');
    const deltaPath = path.join(root, 'delta.json');
    await fs.mkdir(baseResources);
    await fs.mkdir(outputResources);
    const files = [[binary, payload], [sidecar, authority]];
    const dirs = [];
    for (let entry = path.posix.dirname(binary); entry !== '.'; entry = path.posix.dirname(entry)) {
        dirs.unshift({ path: entry, type: 'directory' });
    }
    await asar.createPackageFromStreams(baseArchive, [...dirs, ...files.map(([relative, bytes]) => ({
        path: relative, type: 'file', unpacked: true,
        stat: { size: bytes.length, mode: 0o644 }, streamGenerator: () => Readable.from(bytes)
    }))]);
    if (process.platform !== 'win32') await fs.chmod(path.join(baseArchive + '.unpacked', binary), 0o755);
    const manifest = createRuntimeClosureManifest({ projectRoot: baseArchive + '.unpacked', buildId: 'base' });
    assert.ok(manifest.files.some(entry => entry.path === sidecar));
    await fs.writeFile(path.join(baseResources, receipt), JSON.stringify(manifest));
    await fs.writeFile(deltaPath, JSON.stringify({ base: 'base', target: 'next', files: [], preloadInputs: [] }));
    return { baseResources, outputResources, deltaPath, manifest };
}

test('the CDS authority manifest is required in closure inventory and must match the unpacked binary', async t => {
    const { baseResources: resourcesDirectory, manifest } = await fixture(t);
    await verifyPackagedCdsAuthority({ resourcesDirectory, manifest });
    const incomplete = { ...manifest, files: manifest.files.filter(entry => entry.path !== sidecar) };
    await assert.rejects(verifyPackagedCdsAuthority({ resourcesDirectory, manifest: incomplete }), rejected);
    await fs.writeFile(path.join(resourcesDirectory, 'app.asar.unpacked', binary), 'changed binary');
    await assert.rejects(verifyPackagedCdsAuthority({ resourcesDirectory, manifest }), rejected);
});

test('incremental assembly carries and verifies the CDS sidecar before issuing a receipt', async t => {
    const options = await fixture(t);
    await assembleDelta(options);
    const manifest = JSON.parse(await fs.readFile(path.join(options.outputResources, receipt), 'utf8'));
    assert.equal(manifest.buildId, 'next');
    await verifyPackagedCdsAuthority({ resourcesDirectory: options.outputResources, manifest });
    if (process.platform !== 'win32') {
        const stat = await fs.stat(path.join(options.outputResources, 'app.asar.unpacked', binary));
        assert.equal(stat.mode & 0o777, 0o755);
    }
});

test('incremental assembly that drops the CDS sidecar cannot publish a receipt', async t => {
    const options = await fixture(t);
    const incompleteWriter = {
        ...asar,
        async createPackageFromStreams(archive, entries) {
            await asar.createPackageFromStreams(archive, entries);
            await fs.unlink(path.join(archive + '.unpacked', sidecar));
        }
    };
    await assert.rejects(assembleDelta({ ...options, asar: incompleteWriter }), rejected);
    await assert.rejects(fs.stat(path.join(options.outputResources, receipt)), { code: 'ENOENT' });
});
