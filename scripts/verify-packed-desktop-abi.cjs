'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

async function run(archive) {
    assert.ok(archive && process.versions.electron, 'Run with the packaged Electron runtime in Node mode');
    const root = path.resolve(archive);
    const load = name => require(path.join(root, 'node_modules', name));

    const sqlite = new (load('better-sqlite3'))(':memory:');
    try {
        assert.equal(sqlite.prepare('SELECT 42 AS answer').get().answer, 42);
    } finally {
        sqlite.close();
    }

    const sharp = load('sharp');
    const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#123456' } }).png().toBuffer();
    assert.equal((await sharp(png).metadata()).height, 2);

    const hnsw = new (load('hnswlib-node').HierarchicalNSW)('l2', 2);
    hnsw.initIndex(2);
    hnsw.addPoint([1, 1], 1);
    assert.deepEqual(hnsw.searchKnn([1, 1], 1).neighbors, [1]);

    const win = process.platform === 'win32';
    const shell = win ? path.join(process.env.SystemRoot, 'System32', 'cmd.exe') : '/bin/sh';
    const marker = 'PACKED_ABI_PTY_42';
    const pty = load('node-pty').spawn(shell, win ? ['/d', '/c', 'echo ' + marker] : ['-c', 'printf ' + marker], {
        cwd: require('node:os').tmpdir(), env: process.env
    });
    let output = '';
    pty.onData(chunk => { output += chunk; });
    await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            pty.kill();
            reject(new Error('Packaged PTY timed out'));
        }, 15000);
        pty.onExit(({ exitCode }) => {
            clearTimeout(timeout);
            if (exitCode === 0) resolve();
            else reject(new Error('Packaged PTY exited with ' + exitCode));
        });
    });
    assert.ok(output.includes(marker), 'Packaged PTY must return the marker');
    console.log(JSON.stringify({
        platform: process.platform, arch: process.arch, electron: process.versions.electron,
        abi: process.versions.modules, modules: ['better-sqlite3', 'sharp', 'hnswlib-node', 'node-pty']
    }));
}

run(process.argv[2]).then(
    () => process.exit(0),
    error => { console.error(error); process.exit(1); }
);
