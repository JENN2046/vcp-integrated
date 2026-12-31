'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Rag = require('../Plugin/RAGDiaryPlugin/RAGDiaryPlugin').constructor;

async function select(rows, degraded = true, suffix = '') {
    const rag = new Rag();
    rag.getSingleEmbeddingCached = async () => [1, 0];
    rag.vectorDBManager = {
        config: { nativeRiverQueryEnabled: true },
        executeNativeRiverQuery: async () => ({
            diagnostics: { degraded },
            results: rows.map((row, i) => ({
                text: 'fixtureMarker' + i, retrievalEngine: 'warped_ann',
                warpedDistance: 0, warpedScore: 0, score: 0, vectorScore: 1, ...row
            }))
        }),
        deduplicateResults: async items => items
    };
    return rag._processAggregateRetrieval({
        ...rag._parseAggregateSyntax('Alpha|Beta', ''),
        modifiers: '::RiverMemo::Truncate0.25' + suffix,
        queryVector: [1, 0], dynamicK: 10, userContent: 'query', processedDiaries: new Set()
    });
}

test('degraded distance ordering survives the cosine cutoff', async () => {
    const result = await select([
        { vectorScore: 0.25 },
        { score: -1, warpedScore: -1, warpedDistance: 1 },
        { vectorScore: 0.249 }
    ]);
    assert.match(result, /fixtureMarker0[\s\S]*fixtureMarker1/);
    assert.doesNotMatch(result, /fixtureMarker2/);
});

test('other score contracts do not inherit the cosine cutoff', async () => {
    assert.equal(await select([{}], false), '');
    assert.equal(await select([{}], true, '::TimeDecay30/0'), '');
    assert.equal(await select([
        { retrievalEngine: 'rivermemo_v5' }, { score: 0.1 }, { rerank_score: 0.1 },
        { vectorScore: NaN }, { vectorScore: undefined }, { warpedDistance: undefined },
        { warpedScore: undefined }, { vectorScore: 1.5 }
    ]), '');
    assert.match(await select([{ rerank_score: 0.3, vectorScore: 0 }]), /fixtureMarker0/);
    assert.match(await select([{ score: 0.35, vectorScore: 0 }], false), /fixtureMarker0/);
});
