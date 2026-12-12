'use strict';

function waitForExit(child, timeoutMs) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
    return new Promise(resolve => {
        const settle = exited => {
            clearTimeout(timer);
            child.off('exit', onExit);
            resolve(exited);
        };
        const onExit = () => settle(true);
        const timer = setTimeout(() => settle(false), timeoutMs);
        child.once('exit', onExit);
    });
}

// Use the spawn handle throughout. "killed" only means a signal was sent.
// Windows implements ChildProcess.kill using TerminateProcess, so the
// service-specific shutdown protocol is its opportunity to stop gracefully.
async function stopOwnedChild(child, { graceMs = 0, signalWaitMs = 2000 } = {}) {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (graceMs && await waitForExit(child, graceMs)) return;

    if (!child.killed) child.kill('SIGTERM');
    if (await waitForExit(child, signalWaitMs)) return;

    child.kill('SIGKILL');
    if (!await waitForExit(child, signalWaitMs)) {
        throw Error(`Exit not confirmed for owned child PID ${child.pid}`);
    }
}

module.exports = { stopOwnedChild };
