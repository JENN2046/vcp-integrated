'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = process.env.VCP_TEST_SERVER_ROOT || path.resolve(__dirname, '..');
const execution = require(path.join(root, 'modules/requestExecutionContext.js'));
const filename = path.join(root, 'Plugin/OneRing/OneRingMemo.js');

function fixture() {
    const reads = [];
    const sandbox = {
        module: { exports: {} },
        console,
        require(name) {
            if (name === 'fs') return {
                readFileSync(file) {
                    reads.push(path.basename(file));
                    return JSON.stringify({ summary: 'memo for ' + path.basename(file, '.json') });
                }
            };
            if (name === './OneRingDB.js') return {};
            if (name === './nativeState') return () => '/fixture-memos';
            if (name === '../../modules/requestExecutionContext') return execution;
            if (name === '../../modules/chatReasoningEffort' || name === '../../modules/contextBudget') {
                return require(path.resolve(path.dirname(filename), name));
            }
            return require(name);
        }
    };
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), sandbox, { filename });
    return { reads, inject: sandbox.module.exports.injectMemo };
}

const system = alias => [{ role: 'system', content: 'Before [[OneRingMemo::' + alias + ']] after' }];
const kerr = { agentAlias: 'Kerr', agentPrompt: '' };

test('Core uses the memo for the accepted alias even when its snapshotted prompt is empty', () => {
    const { reads, inject } = fixture();
    const result = execution.runCoreTurn(kerr, () => inject(system('Kerr')));
    assert.equal(result[0].content, 'Before memo for Kerr after');
    assert.deepEqual(reads, ['Kerr.json']);
});

test('Core does not read or inject a different alias', () => {
    const { reads, inject } = fixture();
    const messages = system('Other');
    assert.equal(execution.runCoreTurn(kerr, () => inject(messages)), messages);
    assert.deepEqual(reads, []);
});

test('Core does not read a memo without an accepted persona snapshot', () => {
    const { reads, inject } = fixture();
    const messages = system('Kerr');
    assert.equal(execution.runCoreTurn({}, () => inject(messages)), messages);
    assert.equal(execution.runCoreTurn({ agentAlias: 'Kerr' }, () => inject(messages)), messages);
    assert.deepEqual(reads, []);
});

test('native standalone mode keeps its existing memo behavior', () => {
    const { reads, inject } = fixture();
    assert.equal(inject(system('Other'))[0].content, 'Before memo for Other after');
    assert.deepEqual(reads, ['Other.json']);
});
