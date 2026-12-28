'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

function getTarget() {
    const targets = {
        'win32:x64': { triple: 'x86_64-pc-windows-msvc', extension: '.exe', legacy: ['CodeSearcher.exe'] },
        'win32:arm64': { triple: 'aarch64-pc-windows-msvc', extension: '.exe', legacy: [] },
        'linux:x64': { triple: 'x86_64-unknown-linux-gnu', extension: '', legacy: ['CodeSearcher-linux-x64-musl'] },
        'linux:arm64': { triple: 'aarch64-unknown-linux-musl', extension: '', legacy: ['CodeSearcher-linux-arm64'] },
        'darwin:x64': { triple: 'x86_64-apple-darwin', extension: '', legacy: [] },
        'darwin:arm64': { triple: 'aarch64-apple-darwin', extension: '', legacy: [] }
    };
    return targets[`${process.platform}:${process.arch}`] || null;
}

function getCandidates(target) {
    const binaryName = `CodeSearcher${target.extension}`;
    return [
        path.join(__dirname, `CodeSearcher-${target.triple}${target.extension}`),
        ...target.legacy.map(name => path.join(__dirname, name)),
        path.join(__dirname, 'src', 'target', target.triple, 'release', binaryName),
        path.join(__dirname, 'src', 'target', 'release', binaryName),
        path.join(__dirname, 'src', 'target', target.triple, 'debug', binaryName),
        path.join(__dirname, 'src', 'target', 'debug', binaryName)
    ];
}

function findExecutable() {
    const target = getTarget();
    if (!target) {
        throw new Error(`CodeSearcher does not support platform ${process.platform}/${process.arch}`);
    }

    const candidates = getCandidates(target);
    for (const candidate of candidates) {
        try {
            fs.accessSync(candidate, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
            return candidate;
        } catch (_) {
            // Try the next platform-compatible artifact.
        }
    }

    throw new Error(
        `CodeSearcher executable for ${process.platform}/${process.arch} (${target.triple}) was not found or is not executable. ` +
        `Run "npm run build:code-searcher" locally or provide one of: ${candidates.join(', ')}`
    );
}

function killChild(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
        child.kill('SIGTERM');
    } catch (_) {
        // The process already exited.
    }
}

function main() {
    let executable;
    try {
        executable = findExecutable();
    } catch (error) {
        process.stderr.write(`[CodeSearcher bridge] ${error.message}\n`);
        process.exitCode = 1;
        return;
    }

    const child = spawn(executable, [], {
        cwd: path.resolve(__dirname, '..', '..'),
        env: process.env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
    });

    process.stdin.pipe(child.stdin);
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);

    child.on('error', error => {
        process.stderr.write(`[CodeSearcher bridge] Failed to start ${executable}: ${error.message}\n`);
        process.exitCode = 1;
    });
    child.on('exit', (code, signal) => {
        if (signal) {
            process.stderr.write(`[CodeSearcher bridge] Native process terminated by ${signal}\n`);
            process.exitCode = 1;
        } else {
            process.exitCode = code ?? 1;
        }
    });

    process.once('SIGINT', () => killChild(child));
    process.once('SIGTERM', () => killChild(child));
}

// The native binary also supports arbitrary external paths. For an owner
// turn only the host's project binding determines which tree it may search.
function ownerPath(root, value) {
    if (value == null || value === '' || value === '.' || value === './') return '';
    if (typeof value !== 'string' || value.trim() !== value || /[\x00-\x1f]/.test(value) ||
        value.split(/[\\/]/).includes('..')) throw Error('Invalid search path');
    const relative = path.isAbsolute(value) ? path.relative(root, value) : value;
    const parts = relative.split(/[\\/]/).filter(p => p && p !== '.');
    if (path.isAbsolute(relative) || parts.some(p => p.startsWith('.') || p.includes(':') || p.trim() !== p))
        throw Error('Invalid search path');
    return parts.join('/');
}

async function searchSnapshot(binding) {
    const { root, version, directories } = JSON.parse(binding);
    const { snapshot } = require('../../modules/commitments/nativeWork');
    const { withSnapshot } = require('../ProjectForge/tests.cjs');
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const args = JSON.parse(Buffer.concat(chunks));
    const relative = ownerPath(root, args.search_path);
    const state = snapshot(root);
    if (state.version !== version || state.directories !== directories) throw Error('Source changed');
    return withSnapshot(root, state, async dir => {
        // Rust locates its display root via .git/package.json/Cargo.toml.
        // Stop ancestor probing at the snapshot even for an empty project.
        fs.mkdirSync(path.join(dir, '.git'));
        const target = path.join(dir, relative);
        if (!fs.existsSync(target)) throw Error('Search path not found');
        // Both cwd and the explicit absolute search root point into the
        // private snapshot. Neither Rust's parent detection nor a default
        // path can fall back to the Core directory.
        const run = require('node:util').promisify(require('node:child_process').execFile);
        const job = run(findExecutable(), [], {
            cwd: dir, env: { LANG: 'C.UTF-8' }, windowsHide: true, maxBuffer: 32 * 1024 * 1024
        });
        job.child.stdin.on('error', () => {}).end(JSON.stringify({ ...args, search_path: target }));
        const abort = () => killChild(job.child);
        process.once('SIGTERM', abort);
        process.once('SIGINT', abort);
        try {
            const { stdout } = await job;
            const current = snapshot(root);
            if (current.version !== version || current.directories !== directories) throw Error('Source changed');
            return stdout.replaceAll(dir, '.');
        } finally {
            process.off('SIGTERM', abort);
            process.off('SIGINT', abort);
        }
    });
}

module.exports = { ownerPath, findExecutable };
if (require.main === module) {
    if (!Object.hasOwn(process.env, 'VCP_CODE_SEARCH_SNAPSHOT')) main();
    else searchSnapshot(process.env.VCP_CODE_SEARCH_SNAPSHOT).then(
        output => process.stdout.write(output),
        () => process.stdout.write(JSON.stringify({ status: 'error', error: '本人独立工程无法读取或已变更，请核对相对路径和最新版本。' }))
    );
}
