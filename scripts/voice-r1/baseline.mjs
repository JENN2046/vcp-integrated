import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStt } from './stt.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const script = fileURLToPath(new URL('.', import.meta.url));
const repeats = Number(process.env.VOICE_R1_REPEATS ?? 3);
if (!Number.isSafeInteger(repeats) || repeats < 1 || repeats > 30) throw new Error('Expected 1–30 repeats');
const chrome = process.env.VOICE_R1_CHROME ?? 'google-chrome';
const temporary = await mkdtemp(join(tmpdir(), 'vlg-r1-'));
const scripts = {
    '/': join(script, 'probe.html'),
    '/probe.js': join(script, 'probe.js'),
    '/encoder.js': join(root, 'apps/desktop/modules/voice/wavAudioEncoder.js'),
    '/recorder.js': join(root, 'apps/desktop/modules/voice/audioRecorder.js'),
    '/tts.js': join(root, 'apps/desktop/modules/renderer/ttsSurfaceOwner.js'),
};
const routes = new Map(await Promise.all(Object.entries(scripts).map(async ([route, path]) =>
    [route, await readFile(path)])));
const samples = [];
let stt;
const ticksPerSecond = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim());

async function runSample(fixture, repeat, chunk) {
    let captured;
    let recording = false;
    let previousStats;
    const steady = [];
    const requests = new Set();
    let report;
    const received = new Promise(resolve => { report = resolve; });
    const server = createServer(async (request, response) => {
        const route = request.url;
        requests.add(route);
        if (request.method === 'POST' && (route === '/capture-start' || route === '/capture-end')) {
            recording = route === '/capture-start';
            return response.writeHead(204).end();
        }
        if (request.method === 'POST' && (route === '/result' || route === '/wav')) {
            const parts = [];
            let size = 0;
            for await (const part of request) {
                size += part.length;
                if (size > 2_000_000) return response.destroy();
                parts.push(part);
            }
            response.writeHead(204).end();
            if (route === '/wav') captured = Buffer.concat(parts);
            else report(JSON.parse(Buffer.concat(parts).toString()));
            return;
        }
        if (request.method !== 'GET') return response.writeHead(405).end();
        if (route === '/fixture') return response.end(JSON.stringify(fixture));
        if (route === '/chunk.wav') return response.writeHead(200, { 'Content-Type': 'audio/wav' }).end(chunk);
        if (!routes.has(route)) return response.writeHead(404).end();
        response.writeHead(200, { 'Content-Type': route === '/' ? 'text/html' : 'text/javascript' }).end(routes.get(route));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const browser = spawn(chrome, [
        '--headless=new', '--remote-debugging-port=0', '--disable-background-networking', '--disable-component-update',
        '--disable-sync', '--no-first-run', '--no-default-browser-check', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
        `--use-file-for-fake-audio-capture=${join(temporary, fixture.name + '-chrome.wav')}%noloop`,
        '--mute-audio', '--autoplay-policy=no-user-gesture-required',
        `--user-data-dir=${join(temporary, fixture.name + '-' + repeat)}`,
        `http://127.0.0.1:${server.address().port}/`,
    ], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let errors = '';
    browser.stderr.on('data', part => { errors = (errors + part).slice(-3500); });
    const ended = once(browser, 'exit');
    let peakGroupRssKiB = 0;
    let peakSampledGroupLifetimeCpuPct = 0;
    const stats = setInterval(() => {
        const processes = execFileSync('ps', ['-eo', 'pid=,pgid=,pcpu=,rss='], { encoding: 'utf8' }).trim().split('\n');
        let rss = 0;
        let cpu = 0;
        const ticks = new Map();
        const now = performance.now();
        for (const processRow of processes) {
            const [pid, group, percent, resident] = processRow.trim().split(/\s+/).map(Number);
            if (group !== browser.pid) continue;
            rss += resident;
            cpu += percent;
            if (recording) {
                try {
                    const raw = readFileSync(`/proc/${pid}/stat`, 'utf8');
                    const fields = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
                    ticks.set(pid, Number(fields[11]) + Number(fields[12]));
                } catch (error) {
                    if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
                }
            }
        }
        if (recording && previousStats) {
            const elapsed = (now - previousStats.now) / 1000;
            const accumulated = [...ticks].reduce((total, [pid, value]) =>
                total + Math.max(0, value - (previousStats.ticks.get(pid) ?? value)), 0);
            steady.push({ rssKiB: rss, cpuPct: 100 * accumulated / ticksPerSecond / elapsed });
        }
        previousStats = recording ? { ticks, now } : null;
        peakGroupRssKiB = Math.max(peakGroupRssKiB, rss);
        peakSampledGroupLifetimeCpuPct = Math.max(peakSampledGroupLifetimeCpuPct, cpu);
    }, 200);
    let timeout;
    try {
        const result = await Promise.race([
            received,
            ended.then(() => { throw new Error(`Chrome exited: ${errors}`); }),
            new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error(`Probe timed out (${[...requests]}): ${errors}`)), 20_000); }),
        ]);
        if (result.error || !captured?.length) throw new Error(result.error || 'Missing captured WAV');
        const recognition = stt ? await stt.transcribe(captured, fixture.text) : null;
        return { fixture: fixture.name, repeat, ...result, recognition, steady, peakGroupRssKiB, peakSampledGroupLifetimeCpuPct };
    } finally {
        clearTimeout(timeout);
        clearInterval(stats);
        if (browser.pid) {
            try { process.kill(-browser.pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        await ended.catch(() => {});
        server.closeAllConnections();
        server.close();
    }
}

function summarize(values) {
    const ordered = values.toSorted((left, right) => left - right);
    const percentile = fraction => ordered[Math.ceil(ordered.length * fraction) - 1];
    return { count: ordered.length, p50: percentile(0.5), p90: percentile(0.9), p95: percentile(0.95), max: ordered.at(-1) };
}

try {
    if (process.env.VOICE_R1_STT_ASSETS) stt = await startStt(root, process.env.VOICE_R1_STT_ASSETS);
    execFileSync('python3', [join(script, 'fixtures.py'), temporary]);
    const fixtures = JSON.parse(await readFile(join(temporary, 'corpus.json'), 'utf8'));
    for (const fixture of fixtures) {
        execFileSync('ffmpeg', ['-v', 'error', '-i', join(temporary, fixture.name + '.wav'),
            '-ar', '48000', '-ac', '1', join(temporary, fixture.name + '-chrome.wav')]);
    }
    const chunk = await readFile(join(temporary, 'short.wav'));
    for (let repeat = 1; repeat <= repeats; repeat++) {
        for (const fixture of fixtures) samples.push(await runSample(fixture, repeat, chunk));
    }
    const summary = {};
    for (const [group, keys] of Object.entries({
        capture: ['captureStartMs', 'releaseToWavMs', 'firstActiveMs'],
        playback: ['chunkToScheduleMs', 'firstLookaheadMs', 'interChunkGapMs', 'stopDispatchMs'],
        resources: ['peakGroupRssKiB', 'peakSampledGroupLifetimeCpuPct'],
    })) {
        for (const key of keys) summary[key] = summarize(samples.map(sample =>
            group === 'resources' ? sample[key] : sample[group][key]).filter(Number.isFinite));
    }
    if (stt) summary.workerRoundTripMs = summarize(samples.map(sample => sample.recognition.workerRoundTripMs));
    const steady = samples.flatMap(sample => sample.steady);
    summary.steadyRssKiB = summarize(steady.map(sample => sample.rssKiB));
    summary.steadyCpuPct = summarize(steady.map(sample => sample.cpuPct));
    console.log(JSON.stringify({ browser: execFileSync(chrome, ['--version'], { encoding: 'utf8' }).trim(),
        sttLoadMs: stt?.loadMs ?? null, fixtures, repeats, summary, samples }, null, 2));
} finally {
    stt?.close();
    await rm(temporary, { recursive: true, force: true });
}
