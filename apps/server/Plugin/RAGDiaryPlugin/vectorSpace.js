'use strict';

// Use the same model identity as the owner's knowledge index. Standalone
// installations without a dimension or model keep their existing cache format.
function spaceOf(rag) {
    const config = rag.vectorDBManager?.config;
    const model = config?.modelSig || process.env.EmbeddingModelSig || process.env.WhitelistEmbeddingModel;
    const dimension = Number(config?.dimension || process.env.VECTORDB_DIMENSION);
    if (!model || !Number.isSafeInteger(dimension) || dimension < 1) return null;
    return { model, dimension };
}
function compatible(rag, stored, vectors) {
    const current = spaceOf(rag);
    if (!current) return !stored;
    return stored?.model === current.model && stored.dimension === current.dimension &&
        vectors.every(v => (Array.isArray(v) || v instanceof Float32Array) &&
            v.length === current.dimension && v.every(Number.isFinite));
}
module.exports = { spaceOf, compatible };
