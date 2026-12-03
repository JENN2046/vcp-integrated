import { createTtsSurfaceOwner } from '/tts.js';

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const delay = started => performance.now() - started;

async function capture(fixture) {
    const recorder = new window.VcpVoice.AudioRecorder();
    const started = performance.now();
    try {
        await recorder.start();
        const captureStartMs = delay(started);
        const settings = recorder.stream.getAudioTracks()[0].getSettings();
        await fetch('/capture-start', { method: 'POST' });
        let peakRms = 0;
        let firstActiveMs = null;
        const activeStart = performance.now();
        while (delay(activeStart) < fixture.durationMs + 150) {
            const rms = recorder.amplitude();
            peakRms = Math.max(peakRms, rms);
            if (firstActiveMs === null && rms > 0.008) firstActiveMs = delay(activeStart);
            await sleep(10);
        }
        const release = performance.now();
        const wav = await recorder.stop({ speech: true });
        const releaseToWavMs = delay(release);
        await fetch('/capture-end', { method: 'POST' });
        if (!wav || (fixture.text && firstActiveMs === null) || (!fixture.text && firstActiveMs !== null)) {
            throw new Error(`Invalid capture: ${fixture.name}, peak=${peakRms}`);
        }
        const bytes = await wav.arrayBuffer();
        const header = new DataView(bytes);
        if (header.getUint16(22, true) !== 1 || header.getUint32(24, true) !== 16000) {
            throw new Error('Native recorder did not emit mono 16 kHz WAV');
        }
        await fetch('/wav', { method: 'POST', body: bytes });
        return { captureStartMs, releaseToWavMs, firstActiveMs, peakRms, wavBytes: wav.size,
            echoCancellation: settings.echoCancellation, noiseSuppression: settings.noiseSuppression };
    } finally {
        recorder.dispose();
    }
}

async function playback() {
    const audio = new AudioContext();
    await audio.resume();
    const sources = [];
    let stopped = 0;
    const createSource = audio.createBufferSource.bind(audio);
    audio.createBufferSource = () => {
        const source = createSource();
        const start = source.start.bind(source);
        const stop = source.stop.bind(source);
        source.start = when => {
            start(when);
            sources.push({ now: performance.now(), when, audioNow: audio.currentTime, duration: source.buffer.duration });
        };
        source.stop = () => { stop(); stopped++; };
        return source;
    };
    let play;
    let stop;
    let playbackError;
    const owner = createTtsSurfaceOwner({
        subscribePlay: listener => { play = listener; },
        subscribeStop: listener => { stop = listener; },
        createAudioContext: () => audio,
        decodeBase64: value => Uint8Array.from(atob(value), character => character.charCodeAt(0)).buffer,
        showError: error => { playbackError = error; },
    });
    try {
        owner.mount();
        const blob = await (await fetch('/chunk.wav')).blob();
        const dataUrl = await new Promise(resolve => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.readAsDataURL(blob);
        });
        const packet = { audioData: dataUrl.split(',')[1], msgId: 'fixture', sessionId: 1, streaming: true };
        const arrived = performance.now();
        play(packet);
        play(packet);
        while (sources.length < 2 && delay(arrived) < 1000 && !playbackError) await sleep(2);
        if (sources.length !== 2) throw new Error(playbackError || 'Audio chunks were not scheduled');
        await sleep(65);
        const stopAt = performance.now();
        stop();
        const stopDispatchMs = delay(stopAt);
        play(packet);
        await sleep(60);
        if (stopped !== 2 || sources.length !== 2) throw new Error('Stop did not clear scheduled sources or reject stale chunk');
        return { chunkToScheduleMs: sources[0].now - arrived, firstLookaheadMs: 1000 * (sources[0].when - sources[0].audioNow),
            interChunkGapMs: 1000 * (sources[1].when - sources[0].when - sources[0].duration), stopDispatchMs,
            sourcesStopped: stopped, staleChunkRejected: sources.length === 2 };
    } finally {
        await owner.dispose();
        if (audio.state !== 'closed') await audio.close();
    }
}

try {
    const fixture = await (await fetch('/fixture')).json();
    const result = { capture: await capture(fixture), playback: await playback() };
    await fetch('/result', { method: 'POST', body: JSON.stringify(result) });
} catch (error) {
    await fetch('/result', { method: 'POST', body: JSON.stringify({ error: String(error.stack || error) }) });
}
