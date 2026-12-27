'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const SettingsManager = require('../modules/utils/appSettingsManager');

test('settings IPC omits the native WS key across load, save, conflict and external update without changing durable ownership', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'connection-settings-public-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'settings.json');
    const manager = new SettingsManager(file);
    const originalKey = 'synthetic-original-WS-key';
    const nextKey = 'synthetic-updated-WS-key';
    await fs.writeFile(file, JSON.stringify({ ...manager.defaultSettings, vcpLogKey: originalKey }));
    manager.startExternalWatcher = () => {};
    const handlers = new Map(), sent = [];
    let refreshes = 0, applies = 0;
    const ipcMain = { handle: (name, fn) => handlers.set(name, fn), on() {} };
    const webContents = { isDestroyed: () => false, send: (channel, payload) => sent.push({ channel, payload }) };
    const mainWindow = { webContents, isDestroyed: () => false };
    let currentWindow = null;
    const oldLoad = Module._load;
    const target = require.resolve('../modules/ipc/settingsHandlers');
    delete require.cache[target];
    Module._load = function(request, parent, ...rest) {
        if (request === 'electron') return { ipcMain, nativeTheme: {} };
        if (parent?.filename === target && request === './themeHandlers') return {};
        return oldLoad.call(this, request, parent, ...rest);
    };
    let initialize;
    try { ({ initialize } = require(target)); }
    finally { Module._load = oldLoad; delete require.cache[target]; }
    initialize({ SETTINGS_FILE: file, USER_AVATAR_FILE: path.join(dir, 'avatar.png'), AGENT_DIR: path.join(dir, 'Agents'),
        settingsManager: manager, mainWindow: null, getMainWindow: () => currentWindow, projectRoot: path.resolve(__dirname, '..'),
        nativeConnections: { noteSettingsSaved() {}, async refreshStatus() { refreshes++; }, async apply() { applies++; } } });
    const call = (name, payload) => handlers.get(name)({}, payload);
    const assertPublic = value => {
        assert.equal(Object.hasOwn(value, 'vcpLogKey'), false);
        const encoded = JSON.stringify(value);
        assert(!encoded.includes(originalKey));
        assert(!encoded.includes(nextKey));
    };
    const loaded = await call('load-settings');
    assertPublic(loaded);
    assert.equal(loaded.__vcpSettingsRevision, manager.getRevision(await manager.readSettings()));
    assert.equal((await manager.readSettings()).vcpLogKey, originalKey);

    const saved = await call('save-settings', { expectedRevision: loaded.__vcpSettingsRevision,
        operationId: 'ordinary-save', __vcpSettingsPatch: { userName: 'Synthetic connection test' } });
    assert.equal(saved.success, true);
    assertPublic(saved.settings);
    assert.equal((await manager.readSettings()).vcpLogKey, originalKey, 'unrelated save preserves main-owned key');
    assert.equal(saved.currentRevision, manager.getRevision(await manager.readSettings()));

    const conflict = await call('save-settings', { expectedRevision: loaded.__vcpSettingsRevision,
        operationId: 'stale-save', __vcpSettingsPatch: { userName: 'Must not win' } });
    assert.equal(conflict.status, 'conflict');
    assertPublic(conflict.settings);
    assert.equal(conflict.currentRevision, saved.currentRevision);
    assert.equal((await manager.readSettings()).userName, 'Synthetic connection test');

    const updated = await call('save-settings', { expectedRevision: saved.currentRevision,
        operationId: 'explicit-key-update', __vcpSettingsPatch: { vcpLogKey: nextKey } });
    assert.equal(updated.success, true);
    assertPublic(updated.settings);
    assert.equal((await manager.readSettings()).vcpLogKey, nextKey);

    const durable = await manager.readSettings();
    const external = { settings: durable, revision: manager.getRevision(durable) };
    assert.doesNotThrow(() => manager.emit('settings-external-updated', external));
    assert.equal(sent.length, 0, 'no window exists during early initialization');
    currentWindow = mainWindow;
    manager.emit('settings-external-updated', external);
    const notification = sent.find(value => value.channel === 'settings-external-updated');
    assert(notification);
    assertPublic(notification.payload.settings);
    assert.equal(notification.payload.revision, external.revision);
    assert.equal(external.settings.vcpLogKey, nextKey, 'main-process event remains intact');
    const replacementEvents = [];
    currentWindow = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (channel, payload) => replacementEvents.push({ channel, payload }) } };
    manager.emit('settings-external-updated', external);
    assert.equal(sent.length, 1, 'replaced window receives no new event');
    assert.equal(replacementEvents.length, 1);
    assertPublic(replacementEvents[0].payload.settings);

    const avatar = await call('save-avatar-color', { type: 'user', color: '#123456' });
    assert.equal(avatar.success, true);
    assertPublic(avatar.settings);
    await new Promise(resolve => setImmediate(resolve));
    assert(refreshes >= 3, 'saved and external settings refresh read-only status');
    assert.equal(applies, 0, 'settings changes never automatically apply transports');
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).vcpLogKey, nextKey);
});
