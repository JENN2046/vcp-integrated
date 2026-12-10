'use strict';

const path = require('node:path');
const { BOX } = require('./coreSingleHarness.cjs');

async function deliver(directory) {
    const { CoreStore } = require(BOX + '/core/store');
    const { DwsEmployee } = require(BOX + '/core/dwsEmployee');
    const store = new CoreStore(path.join(directory, 'core.sqlite'), 'personal');
    try {
        const dws = new DwsEmployee({
            store, workspace: 'personal', local: { row() { return {}; } }
        }, {
            profile: 'corp:employee', agentUuid: 'fixture-agent', owner: 'kaka',
            configDir: directory, binary: path.join(directory, 'fake-delivery'), storageId: store.storageId
        });
        dws.verifiedRevision = 1;
        dws.accepting = true;
        dws.transportReady = true;
        await dws.deliver(store.work('crash-work'));
    } finally { store.db.close(); }
}

deliver(process.argv[2]).catch(error => {
    console.error(error);
    process.exitCode = 1;
});
