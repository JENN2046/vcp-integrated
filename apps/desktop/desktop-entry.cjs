'use strict';

const { app } = require('electron');
if (process.platform === 'linux' && require('node:path').basename(process.execPath) === 'vcp-integrated-r11' &&
    (process.env.VCPCHAT_REPAIR11 !== '1' || !process.env.VCPCHAT_APP_DATA_DIR)) {
    console.error('请从 R1.1 隔离版启动器打开应用。');
    process.exit(1);
}
const { recordFatal, exitFailedStartup } = require('./modules/bootstrap/startup-failure.cjs');

// Electron's default main-module load error dialog can keep the process alive.
try {
    require('./main.js');
} catch (error) {
    console.error('[Main] Failed to load the desktop:', error);
    recordFatal(error, 'desktop-entry');
    if (error.code === 'MAC_PROFILE_UNVERIFIED' && !process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID) {
        require('electron').dialog.showErrorBox('VCPChat 无法启动', error.message);
    }
    void exitFailedStartup(app);
}
