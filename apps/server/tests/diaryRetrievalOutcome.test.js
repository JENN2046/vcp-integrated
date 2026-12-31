'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const channel = require('node:diagnostics_channel').channel('vcp.rag.diary.selection');
const execution = require('../modules/requestExecutionContext');
const Rag = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin').constructor;

async function run(t, scores, { allow = true, names = 'Alpha|Beta', fail = false, valve = '', core = true } = {}) {
    const rag = new Rag();
    const events = [];
    const receive = event => events.push(event);
    channel.subscribe(receive);
    t.after(() => channel.unsubscribe(receive));
    let calls = 0;
    rag.getSingleEmbeddingCached = async () => [1, 0];
    rag.vectorDBManager = {
        config: { nativeRiverQueryEnabled: true },
        executeNativeRiverQuery: async () => {
            calls++;
            if (fail) throw Error('syntheticFailure');
            return { results: scores.map((score, i) => ({ text: 'syntheticHit' + i, score })) };
        },
        deduplicateResults: async rows => rows
    };
    const scope = { coreNativeAuthority: {
        allows: kind => allow && kind === 'diaries', usesPublicDiary: () => false,
        blocks: new Set(), assertCurrent() {}
    } };
    const processMessage = () => rag._processSingleSystemMessage(
        'Heading:[[' + names + '日记本::RiverMemo::Truncate0.25' + valve + ']]',
        [1, 0], 'syntheticQuery', '', 'syntheticQuery', 10, [], new Set(), false
    );
    const output = await (core ? execution.runCoreTurn(scope, processMessage) : processMessage());
    return { events, output, calls };
}

for (const [scores, status, after] of [
    [[], 'empty_before_filter', 0], [[0.1], 'filtered_all', 0],
    [[0.25], 'retained', 1], [[0.1, 0.9], 'retained', 1]
]) {
    test('joint selection ' + JSON.stringify(scores), async t => {
        const { output, events, calls } = await run(t, scores);
        assert.equal(calls, 1);
        if (!scores.length) assert.notEqual(output, 'Heading:');
        if (status === 'filtered_all') assert.equal(output, 'Heading:');
        if (after) assert.ok(output.includes('syntheticHit' + (scores.length - 1)));
        if (scores.length === 2) assert.ok(!output.includes('syntheticHit0'));
        assert.deepEqual(events, [{ status, before: scores.length, after }]);
    });
}
test('denied scope makes no query and includes no target in diagnostics', async t => {
    const { output, events, calls } = await run(t, [], { allow: false });
    assert.equal(output, 'Heading:');
    assert.equal(calls, 0);
    assert.deepEqual(events, [{ status: 'no_allowed_target' }]);
});
test('retrieval failure is distinct from no candidates', async t => {
    const { output, events } = await run(t, [], { fail: true });
    assert.match(output, /失败/);
    assert.deepEqual(events, [{ status: 'retrieval_failed' }]);
});
for (const names of ['Alpha', 'Alpha|Beta']) {
    test('role gate prevents query for ' + names, async t => {
        const { events, calls } = await run(t, [1], { names, valve: '::RoleValve@User>=2' });
        assert.equal(calls, 0);
        assert.deepEqual(events, [{ status: 'role_blocked' }]);
    });
}
test('non-Core does not publish', async t => {
    const { events, calls } = await run(t, [0.1], { core: false });
    assert.equal(calls, 1);
    assert.deepEqual(events, []);
});
test('single failure reports only the stage', async t => {
    const { events, calls } = await run(t, [], { names: 'Alpha', fail: true });
    assert.equal(calls, 1);
    assert.deepEqual(events, [{ status: 'retrieval_failed' }]);
});
