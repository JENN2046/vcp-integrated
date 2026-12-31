'use strict';

const {readFile} = require('node:fs/promises');
const path = require('node:path');
const {RUNTIME_CLOSURE_SCHEMA_VERSION} = require('./runtime-closure');

// Display only. Neither the process environment nor the display string is
// evidence for the updater, and an unavailable manifest must not block startup.
async function configureBuildAbout(app, runtime = process) {
    if (!app.isPackaged) return;
    try {
        const manifest = JSON.parse(await readFile(
            path.join(runtime.resourcesPath, 'vcp-runtime-closure.json'), 'utf8'));
        if (manifest?.schemaVersion !== RUNTIME_CLOSURE_SCHEMA_VERSION ||
            manifest.platform !== runtime.platform || manifest.arch !== runtime.arch ||
            manifest.appVersion !== app.getVersion() ||
            typeof manifest.buildId !== 'string' || !/^[0-9a-f]{40}$/.test(manifest.buildId)) return;
        const shortId = manifest.buildId.slice(0, 12);
        // Electron uses the separate build field only on macOS.
        app.setAboutPanelOptions(runtime.platform === 'darwin'
            ? {version: shortId}
            : {applicationVersion: manifest.appVersion + ' · ' + shortId});
        return shortId;
    } catch {
        // Keep Electron's native version display on unsupported or incomplete builds.
    }
}

module.exports = {configureBuildAbout};
