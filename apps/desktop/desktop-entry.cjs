'use strict';

const { app } = require('electron');
if (require('./package.json').r3CloudNext || (process.platform === 'darwin' &&
    app.name === require('./modules/bootstrap/mac-cloud.cjs').productName)) {
    try {
        if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error();
        const cloud = require('./modules/bootstrap/mac-cloud.cjs');
        cloud.active = cloud.configure(app, require('./package.json').r3CloudNext);
    } catch {
        require('electron').dialog.showErrorBox('R3 Next 隔离 · 腾讯开发机', '无法核实本机隔离配置，请核对原安装包和专属目录。');
        app.exit(1);
        return;
    }
}
if (process.platform === 'linux' && require('node:path').basename(process.execPath) === 'vcp-cold-r3' &&
    (process.env.VCPCHAT_REPAIR11 !== '1' || !process.env.VCPCHAT_APP_DATA_DIR)) {
    console.error('请从 R3 持久隔离版启动器打开应用。');
    process.exit(1);
}
if (process.platform === 'linux' && process.env.VCPCHAT_REPAIR11 === '1') {
    app.setDesktopName('vcp-cold-r3.desktop');
}
// Use the packaged application's own safeStorage namespace before Core resumes.
// Do not start the normal desktop, enroll, or make any network requests.
if (process.env.VCPCHAT_R3_ISOLATED === '1' && process.env.VCPCHAT_R3_CHECK_IDENTITY === '1') {
    const root = process.env.VCPCHAT_APP_DATA_DIR;
    app.setPath('userData', root);
    app.whenReady().then(() => require('./modules/services/trustedConversation/isolatedEnrollment.cjs')
        .verifyStartupIdentity(root, process.env.VCPCHAT_CORE_REMOTE_ORIGIN, require('electron').safeStorage))
        .then(code => app.exit(code), () => app.exit(21));
    return;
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
