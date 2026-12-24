'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const root = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'media-'));
const ffmpeg = process.env.MediaRendererFfmpegPath || '/usr/bin/ffmpeg';
test.after(() => fs.rm(root, { recursive: true, force: true }));

test('G03 Chinese text with and without specified encoding in both FileOperator hosts', async () => {
    const filePath = path.join(root, 'text.txt');
    for (const dir of ['..', '../../desktop/VCPDistributedServer']) {
        const base = path.resolve(__dirname, dir);
        const { readFileRaw } = require(path.join(base, 'shared/fileKit/reader'));
        const read = encoding => {
            const output = execFileSync(process.execPath, [path.join(base, 'Plugin/FileOperator/FileOperator.js')], {
                input: JSON.stringify({ command: 'ReadFile', filePath, encoding }) + '\n',
                env: { HOME: root, TMPDIR: root, ALLOWED_DIRECTORIES: root },
                encoding: 'utf8', timeout: 15000
            });
            return JSON.parse(output.trim().split('\n').at(-1));
        };
        for (const [encoding, hex] of [['gb18030', 'd6d0cec4'], ['big5', 'a4a4a4e5']]) {
            await fs.writeFile(filePath, Buffer.from(hex, 'hex'));
            assert.equal((await readFileRaw(filePath, { encoding })).text, '中文');
            const result = read(encoding);
            assert.equal(result.status, 'success', result.error);
            assert.match(JSON.stringify(result.result.content), /中文/);
        }
        assert.match(read().error, /指定 encoding/);
        await fs.writeFile(filePath, '正常文本');
        assert.match(JSON.stringify(read().result.content), /正常文本/);
    }
});

test('G03 synthetic ScreenPilot, actual mini resize, no full image after failure',
    { skip: !process.env.MediaRendererFfmpegPath }, async () => {
        const sharp = require('sharp');
        const capture = require('../Plugin/CapturePreprocessor/CapturePreprocessor');
        const frame = await sharp({ create: { width: 160, height: 100, channels: 3, background: '#a36480' } }).png().toBuffer();
        let source = 'data:image/png;base64,' + frame.toString('base64');
        capture.initialize({}, { pluginManager: {
            getPlugin: () => ({ isDistributed: true, serverId: 'synthetic' }),
            processToolCall: async () => ({ content: [{ type: 'image_url', image_url: {
                url: source
            } }] })
        } });
        const render = () => capture.processMessages([{ role: 'system', content: '{{VCPScreenShotMini}}' },
            { role: 'user', content: 'keep text' }]);
        const result = await render();
        const output = Buffer.from(result[1].content[1].image_url.url.split(',')[1], 'base64');
        const meta = await sharp(output).metadata();
        assert.deepEqual([meta.width, meta.height], [80, 50]);
        source = 'data:image/webp;base64,' + (await sharp(frame).webp().toBuffer()).toString('base64');
        const jpeg = (await render())[1].content[1].image_url.url;
        assert.match(jpeg, /^data:image\/jpeg;base64,/);
        assert.equal((await sharp(Buffer.from(jpeg.split(',')[1], 'base64')).metadata()).format, 'jpeg');
        process.env.MediaRendererFfmpegPath = path.join(root, 'missing');
        try {
            const failed = await render();
            assert.equal(failed[1].content.length, 1);
            assert.match(failed[1].content[0].text, /keep text.*缩图失败.*ENOENT/s);
        } finally {
            process.env.MediaRendererFfmpegPath = ffmpeg;
        }
    });

test('G03 isolated headless Chrome and FFmpeg produce PNG, GIF, MP4',
    { skip: !process.env.VCP_TEST_MEDIA_CHROME }, async () => {
        const launcher = path.join(root, 'chrome');
        await fs.writeFile(launcher, [
            '#!/bin/sh',
            'exec "$VCP_TEST_MEDIA_CHROME" --disable-background-networking --disable-sync --disable-component-update ' +
            '--no-first-run --metrics-recording-only --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE localhost" "$@"'
        ].join('\n'), { mode: 0o700 });
        Object.assign(process.env, {
            VCP_BROWSER_RUNTIME_ENABLED: 'true', VCP_BROWSER_HEADLESS: 'true', VCP_BROWSER_LOAD_VCPCHROME: 'false',
            VCP_BROWSER_EXECUTABLE_PATH: launcher, VCP_BROWSER_PROFILE_DIR: path.join(root, 'profile'),
            VCP_BROWSER_REMOTE_DEBUGGING_PORT: '0', PROJECT_BASE_PATH: root, PORT: '45612',
            IMAGESERVER_IMAGE_KEY: 'synthetic', IMAGESERVER_FILE_KEY: 'synthetic'
        });
        const renderer = require('../Plugin/MediaRenderer/MediaRenderer');
        const runtime = require('../modules/browserRuntimeManager');
        const render = format => renderer.processToolCall({
            width: 160, height: 100, format, durationMs: 1000, fps: 4,
            html: '<body style="background:#2751aa"><script>window.__MEDIA_RENDERER_RENDER_FRAME__=(_,i)=>document.body.style.background=i%2?"#a34728":"#2751aa"</script></body>'
        });
        try {
            renderer.initialize({ FfmpegPath: ffmpeg });
            for (const format of ['png', 'gif', 'mp4']) {
                const result = await render(format);
                assert.equal(result.status, 'success', result.error);
                const file = result.result.details.artifacts[0].outputPath;
                const probe = JSON.parse(execFileSync('/usr/bin/ffprobe', ['-v', 'error', '-count_frames',
                    '-show_entries', 'stream=width,height,codec_name,nb_read_frames', '-of', 'json', file]));
                const stream = probe.streams[0];
                console.log(format, stream);
                assert.deepEqual([stream.width, stream.height, Number(stream.nb_read_frames)],
                    [160, 100, format === 'png' ? 1 : 4]);
            }
            renderer.initialize({ FfmpegPath: path.join(root, 'missing') });
            assert.match((await render('gif')).error, /FFmpeg 不可用/);
            assert.equal((await render('png')).status, 'success');
        } finally {
            renderer.shutdown();
            await runtime.closeManagedBrowser();
        }
    });
