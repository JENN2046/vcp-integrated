#!/usr/bin/env node

import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { createOperationId, readReadyRecord, removeReadyRecord } = require('../modules/bootstrap/launch-protocol');
const { resolveCommandInvocation } = require('../modules/bootstrap/command-invocation');
const { verifyPackagedRuntime, verifyPackagedCdsAuthority } = require('../modules/bootstrap/packed-runtime');

function findPackagedExecutable(distRoot, platform = process.platform, executableName = 'vcp-chat-desktop') {
    const entries = fs.existsSync(distRoot)
        ? fs.readdirSync(distRoot, { recursive: true, withFileTypes: true })
        : [];
    const files = entries.filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
    if (platform === 'darwin') return files.find(file => {
        const portable = file.replaceAll('\\', '/');
        return /\.app\/Contents\/MacOS\//.test(portable) && !/\/Frameworks\//.test(portable);
    }) || null;
    if (platform === 'win32') {
        const executables = files.filter(file => /^win.*-unpacked$/i.test(path.basename(path.dirname(file)))
            && /\.exe$/i.test(file) && !/^chrome_crashpad_handler\.exe$/i.test(path.basename(file)));
        return executables.find(file => path.basename(file).toLowerCase() === executableName.toLowerCase() + '.exe')
            || (executables.length === 1 ? executables[0] : null);
    }
    const electronSupportFiles = new Set(['chrome-sandbox', 'chrome_crashpad_handler', 'version']);
    return files.find(file => path.basename(path.dirname(file)) === 'linux-unpacked' &&
        !path.extname(file) && !electronSupportFiles.has(path.basename(file))) || null;
}

async function waitForReady({ stateRoot, operationId, child, timeoutMs = 60_000 }) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const { record } = readReadyRecord({ stateRoot, operationId });
        if (record?.operationId === operationId && record.pid === child.pid && record.checks?.renderer === 'ready') return record;
        if (child.exitCode !== null) throw new Error(`Packaged app exited before ready (${child.exitCode}).`);
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('Packaged app ready timeout.');
}

function terminateProcessTree(child) {
    if (!child || child.exitCode !== null) return;
    try {
        if (process.platform === 'win32' && child.pid) {
            spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { timeout: 10000, windowsHide: true, stdio: 'ignore' });
        } else if (child.pid) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        } else child.kill('SIGKILL');
    } catch { /* best effort */ }
}

export async function run(argv = process.argv.slice(2), io = process) {
    const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    const shouldBuild = argv.includes('--build');
    const distIndex = argv.indexOf('--dist');
    const distRoot = path.resolve(distIndex >= 0 ? argv[distIndex + 1] : path.join(projectRoot, 'dist'));
    if (shouldBuild) {
        const invocation = resolveCommandInvocation(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'pack']);
        const result = spawnSync(invocation.command, invocation.args, {
            cwd: projectRoot,
            stdio: 'inherit',
            windowsHide: true,
        });
        if (result.status !== 0) return result.status || 1;
    }
    const executable = findPackagedExecutable(distRoot);
    if (!executable) throw new Error(`未在 ${distRoot} 找到 unpacked application executable。`);
    const resourcesDirectory = process.platform === 'darwin'
        ? path.resolve(executable, '..', '..', 'Resources')
        : path.join(path.dirname(executable), 'resources');
    const manifestPath = path.join(resourcesDirectory, 'vcp-runtime-closure.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    await verifyPackagedCdsAuthority({ resourcesDirectory, manifest });
    const closure = verifyPackagedRuntime({ resourcesDirectory, manifest });
    if (!closure.ok) throw new Error(`Packaged runtime closure failed: ${JSON.stringify(closure.failures.slice(0, 10))}`);

    const macApp = process.platform === 'darwin' && path.resolve(executable, '../../..');
    const signed = () => spawnSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', macApp],
        { stdio: 'ignore', timeout: 30000 }).status === 0;
    const verifySeal = macApp && signed();
    if (argv.includes('--require-mac-signature') && !verifySeal) {
        throw new Error('An intact signed Mac app is required for this check.');
    }

    const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vcpchat-packed-smoke-'));
    const stateRoot = path.join(isolatedRoot, 'state');
    const appDataRoot = path.join(isolatedRoot, 'app-data');
    fs.mkdirSync(stateRoot, { recursive: true });
    fs.mkdirSync(appDataRoot, { recursive: true });
    const operationId = createOperationId('packed');
    const env = {
        ...process.env,
        PATH: process.platform === 'win32'
            ? [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), process.env.SystemRoot || 'C:\\Windows'].join(path.delimiter)
            : '/usr/bin:/bin',
        VCPCHAT_STATE_DIR: stateRoot,
        VCPCHAT_APP_DATA_DIR: appDataRoot,
        VCPCHAT_BOOTSTRAP_OPERATION_ID: operationId,
        VCPCHAT_BUILD_ID: manifest.buildId || '',
    };
    if (process.platform === 'linux') {
        // Exercise the packaged default without touching the invoking user's profile.
        env.XDG_CONFIG_HOME = appDataRoot;
        delete env.VCPCHAT_APP_DATA_DIR;
    }
    const logPath = process.env.VCPCHAT_PACKED_SMOKE_LOG;
    const log = logPath ? fs.openSync(logPath, 'w') : null;
    const child = spawn(executable, ['--allow-multiple-instances'], {
        cwd: path.dirname(executable),
        env,
        stdio: log === null ? 'ignore' : ['ignore', log, log],
        windowsHide: true,
        detached: process.platform !== 'win32',
    });
    if (log !== null) fs.closeSync(log);
    try {
        await waitForReady({ stateRoot, operationId, child });
        if (macApp) {
            const cache = 'loudness_cache.db';
            const info = fs.lstatSync(path.join(appDataRoot, cache), { throwIfNoEntry: false });
            if (!info?.isFile() || !info.size || fs.readdirSync(path.dirname(executable))
                .some(name => name === cache || name.startsWith(cache + '-'))) {
                throw new Error('The Mac audio cache must live in the isolated Profile, outside the app.');
            }
            if (verifySeal && !signed()) throw new Error('Mac signature failed after launch.');
            io.stdout.write(`Mac audio cache in Profile. Signature check: ${verifySeal ? 'passed before and after launch' : 'unsigned build, not verified'}\n`);
        }
        io.stdout.write(`Packaged runtime smoke passed: ${executable}\n`);
        return 0;
    } finally {
        terminateProcessTree(child);
        removeReadyRecord({ stateRoot, operationId });
        fs.rmSync(isolatedRoot, { recursive: true, force: true, maxRetries: 5 });
    }
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
    run().then(code => { process.exitCode = code; }).catch(error => {
        process.stderr.write(`${error.stack || error.message}\n`);
        process.exitCode = 1;
    });
}

export { findPackagedExecutable, waitForReady };
