import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';

import { findPackagedExecutable } from '../scripts/vcpchat-packed-smoke.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveProjectStateRoot } = require('../modules/bootstrap/launch-protocol');
const { buildCaptureWrapper, parseCaptureReceipt } = require('../VCPDistributedServer/Plugin/PTYShellExecutor/commandCapture');

function tempDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'vcpchat-platform-')); }
function touch(file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x'); }

test('H4 packaged executable discovery preserves spaces, unicode and nested helper exclusion', () => {
    const root = tempDir();
    touch(path.join(root, 'mac-arm64', 'VCP 聊天客户端.app', 'Contents', 'Frameworks', 'Electron Helper'));
    const app = path.join(root, 'mac-arm64', 'VCP 聊天客户端.app', 'Contents', 'MacOS', 'VCP聊天客户端');
    touch(app);
    assert.equal(findPackagedExecutable(root, 'darwin'), app);
});

test('H4 packaged executable discovery handles Windows and Linux bundle layouts', () => {
    const root = tempDir();
    const win = path.join(root, 'win-unpacked', 'VCP Chat 长路径.exe');
    const linux = path.join(root, 'linux-unpacked', 'vcp-chat');
    for (const helper of ['chrome-sandbox', 'chrome_crashpad_handler', 'version']) {
        touch(path.join(root, 'linux-unpacked', helper));
    }
    touch(win); touch(linux);
    assert.equal(findPackagedExecutable(root, 'win32'), win);
    assert.equal(findPackagedExecutable(root, 'linux'), linux);
});

test('H4 project profiles remain isolated for long unicode roots across platform policies', () => {
    const longRoot = `/Users/test/${'中文与空格/'.repeat(30)}project`;
    const mac = resolveProjectStateRoot({ projectRoot: longRoot, platform: 'darwin', homeDirectory: '/Users/test', env: {} });
    const win = resolveProjectStateRoot({ projectRoot: longRoot, platform: 'win32', homeDirectory: 'C:/Users/test', env: {} });
    assert.notEqual(mac, win);
    assert.match(mac, /bootstrap-[a-f0-9]{16}$/);
    assert.match(win, /bootstrap-[a-f0-9]{16}$/);
});

test('POSIX terminal preserves completion receipts with GNU and BSD date', { skip: process.platform === 'win32' }, () => {
    const root = tempDir();
    try {
        const wrapper = path.join(root, 'capture.sh');
        const scriptPath = path.join(root, 'task.sh');
        const outputPath = path.join(root, 'output.txt');
        const receiptPath = path.join(root, 'receipt.json');
        const date = path.join(root, 'date');

        for (const [label, dateScript] of [
            ['installed date', null],
            ['GNU milliseconds', "printf '%s\\n' 1796912323123"],
            ['BSD literal suffix', "if [ \"$1\" = +%s%3N ]; then printf '%s\\n' 17969123233N; else printf '%s\\n' 1796912323; fi"],
        ]) {
            const env = { ...process.env };
            if (dateScript) {
                fs.writeFileSync(date, '#!/bin/sh\n' + dateScript + '\n', { mode: 0o755 });
                env.PATH = root + path.delimiter + process.env.PATH;
            } else {
                env.PATH = '/usr/bin:/bin';
            }

            for (const exitCode of [0, 7]) {
                const runId = 'compat-' + exitCode;
                fs.writeFileSync(scriptPath, "printf '%s\\n' 'read-only result'\nreturn " + exitCode + '\n');
                fs.writeFileSync(wrapper, buildCaptureWrapper({ scriptPath, outputPath, receiptPath, runId }));
                const result = spawnSync('/bin/bash', [wrapper], { env, encoding: 'utf8' });
                assert.equal(result.status, 0, label + ': ' + result.stderr);
                const receipt = parseCaptureReceipt(fs.readFileSync(receiptPath, 'utf8'), runId);
                assert.equal(receipt.nativeExitCode, exitCode, label);
                assert.equal(receipt.errorCount, exitCode ? 1 : 0, label);
                assert.ok(Number.isInteger(receipt.durationMs) && receipt.durationMs >= 0, label);
                assert.equal(fs.readFileSync(outputPath, 'utf8'), 'read-only result\n', label);
            }
        }
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});
