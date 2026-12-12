'use strict';

const { app } = require('electron');
const { recordFatal, exitFailedStartup } = require('./modules/bootstrap/startup-failure.cjs');

// Electron's default main-module load error dialog can keep the process alive.
try {
    require('./main.js');
} catch (error) {
    console.error('[Main] Failed to load the desktop:', error);
    recordFatal(error, 'desktop-entry');
    void exitFailedStartup(app);
}
