'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { readPackagedFile, verifyPackagedCdsAuthority } = require('../modules/bootstrap/packed-runtime');
const { resolveContainedPath, sha256Buffer } = require('../modules/bootstrap/runtime-closure');

async function assembleDelta({ baseResources, outputResources, deltaPath, asar = require('@electron/asar') }) {
    const closureName = 'vcp-runtime-closure.json';
    const base = path.resolve(baseResources);
    const output = path.resolve(outputResources);
    assert.notEqual(fs.realpathSync(base), fs.realpathSync(output));
    const outputArchive = path.join(output, 'app.asar');
    const outputClosure = path.join(output, closureName);
    assert.ok(!fs.existsSync(outputArchive) && !fs.existsSync(outputClosure), 'Use a fresh staging directory');

    const baseArchive = path.join(base, 'app.asar');
    const previous = JSON.parse(fs.readFileSync(path.join(base, closureName), 'utf8'));
    const delta = JSON.parse(fs.readFileSync(deltaPath, 'utf8'));
    assert.equal(previous.buildId, delta.base);
    assert.ok(typeof delta.target === 'string' && delta.target);
    await verifyPackagedCdsAuthority({ resourcesDirectory: base, manifest: previous });

    const read = (resourcesDirectory, relativePath) => {
        resolveContainedPath(resourcesDirectory, relativePath);
        return readPackagedFile({ resourcesDirectory, relativePath, asar });
    };
    function verifyInventory(directory, inventory) {
        for (const entry of inventory) {
            const bytes = read(directory, entry.path);
            assert.ok(bytes, `Missing closure entry: ${entry.path}`);
            assert.equal(bytes.length, entry.size, entry.path);
            assert.equal(sha256Buffer(bytes), entry.sha256, entry.path);
        }
    }
    verifyInventory(base, previous.files);

    const overrides = new Map(delta.files.map(entry => [entry.path, entry]));
    assert.equal(overrides.size, delta.files.length);
    const sidecar = previous.rustRuntime + '.authority.json';
    assert.ok(!overrides.has(previous.rustRuntime) && !overrides.has(sidecar),
        'A CDS runtime change requires a full package');
    const replacement = relative => resolveContainedPath(path.join(path.dirname(deltaPath), 'overrides'), relative);
    for (const input of delta.preloadInputs) {
        const bytes = overrides.has(input.file) ? fs.readFileSync(replacement(input.file)) : read(base, input.file);
        assert.ok(bytes, input.file);
        assert.equal(sha256Buffer(bytes), input.sha256, input.file);
    }

    const portable = name => name.slice(1).replaceAll('\\', '/');
    const names = asar.listPackage(baseArchive).map(portable);
    for (const relative of overrides.keys()) assert.ok(names.includes(relative), relative);
    const headerSize = 8 + asar.getRawHeader(baseArchive).headerSize;
    const entries = names.map(relative => {
        const original = asar.statFile(baseArchive, path.normalize(relative), false);
        const change = overrides.get(relative);
        if (original.files) {
            assert.ok(!change, relative);
            return { path: relative, type: 'directory', unpacked: original.unpacked };
        }
        assert.equal(original.link, undefined, relative);
        const file = change ? replacement(relative) : original.unpacked
            ? resolveContainedPath(baseArchive + '.unpacked', relative) : null;
        if (change) {
            assert.equal(sha256Buffer(fs.readFileSync(file)), change.next, relative);
            if (change.previous) assert.equal(sha256Buffer(read(base, relative)), change.previous, relative);
        }
        const size = change ? fs.statSync(file).size : original.size;
        const start = headerSize + Number(original.offset);
        return {
            path: relative, type: 'file', unpacked: original.unpacked,
            stat: { size, mode: file && original.unpacked ? fs.statSync(resolveContainedPath(baseArchive + '.unpacked', relative)).mode
                : original.executable ? 0o755 : 0o644 },
            streamGenerator: () => file ? fs.createReadStream(file)
                : size ? fs.createReadStream(baseArchive, { start, end: start + size - 1 }) : Readable.from([])
        };
    });
    await asar.createPackageFromStreams(outputArchive, entries);
    assert.deepEqual(asar.listPackage(outputArchive).map(portable).sort(), names.sort());
    // A recovered baseline can ship this required sidecar outside the old ASAR index.
    if (!names.includes(sidecar)) {
        const destination = resolveContainedPath(outputArchive + '.unpacked', sidecar);
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.copyFileSync(resolveContainedPath(baseArchive + '.unpacked', sidecar), destination);
    }
    const inventory = new Map(previous.files.map(entry => [entry.path, entry]));
    for (const entry of entries.filter(item => item.type === 'file')) {
        const relative = entry.path;
        const normalized = path.normalize(relative);
        const old = asar.statFile(baseArchive, normalized, false);
        const next = asar.statFile(outputArchive, normalized, false);
        assert.equal(Boolean(next.unpacked), Boolean(old.unpacked), relative);
        const change = overrides.get(relative);
        if (change) {
            const bytes = asar.extractFile(outputArchive, normalized);
            assert.equal(sha256Buffer(bytes), change.next, relative);
            inventory.set(relative, { path: relative, size: bytes.length, sha256: change.next });
        } else if (old.unpacked && relative !== previous.rustRuntime && relative !== sidecar) {
            assert.equal(sha256Buffer(asar.extractFile(outputArchive, normalized)),
                sha256Buffer(asar.extractFile(baseArchive, normalized)), relative);
        } else if (!old.unpacked) {
            assert.equal(next.size, old.size, relative);
            assert.equal(next.integrity.hash, old.integrity.hash, relative);
        }
    }
    const manifest = {
        ...previous, buildId: delta.target, generatedAt: new Date().toISOString(), files: [...inventory.values()]
    };
    await verifyPackagedCdsAuthority({ resourcesDirectory: output, manifest });
    verifyInventory(output, manifest.files);
    if (process.platform !== 'win32') {
        // ASAR's streaming writer does not preserve mode bits on unpacked files.
        for (const entry of entries.filter(item => item.type === 'file' && item.unpacked)) {
            fs.chmodSync(resolveContainedPath(outputArchive + '.unpacked', entry.path), entry.stat.mode & 0o777);
        }
    }

    fs.writeFileSync(outputClosure, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    return { buildId: manifest.buildId, entries: entries.length, verifiedFiles: manifest.files.length };
}

if (require.main === module) {
    const [baseResources, outputResources, deltaPath] = process.argv.slice(2);
    assembleDelta({ baseResources, outputResources, deltaPath }).then(
        result => console.log(JSON.stringify(result)),
        error => { console.error(error); process.exitCode = 1; }
    );
}

module.exports = { assembleDelta };
