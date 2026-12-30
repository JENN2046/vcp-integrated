'use strict';

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const root = path.resolve(__dirname, '../..');
app.setAppPath(root);
const { STARTUP_TEST_MODE: mode, STARTUP_TEST_NODE: node, STARTUP_TEST_JOURNAL: journal } = process.env;
if (mode) {
    const modules = path.join(root, 'modules');
    const authority = require(path.join(modules, 'services/chatDataService/authorityControl'));
    // Inject at the native executable boundary. The actual CDS lifecycle
    // still launches the child, times out, closes and waits for that PID.
    authority.verifyAuthorityBinary = async binary => {
        if (mode !== 'cds-failure' || binary !== 'vcp_chat_data_service') return;
        // Exercise teardown with an audio listener to release. CDS can fail
        // before its sibling gets scheduled; a spawn is not a listen receipt.
        // Wait before CDS starts so its own startup timeout is unchanged.
        const deadline = Date.now() + 5000;
        while (true) {
            const rows = await fs.promises.readFile(journal, 'utf8').catch(error => {
                if (error.code !== 'ENOENT') throw error;
                return '';
            });
            if (rows.split('\n').slice(0, -1).some(row => JSON.parse(row).kind === 'audio')) return;
            if (Date.now() >= deadline) throw Error('Audio fixture did not acquire its listening socket before CDS failure');
            await delay(20);
        }
    };
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = (file, args, options) => {
        if (path.basename(file).startsWith('audio_server')) {
            return spawn(node, [path.join(__dirname, 'startup-sidecar-fixture.cjs'), 'audio', 'normal', journal], options);
        }
        if (path.basename(file).startsWith('vcp_chat_data_service')) {
            if (args.includes('--history-authority-probe')) throw Error('Fixture disabled-authority path was not patched');
            return spawn(node, [path.join(__dirname, 'startup-sidecar-fixture.cjs'), 'cds', mode, journal], options);
        }
        return spawn(file, args, options);
    };
    const existsOnDisk = fs.existsSync;
    fs.existsSync = file => file === 'vcp_chat_data_service' || existsOnDisk(file);
    const fetch = globalThis.fetch;
    globalThis.fetch = (url, ...args) => {
        if (url === 'http://127.0.0.1:63789/shutdown') return Promise.resolve(new Response(null, { status: 204 }));
        return fetch(url, ...args);
    };
    const extraFs = require(path.join(root, 'node_modules/fs-extra'));
    const exists = extraFs.existsSync;
    extraFs.existsSync = file => /(?:audio_server|vcp_chat_data_service)(?:\.exe)?$/.test(String(file)) || exists(file);

    const cds = require(path.join(modules, 'services/chatDataService'));
    const Facade = cds.ChatDataServiceFacade;
    cds.ChatDataServiceFacade = class extends Facade {
        constructor(options) {
            super({ ...options, binaryPath: 'vcp_chat_data_service', startupTimeoutMs: 1200 });
        }
    };
    require(path.join(modules, 'services/chatDataService/lifecycle')).verifyStoppedHistoryAuthority = async () => {
        if (mode !== 'window-failure') return;
        // The window failure is meant to occur after audio owns a port.
        // Windows can reach createWindow before the fixture Node has started.
        const deadline = Date.now() + 5000;
        while (!existsOnDisk(journal)) {
            if (Date.now() >= deadline) throw Error('Audio fixture did not acquire its listening socket');
            await delay(20);
        }
    };

    if (mode === 'quit-during-startup') {
        app.on('browser-window-created', (_event, window) => {
            window.webContents.once('dom-ready', () => {
                if (!window.webContents.getURL().endsWith('/main.html')) return;
                const gate = require(path.join(modules, 'services/quitAdmission.cjs'));
                // A renderer operation is already admitted when quit arrives.
                void gate.run(async () => {
                    await delay(750);
                    console.info('fixture startup operation completed');
                });
                app.quit();
            });
        });
    }
    if (mode === 'restart') {
        const browser = require(path.join(modules, 'ipc/browserHandlers'));
        const attach = browser.attachToWindow;
        browser.attachToWindow = (window, ...args) => {
            attach(window, ...args);
            const show = window.show.bind(window);
            let firstShow = true;
            window.show = () => {
                if (firstShow) {
                    firstShow = false;
                    return;
                }
                show();
            };
        };
    }
    if (mode === 'window-failure') {
        require(path.join(modules, 'ipc/browserHandlers')).attachToWindow = () => {
            throw Error('injected window construction failure');
        };
    }
    if (mode === 'cleanup-failure') {
        const chart = require(path.join(modules, 'ipc/chartHandlers'));
        const stop = chart.shutdown;
        chart.shutdown = async () => {
            console.error('fixture chart cleanup called');
            app.quit();
            app.quit();
            await stop();
            throw Error('injected cleanup failure');
        };
    }
}

require(path.join(root, 'desktop-entry.cjs'));

// Exercise the real normal quit guard following the same external Ready
// record used by the launcher. Failure cases must exit on their own.
if (!mode || mode === 'restart') {
    const wait = async () => {
        const ready = path.join(process.env.VCPCHAT_STATE_DIR, `ready-${process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID}.json`);
        while (!fs.existsSync(ready)) await delay(50);
        await delay(100);
        app.quit();
    };
    void wait();
}
