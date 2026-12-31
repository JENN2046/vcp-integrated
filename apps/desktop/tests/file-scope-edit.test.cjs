'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createPluginState } = require('../VCPDistributedServer/pluginState.cjs');

const folder = 'FileOperator';
const none = 'ALLOWED_DIRECTORIES=\n';
const note = 'NOTE="line one\nALLOWED_DIRECTORIES=not-a-setting\nline three"\n';

for (const packaged of [false, true]) {
    test((packaged ? 'profile' : 'local') + ' file settings reject stale drafts and keep explicit revocation', async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'file-edit-'));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const pluginRoot = path.join(root, 'plugins');
        const dir = path.join(pluginRoot, folder);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'plugin-manifest.json.block'), JSON.stringify({ name: folder }));
        const config = { pluginRoot, profileRoot: packaged ? path.join(root, 'profile') : undefined };
        const open = () => createPluginState(config);
        const first = open();
        const other = open();
        const save = (writer, { guide }, configText) => packaged
            ? writer.update(folder, { configText, expectedRevision: guide.revision })
            : writer.saveLocalFileConfig(configText, guide.revision);
        const empty = await first.read(folder);
        assert.equal(empty.guide.source, 'missing');
        await assert.rejects(save(first, empty, note), { code: 'FILE_SCOPE_REQUIRED' });
        await assert.rejects(save(first, empty, none + 'export ALLOWED_DIRECTORIES=\n'), { code: 'FILE_SCOPE_DUPLICATE' });
        assert.equal((await first.read(folder)).guide.source, 'missing');
        const initial = note + 'ALLOWED_DIRECTORIES=' + root + '\n';
        await save(first, empty, initial);
        const before = await other.read(folder);
        assert.equal(before.configEnvContent, initial);
        await save(first, before, note + none);
        await assert.rejects(save(other, before, initial), { code: 'FILE_EDIT_CONFLICT' });
        if (packaged) await other.update(folder, { enabled: false });
        const after = await open().read(folder);
        assert.equal(after.configEnvContent, note + none);
        assert.equal(after.enabled, false);
        assert.notEqual(after.guide.revision, before.guide.revision);
        assert.equal(after.guide.source, packaged ? 'profile' : 'config.env');
    });
}
