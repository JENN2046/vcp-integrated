'use strict';

// Run from the installed Electron's Node mode, with no system Node dependency.
// LaunchServices owns both GUI launches. A live/unknown instance is never killed.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { acquireUpdateLock, checkPromotedVersion } = require('./update-manager');
const { createOperationId, readReadyRecord, writeJsonAtomic } = require('./launch-protocol');
const { profileProof } = require('./mac-profile.cjs');
const { verifyApp } = require('./mac-update.cjs');

function alive(pid) {
    try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

function safeToExchange(profile) {
    return !fs.lstatSync(path.join(profile, 'SingletonLock'), { throwIfNoEntry: false });
}

function exchange(first, second, helperRoot) {
    execFileSync(path.join(helperRoot, 'Contents/Helpers/vcp-bundle-swap'), [first, second], { timeout: 10000 });
}

function keychainPending(stateRoot, operationId, buildId) {
    try {
        const file = path.join(stateRoot, 'keychain-' + operationId + '.json');
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 512) return false;
        const marker = JSON.parse(fs.readFileSync(file, 'utf8'));
        return marker.operationId === operationId && marker.buildId === buildId &&
            Number.isSafeInteger(marker.pid) && marker.pid > 1 && alive(marker.pid);
    } catch { return false; }
}

async function launch(plan, buildId, upgrading) {
    const operationId = createOperationId(upgrading ? 'mac-upgrade' : 'mac-restore');
    const env = {
        VCPCHAT_APP_DATA_DIR: plan.profile,
        VCPCHAT_UPDATE_PROFILE_PROOF: plan.proof,
        VCPCHAT_STATE_DIR: plan.stateRoot,
        VCPCHAT_BOOTSTRAP_OPERATION_ID: operationId,
        VCPCHAT_BUILD_ID: buildId,
        ...(plan.test ? { VCPCHAT_E2E_TEST: '1' } : {})
    };
    const args = Object.entries(env).flatMap(([name, value]) => ['--env', name + '=' + value]);
    const child = spawn('/usr/bin/open', ['-n', '-W', ...args, plan.installed], {
        stdio: 'ignore', env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' }
    });
    child.unref();
    let ended = false;
    child.once('error', () => { ended = true; });
    child.once('exit', () => { ended = true; });
    // The OS can block the main thread during authentication. Let the user
    // answer the original prompt, without relaunching or swapping a live app.
    let deadline = Date.now() + 75000;
    let waiting = false;
    while (!ended && Date.now() < deadline) {
        const { record } = readReadyRecord({ stateRoot: plan.stateRoot, operationId });
        if (record?.operationId === operationId && record.buildId === buildId &&
            record.checks?.renderer === 'ready' && record.checks?.macUpdate === 'ready' &&
            Number.isInteger(record.pid) && record.pid > 0 && alive(record.pid)) {
            await delay(1200);
            if (!ended && alive(record.pid)) return { ok: true, pid: record.pid, operationId };
        }
        const pending = keychainPending(plan.stateRoot, operationId, buildId);
        if (pending !== waiting) {
            waiting = pending;
            try {
                writeJsonAtomic(path.join(plan.temp, 'progress.json'), {
                    operationId, buildId, stage: pending ? 'keychain-access' : 'starting'
                });
            } catch { /* Progress is optional. Only the ready record proves startup. */ }
        }
        if (pending) deadline = Date.now() + 75000;
        await delay(pending ? 1000 : 200);
    }
    if (!ended || !safeToExchange(plan.profile)) {
        throw Object.assign(new Error('Application exit is unconfirmed'), { code: 'MAC_UPDATE_UNKNOWN' });
    }
    return { ok: false, code: 'MAC_UPDATE_EXIT_BEFORE_READY' };
}

async function promote(plan, { swap = exchange, open = launch, vacant = safeToExchange } = {}) {
    if (!vacant(plan.profile)) throw new Error('MAC_PROFILE_BUSY');
    swap(plan.installed, plan.candidate, plan.installed);
    return checkPromotedVersion({ current: plan.next, previous: plan.current },
        () => open(plan, plan.next, true),
        async error => {
            if (error.code !== 'MAC_UPDATE_EXIT_BEFORE_READY' || !vacant(plan.profile)) return;
            swap(plan.installed, plan.candidate, plan.candidate);
            return open(plan, plan.current, false);
        });
}

async function runWorker(plan) {
    const receipt = path.join(plan.temp, 'result.json');
    const result = { current: plan.current, next: plan.next };
    let lock;
    try {
        const end = Date.now() + 45000;
        while (alive(plan.parent) && Date.now() < end) await delay(250);
        if (alive(plan.parent)) throw new Error('Parent still running');
        lock = acquireUpdateLock(plan.stateRoot);
        for (const [dir, expected] of [[plan.installed, plan.current], [plan.candidate, plan.next]]) {
            if (await verifyApp(dir, plan.expectedId, process.arch) !== expected) throw new Error('Build changed');
        }
        if (profileProof(plan.profile) !== plan.proof) throw new Error('Profile changed');
        const promoted = await promote(plan);
        result.health = promoted.health;
    } catch (error) {
        result.error = error.code || 'MAC_UPDATE_FAILED';
        if (error.rollback) result.rollback = error.rollback;
        process.exitCode = 1;
    } finally {
        lock?.release();
        writeJsonAtomic(receipt, result);
        try { fs.unlinkSync(path.join(plan.temp, 'progress.json')); } catch { /* Optional. */ }
    }
}

if (require.main === module) runWorker(JSON.parse(process.argv[2]));
module.exports = { promote, runWorker, launch, keychainPending };
