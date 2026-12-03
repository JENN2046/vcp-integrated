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

// Reuse the native suite's clean-copy and loopback child boundary. RAG's local
// database and AgentManager watchers must never touch the shared suite host.
test('native persona saves refresh the next Work while queued snapshots and diary grants remain independent',
    { timeout: 75000 }, async t => {
        assert.ok(runnerHost, 'Run through the isolated native host suite');
        const run = fs.mkdtempSync(path.join(os.tmpdir(), 'native-persona-pipeline-'));
        t.after(() => fs.rmSync(run, { recursive: true, force: true }));
        const box = path.join(run, 'apps/server');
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
        const searchDir = 'Plugin/DailyNoteSearcher';
        const binary = await require(path.join(source, searchDir, 'DailyNoteSearcher')).findExecutable();
        fs.copyFileSync(binary, path.join(box, searchDir, path.basename(binary)));
        const home = path.join(run, 'home');
        fs.mkdirSync(home, { mode: 0o700 });
        const output = await new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [
                '--require', path.join(root, 'tests/collaboration/fixtures/loopback.cjs'),
                path.join(__dirname, 'fixtures/coreNativePersonaPipeline.cjs'), run
            ], {
                cwd: box,
                env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: 'C.UTF-8' },
                timeout: 60000
            });
            let text = '';
            for (const stream of [child.stdout, child.stderr]) {
                stream.on('data', data => { text = (text + data).slice(-24000); });
            }
            child.once('error', reject);
            child.once('close', (code, signal) => {
                if (code !== 0 || signal) return reject(Error('native persona pipeline: ' + code + '/' + signal + '\n' + text));
                resolve(text);
            });
        });
        const line = output.split('\n').find(value => value.startsWith('NATIVE_PERSONA_PIPELINE_RECEIPT '));
        assert.ok(line, output);
        const receipt = JSON.parse(line.slice('NATIVE_PERSONA_PIPELINE_RECEIPT '.length));
        assert.equal(receipt.status, 'PASS');
        assert.deepEqual(receipt.personaVersions, ['one', 'one', 'two', 'two']);
        assert.equal(receipt.authorizedDiaryRequests, 3);
        assert.equal(receipt.deniedDiaryRequests, 0);
        assert.equal(receipt.grantRevocationHonored, true);
        assert.equal(receipt.workCount, 7);
        assert.equal(receipt.personalCreateAndFreshRecall, true);
        assert.equal(receipt.blankOwnerFreshTopicSearch, true);
        assert.equal(receipt.userMessageCount, 7);
        assert.equal(receipt.assistantMessageCount, 7);
        assert.equal(receipt.unexpectedProviderRequests, 0);
        console.log(line);
    });
