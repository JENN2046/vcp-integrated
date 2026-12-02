'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { TrustedClientAuthorityStore } = require('../modules/trustedClientAuthorityStore');

test('authority initialization never writes a registry or anchor on the same persistent filesystem', async t => {
    if (process.platform === 'win32') return t.skip('Production authority storage requires POSIX ownership');
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.homedir()), '.vcp-authority-bootstrap-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const registryRoot = path.join(root, 'registry');
    const anchorRoot = path.join(root, 'anchor');
    await fs.mkdir(registryRoot, { mode: 0o700 });
    await fs.mkdir(anchorRoot, { mode: 0o700 });
    assert.equal((await fs.stat(registryRoot)).dev, (await fs.stat(anchorRoot)).dev);
    assert.throws(() => TrustedClientAuthorityStore.initialize({ registryRoot, anchorRoot }),
        { code: 'TRUSTED_CLIENT_RECOVERY_LOCKDOWN' });
    assert.deepEqual(await fs.readdir(registryRoot), []);
    assert.deepEqual(await fs.readdir(anchorRoot), []);
});
