'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, copyFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { ChatDataServiceFacade } = require('../modules/services/chatDataService');

test('Core can diagnose an unverified CDS build after shadow startup fails', async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'vcp-cds-manifest-'));
    try {
        const binaryPath = path.join(directory, path.basename(process.execPath));
        await copyFile(process.execPath, binaryPath);
        const service = new ChatDataServiceFacade({
            appDataPath: directory,
            binaryPath,
            logger: { error() {} }
        });
        assert.equal(await service.startShadowMode(), null);
        assert.equal(service.isAvailable, false);
        assert.equal(service.lastStartError?.code, 'HISTORY_AUTHORITY_BUILD_UNVERIFIED');
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
