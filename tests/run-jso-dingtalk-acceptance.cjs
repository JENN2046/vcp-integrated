'use strict';

const { spawnSync } = require('node:child_process');
const { join, resolve } = require('node:path');

const args = process.argv.slice(2);
if (!args.length) {
    console.log('Offline acceptance is closed. Pass --offline to create and hold a synthetic fixture.');
} else if (args.length !== 1 || args[0] !== '--offline' || process.versions.node.split('.')[0] !== '24') {
    console.error('Usage with Node 24: node tests/run-jso-dingtalk-acceptance.cjs --offline');
    process.exitCode = 1;
} else {
    // Keep OS startup essentials while excluding service configuration, credentials and Node preloads.
    const env = Object.fromEntries(['SystemRoot', 'TEMP', 'TMP', 'TMPDIR']
        .filter(key => process.env[key]).map(key => [key, process.env[key]]));
    const result = spawnSync(process.execPath, ['--test', join(__dirname, 'native/core-jso-dingtalk-planner.test.cjs')], {
        cwd: resolve(__dirname, '..'), stdio: 'inherit', env: {
            ...env, JSO_TEST_ROOT: resolve(__dirname, '../../jso-fixture'), JSO_DINGTALK_OFFLINE_ACCEPTANCE: '1'
        }
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
}
