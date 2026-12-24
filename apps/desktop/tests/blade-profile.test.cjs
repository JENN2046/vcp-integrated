'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');

test('packaged BladeGame shares a profile save only with its own window', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blade-profile-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sender = {};
    const ipcMain = new EventEmitter();
    ipcMain.handle = (channel, handler) => { ipcMain[channel] = handler; };
    const electron = {
        app: { isPackaged: true, getPath: key => { assert.equal(key, 'userData'); return root; } },
        ipcMain,
        BrowserWindow: class extends EventEmitter {
            webContents = sender;
            loadFile() {}
            isDestroyed() { return false; }
        },
    };
    function load() {
        const mod = {};
        const source = fs.readFileSync(require.resolve('../VCPDistributedServer/Plugin/BladeGame/blade-service'), 'utf8');
        vm.runInNewContext(source, {
            module: mod, process, __dirname: path.join(root, 'app.asar', 'plugin'),
            require: id => id === 'electron' ? electron : require(id),
        });
        mod.exports.initialize();
        return mod.exports;
    }
    const svc = load();
    await svc.processToolCall({command:'StartGame',maid:'QA'});
    const read = () => ipcMain['blade-game:read-state']({sender});
    assert.equal(read().maid_name, 'QA');
    assert.equal(ipcMain['blade-game:read-state']({sender:{}}), null);
    assert.equal(ipcMain['blade-game:submit-move']({sender}, 'Charge').success, true);
    load().createOrFocusWindow();
    assert.equal(read().user_ready, true);
    assert.equal(fs.existsSync(path.join(root, 'app.asar')), false);
});
