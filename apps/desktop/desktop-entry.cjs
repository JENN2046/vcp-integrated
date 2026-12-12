'use strict';

const { app } = require('electron');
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
