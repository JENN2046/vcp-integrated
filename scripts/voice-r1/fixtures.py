import ctypes as ffi
import json
import sys
import wave
from pathlib import Path


CORPUS = {
    'short': ['请打开窗户'],
    'pause': ['先不要发送', '等我确认以后再继续'],
    'numbers': ['把会议改到十二月四日下午三点二十分'],
    'silence': [],
}


def main(directory):
    engine = ffi.CDLL('libespeak-ng.so.1')
    sample_rate = engine.espeak_Initialize(2, 0, None, 0)
    if sample_rate <= 0 or engine.espeak_SetVoiceByName(b'cmn') != 0:
        raise RuntimeError('eSpeak NG Mandarin voice unavailable')
    frames = []

    @ffi.CFUNCTYPE(ffi.c_int, ffi.POINTER(ffi.c_short), ffi.c_int, ffi.c_void_p)
    def collect(samples, count, events):
        if samples and count:
            frames.append(ffi.string_at(samples, count * 2))
        return 0

    engine.espeak_SetSynthCallback(collect)
    manifest = []
    for name, parts in CORPUS.items():
        frames.clear()
        frames.append(bytes(2 * sample_rate * 300 // 1000))
        for index, part in enumerate(parts):
            if index:
                frames.append(bytes(2 * sample_rate * 700 // 1000))
            text = part.encode('utf-8')
            status = engine.espeak_Synth(ffi.c_char_p(text), ffi.c_size_t(len(text) + 1),
                                         0, 1, 0, 1, None, None)
            if status != 0 or engine.espeak_Synchronize() != 0:
                raise RuntimeError(f'Could not synthesize {name}')
        frames.append(bytes(2 * sample_rate * 700 // 1000))
        pcm = b''.join(frames)
        with wave.open(str(directory / f'{name}.wav'), 'wb') as audio:
            audio.setparams((1, 2, sample_rate, 0, 'NONE', 'not compressed'))
            audio.writeframes(pcm)
        manifest.append({'name': name, 'text': ''.join(parts), 'durationMs': len(pcm) * 500 / sample_rate})
    (directory / 'corpus.json').write_text(json.dumps(manifest, ensure_ascii=False), encoding='utf-8')


if __name__ == '__main__':
    main(Path(sys.argv[1]))
