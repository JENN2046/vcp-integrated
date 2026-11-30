'use strict';

const shutdownError = () => Object.assign(Error('APPLICATION_SHUTTING_DOWN'), { code: 'APPLICATION_SHUTTING_DOWN' });

function createDesktopRuntimeLifecycle({ start, waitForHistory, onStartupError, onRuntimeRecovered, onShutdown }) {
    let runtime = null;
    let stopping = false;
    let closePromise, configurePromise, started, ready;
    let stopWaiting;
    const stoppingSignal = new Promise(resolve => { stopWaiting = resolve; });
    const assertStarting = () => { if (stopping) throw shutdownError(); };
    const report = error => {
        if (error.code !== 'APPLICATION_SHUTTING_DOWN') onStartupError?.(error);
    };
    function beginStartup(connection) {
        started = Promise.resolve().then(() => {
            assertStarting();
            return start({
                connection,
                isStopping: () => stopping,
                assertActive: assertStarting,
                publishRecoveredRuntime(instance) {
                    if (stopping) return;
                    runtime = instance;
                    try { onRuntimeRecovered?.(); } catch (error) { report(error); }
                },
                async waitForHistoryAuthority() {
                    assertStarting();
                    await Promise.race([waitForHistory(), stoppingSignal]);
                    assertStarting();
                },
            });
        });
        // Keep the raw result for explicit shutdown, even when never published.
        ready = started.then(instance => {
            if (stopping) return null;
            runtime = instance;
            return instance;
        });
        ready.catch(report);
        return ready;
    }
    beginStartup();

    function beginShutdown() {
        if (stopping) return;
        stopping = true;
        onShutdown?.();
        runtime?.beginShutdown?.();
        stopWaiting();
        runtime = null;
    }

    return {
        get ready() { return ready; },
        getRuntime: () => runtime,
        beginShutdown,
        configureConnection(connection) {
            if (stopping) return Promise.reject(shutdownError());
            if (configurePromise) return Promise.reject(Object.assign(Error('CORE_CONNECTION_BUSY'), { code: 'CORE_CONNECTION_BUSY' }));
            const operation = (async () => {
                // An initial startup failure must not permanently disable GUI recovery.
                await ready.catch(() => {});
                assertStarting();
                let result;
                if (runtime) {
                    result = await runtime.configureConnection(connection);
                } else {
                    const instance = await beginStartup(connection);
                    assertStarting();
                    result = await instance?.getSessionStatus?.();
                }
                assertStarting();
                try { onRuntimeRecovered?.(); } catch (error) { report(error); }
                return result;
            })();
            configurePromise = operation;
            return operation.finally(() => { if (configurePromise === operation) configurePromise = null; });
        },
        close() {
            beginShutdown();
            return closePromise ||= Promise.allSettled([started, configurePromise]).then(([result]) =>
                result.status === 'fulfilled' ? result.value?.close() : undefined);
        },
    };
}
module.exports = { createDesktopRuntimeLifecycle };
