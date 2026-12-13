'use strict';

// Run only with the normal host-suite loopback + disposable HOME. No live
// database argument, admin network route or desktop control is provided.
const { createInterface } = require('node:readline/promises');
const { setTimeout: delay } = require('node:timers/promises');
const path = require('node:path');

async function run() {
    if (process.argv.length !== 2 || !process.env.VCP_TEST_SERVER ||
        path.join(process.cwd(), 'server') !== process.env.VCP_TEST_SERVER ||
        process.env.TMPDIR !== process.cwd() || process.env.HOME !== process.cwd()) {
        throw Error('Run npm run test:native -- --expired-desktop-review-lab');
    }
    const { recoveryFixture } = require('./native/fixtures/workRecovery.cjs');
    const { confirmInConsole } = require('../scripts/expired-desktop-review.cjs');
    const cleanups = [];
    try {
        const { f, workId, original, owner, db, verify } = await recoveryFixture({ after(fn) { cleanups.push(fn); } }, true);
        await owner.close();
        const { expires } = db.prepare('SELECT expires FROM mobile_sessions WHERE id=?').get(original.principal.slice(8));
        await delay(Math.max(0, expires - Date.now() + 5));
        const terminal = createInterface({ input: process.stdin, output: process.stdout });
        try {
            const result = await confirmInConsole(f, workId, terminal);
            if (!result.cancelled) verify();
            console.log(JSON.stringify(result));
        } finally { terminal.close(); }
    } finally {
        for (const fn of cleanups.reverse()) await fn();
        // This standalone runner has no node:test after-hook.
        const loaded = file => require.cache[path.join(process.env.VCP_TEST_SERVER, file)]?.exports;
        loaded('Plugin.js')?.toolApprovalManager?.shutdown();
        loaded('modules/toolCallRecordStore.js')?.shutdown();
    }
}
run().catch(error => { console.error(error.code || error.message); process.exitCode = 1; });
