'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { plan } = require('./scope.cjs');
const workflow = readFileSync(__dirname + '/../workflows/integration-seam.yml', 'utf8');
const jobs = ['integration', 'startup', 'candidate', 'installer'];
const selected = files => jobs.filter(k => plan(files)[k]);

test('only known docs skip integration, a mixed or unknown change cannot hide', () => {
    assert.deepEqual(selected(['docs/guide.md']), []);
    assert.deepEqual(selected(['docs/guide.md','apps/server/modules/calculation.js']), ['integration']);
    assert.deepEqual(selected(['README.md','unknown/inputs']), jobs);
    assert.deepEqual(selected([]), jobs);
    assert.deepEqual(selected(['.github/workflows/integration-seam.yml']), jobs);
});
test('ordinary UI and contract inputs keep startup without distribution builds', () => {
    for (const name of ['style.css','styles/ui-system/side-pane-workbench.css','renderer.js','Agenttaskmodules/task.css','tests/window-package-contract.test.mjs']) {
        assert.deepEqual(selected(['apps/desktop/' + name]), ['integration','startup']);
    }
    assert.deepEqual(selected(['tests/native/core-dws-employee.test.cjs']), ['integration']);
    assert.ok(!plan(['tests/native/core-dws-employee.test.cjs']).sensitive);
    assert.ok(plan(['apps/server/modules/commitments/activity.js']).sensitive);
    assert.ok(plan(['apps/server/modules/modelConnections/pairedAdmin.cjs']).startup);
});
test('packaging and shared runtime changes require a candidate, installation has separate inputs', () => {
    for (const name of ['apps/desktop/preloads/api/bridge.js','apps/desktop/rust_audio_engine/src/lib.rs',
        'packages/core-rules/renderer.js', 'scripts/daily-mac/stage.cjs', 'scripts/verify-packed-desktop-abi.cjs']) {
        assert.deepEqual(selected([name]), ['integration','startup','candidate']);
    }
    assert.deepEqual(selected(['apps/desktop/apps/bootstrap-installer/package-lock.json']), jobs);
    assert.deepEqual(selected(['apps/desktop/modules/bootstrap/mac-update.cjs']), jobs);
    assert.ok(!plan(['apps/desktop/tests/vcpchat-installer-contract.test.mjs']).installer);
});
test('rollback follows data migration risk, including a deleted or renamed input', () => {
    for (const name of ['modules/services/chatDataService/client.js','rust_chat_data_service/src/lib.rs',
        'modules/bootstrap/mac-profile.cjs','modules/services/historyMutationQueue.js','migration/upgrade.js']) {
        const p = plan(['apps/desktop/' + name,'docs/new.md']);
        assert.ok(p.rollback && p.candidate && p.startup);
    }
    assert.ok(!plan(['apps/desktop/tests/history.test.js']).rollback);
});

// Exercise the exact no-checkout summary used by Actions, including omitted outputs.
test('the required check rejects failure, cancellation, missing results and unexpected skips', () => {
    const body = workflow.split('shell: node {0}\n        run: |\n')[1];
    assert.ok(body);
    const check = new Function('process', body);
    const verify = results => check({ env: { RESULTS: JSON.stringify(results) } });
    for (const files of [[], ['docs/readme.md'], ['apps/desktop/style.css'], ['apps/server/modules/a.js']]) {
        const scope = plan(files);
        const outputs = Object.fromEntries(Object.entries(scope).map(([k,v]) => [k,String(v)]));
        const needs = { scope:{ result:'success', outputs } };
        for (const key of jobs) needs[key] = { result:scope[key] ? 'success' : 'skipped' };
        verify(needs);
        for (const key of ['scope', ...jobs]) {
            for (const result of ['failure','cancelled','skipped','success',undefined]) {
                if (needs[key].result === result) continue;
                assert.throws(() => verify({ ...needs, [key]:{ ...needs[key],result } }));
            }
            assert.throws(() => verify({ ...needs, [key]:undefined }));
        }
        delete outputs.startup;
        assert.throws(() => verify(needs));
    }
});
