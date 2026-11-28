'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');

const root = path.resolve(__dirname, '../..');
const source = path.join(root, 'apps/server');
const runnerHost = process.env.VCP_TEST_SERVER;
const fixtures = path.join(__dirname, 'fixtures');
const guard = path.join(root, 'tests/collaboration/fixtures/loopback.cjs');

// Each child receives a fresh copy of tracked host files. Never reuse the suite's
// mutable AA config, score file, archive directory, or Core database.
function copyHost(run, variant) {
    const box = path.join(run, variant, 'apps/server');
    const files = execFileSync('git', ['ls-files', '-z', '--cached', '--', '.'],
        { cwd: source }).toString().split('\0').filter(Boolean);
    for (const rel of new Set(files)) {
        const dest = path.join(box, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(source, rel), dest, fs.constants.COPYFILE_FICLONE);
    }
    for (const rel of ['node_modules', 'rust-vexus-lite/vexus-lite.linux-x64-gnu.node']) {
        const entry = path.join(runnerHost, rel);
        if (fs.existsSync(entry) && !fs.existsSync(path.join(box, rel))) {
            fs.mkdirSync(path.dirname(path.join(box, rel)), { recursive: true });
            fs.symlinkSync(fs.realpathSync(entry), path.join(box, rel));
        }
    }
    return box;
}
function runProbe(run, variant, script, argv, setting) {
    const box = copyHost(run, variant);
    const home = path.join(run, variant, 'home');
    fs.mkdirSync(home, { mode: 0o700 });
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--require', guard, path.join(fixtures, script), run, ...argv], {
            cwd: box,
            env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: 'C.UTF-8',
                ...(setting !== undefined && { VCP_AA_DELEGATION_CONCURRENCY: setting }) },
            timeout: 75000
        });
        let output = '';
        for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output = (output + data).slice(-16000); });
        child.once('error', reject);
        child.once('close', (code, signal) => {
            if (code !== 0 || signal) return reject(Error(variant + ': ' + code + '/' + signal + '\n' + output));
            resolve();
        });
    });
}

test('bounded native AA task sessions preserve default, cancellation, archive and Core self-delegation', { timeout: 100000 }, async t => {
    assert.ok(runnerHost, 'Run through the isolated native host suite');
    const run = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-task-sessions-'));
    t.after(() => fs.rmSync(run, { recursive: true, force: true }));
    fs.mkdirSync(path.join(run, 'receipts'), { mode: 0o700 });
    const standalone = [
        ['default-serial', undefined, 1],
        ['invalid-high', '3', 1],
        ['two-task', '2', 2],
    ];
    const results = await Promise.allSettled([
        ...standalone.map(([name, setting, limit]) => runProbe(run, name, 'aaTaskSessionProbe.cjs', [name, String(limit)], setting)),
        runProbe(run, 'core-probe-v2', 'aaCoreSelfDelegationProbe.cjs', [], '2')
    ]);
    assert.deepEqual(results.filter(x => x.status === 'rejected').map(x => String(x.reason)), []);
    for (const [name, , limit] of standalone) {
        const receipt = JSON.parse(fs.readFileSync(path.join(run, 'receipts', name + '-' + limit + '.json')));
        assert.equal(receipt.status, 'PASS');
        assert.equal(receipt.peakSameAgentRequests, limit);
        assert.equal(receipt.callbackCount, limit === 2 ? 14 : 13);
        assert.equal(receipt.checks.queue_deadline_and_capacity_recovery.status, 'PASS');
    }
    const core = JSON.parse(fs.readFileSync(path.join(run, 'receipts/core-self-delegation-v2.json')));
    assert.equal(core.status, 'PASS');
    assert.equal(core.peakSameKerrRequests, 2);
    assert.equal(core.childModelRounds, 7);
    assert.equal(core.steps.inflight_stop_preserves_unknown_outcome_and_sibling.status, 'PASS');
    assert.equal(core.callbackCalls, 0);
});
