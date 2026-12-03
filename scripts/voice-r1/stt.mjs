import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const normalized = text => Array.from(text.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu, ''));

function characterEdits(reference, recognized) {
    let row = Array.from({ length: recognized.length + 1 }, (_, index) => index);
    for (const [index, character] of reference.entries()) {
        const next = [index + 1];
        for (const [offset, candidate] of recognized.entries()) {
            next.push(Math.min(row[offset] + Number(character !== candidate), row[offset + 1] + 1, next[offset] + 1));
        }
        row = next;
    }
    return row.at(-1);
}

export async function startStt(root, directory) {
    const moduleDir = join(root, 'apps/desktop/modules/voice/localStt');
    const manifest = JSON.parse(await readFile(join(moduleDir, 'assets.json'), 'utf8'));
    const paths = { threads: 2 };
    for (const [key, asset] of Object.entries({ model: manifest.models.int8, tokens: manifest.tokens, vad: manifest.vad })) {
        const path = join(directory, asset.name);
        if ((await stat(path)).size !== asset.bytes) throw new Error(`Invalid size: ${asset.name}`);
        const hash = createHash('sha256');
        for await (const bytes of createReadStream(path)) hash.update(bytes);
        if (hash.digest('hex') !== asset.sha256) throw new Error(`Invalid checksum: ${asset.name}`);
        paths[key] = path;
    }
    const worker = fork(join(moduleDir, 'sttWorker.js'), { serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    let identifier = 0;
    function call(payload) {
        return new Promise((resolve, reject) => {
            const id = ++identifier;
            const timer = setTimeout(() => finish(new Error('STT worker timed out')), 30_000);
            const exited = () => finish(new Error('STT worker exited'));
            function finish(error, result) {
                clearTimeout(timer);
                worker.off('message', receive);
                worker.off('exit', exited);
                if (error) reject(error);
                else resolve(result);
            }
            function receive(message) {
                if (message.id === id) finish(message.ok ? null : new Error(message.error), message.result);
            }
            worker.on('message', receive);
            worker.once('exit', exited);
            worker.send({ id, ...payload }, error => { if (error) finish(error); });
        });
    }
    const close = () => { if (worker.connected) worker.disconnect(); };
    const started = performance.now();
    try {
        await call({ type: 'load', paths });
    } catch (error) {
        close();
        throw error;
    }
    return {
        close,
        loadMs: performance.now() - started,
        async transcribe(wav, text) {
            const start = performance.now();
            const result = await call({ type: 'transcribe', wav, language: 'zh' });
            const workerRoundTripMs = performance.now() - start;
            const reference = normalized(text);
            const recognized = normalized(result.text);
            const edits = characterEdits(reference, recognized);
            return { ...result, workerRoundTripMs, characterEdits: edits, referenceCharacters: reference.length,
                cer: reference.length ? edits / reference.length : null, falsePositive: !reference.length && !!recognized.length };
        },
    };
}
