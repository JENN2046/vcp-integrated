import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import puppeteer from 'puppeteer';

const require = createRequire(import.meta.url);
const { coreFixture, host, localProvider } = require('../../../tests/native/fixtures/coreSingleHarness.cjs');
const desktop = resolve(dirname(fileURLToPath(import.meta.url)), '..');

async function until(action, label) {
    const stop = Date.now() + 25_000;
    while (Date.now() < stop) {
        const result = await action();
        if (result) return result;
        await delay(100);
    }
    throw new Error('Timed out: ' + label);
}

test('actual Electron VoiceChat submits to the selected formal Core Topic and reopens its history', { timeout: 90_000 }, async t => {
    const provider = await localProvider(t);
    const marks = {};
    let attempts = 0;
    const { chat } = host(provider);
    const executeTurn = chat.executeTurn.bind(chat);
    chat.executeTurn = (input, sink) => executeTurn({
        ...input, timelineTrace: {
            emit: name => { marks[name] ??= performance.now(); },
            nextAttempt: () => ++attempts,
            responses: new WeakMap(),
        },
    }, sink);
    const fixture = await coreFixture(t, chat, { modelCatalog: async () => ({
        status: 200, data: { purpose: 'chat', data: [{ id: 'synthetic' }] },
    }) });
    const admit = fixture.core.send.bind(fixture.core);
    let loseReceipt = false;
    fixture.core.send = async (...parameters) => {
        const result = await admit(...parameters);
        marks.coreAdmitted ??= performance.now();
        if (loseReceipt) {
            loseReceipt = false;
            throw Object.assign(new Error('Fixture suppressed response after admission'), { status: 503, code: 'FIXTURE_LOST_RECEIPT' });
        }
        return result;
    };
    const publish = fixture.core.runner.publish.bind(fixture.core.runner);
    fixture.core.runner.publish = (topic, name, data) => {
        if (name === 'delta' && data.textDelta) marks.firstText ??= performance.now();
        return publish(topic, name, data);
    };
    const { key, route, descriptor } = await fixture.define({
        ownerId: 'VoiceFixture', config: { name: '语音夹具', model: 'synthetic', streamOutput: true,
            systemPrompt: 'You are the isolated voice fixture.' }
    });
    const second = await fixture.define({ ownerId: descriptor.itemId, topicId: 'second' });
    const { token } = await fixture.pair('desktop', ['read', 'execute', 'config']);
    const reader = await fixture.mobile(['read']);
    const profile = await mkdtemp(join(tmpdir(), 'vlg-voice-electron-'));
    const env = {
        PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: profile,
        ...(process.env.DISPLAY && { DISPLAY: process.env.DISPLAY }),
        ...(process.env.XAUTHORITY && { XAUTHORITY: process.env.XAUTHORITY }),
        VCPCHAT_APP_DATA_DIR: profile, VCPCHAT_E2E_TEST: '1',
        VCPCHAT_LOCAL_CORE_WORKSPACE: fixture.workspace, VCPCHAT_CORE_REMOTE_ORIGIN: fixture.endpoint,
        VCPCHAT_CORE_DEVICE_TOKEN: token, NODE_EXTRA_CA_CERTS: fixture.certFile,
        PUPPETEER_SKIP_DOWNLOAD: '1',
    };
    const agentDirectory = join(profile, 'Agents', descriptor.itemId);
    await mkdir(agentDirectory, { recursive: true });
    await writeFile(join(agentDirectory, 'config.json'), JSON.stringify({
        id: descriptor.itemId, name: '语音夹具', model: 'synthetic', streamOutput: true,
        topics: [{ id: descriptor.topicId, name: 'Formal Voice Topic' }, { id: second.descriptor.topicId, name: 'Second topic' }],
        current_topic_id: descriptor.topicId,
    }));
    await writeFile(join(profile, 'settings.json'), JSON.stringify({
        enableDistributedServer: false, vcpServerUrl: provider.url, vcpApiKey: 'isolated-fixture',
        assistantEnabled: false,
    }));
    const electron = process.env.VOICE_R1_ELECTRON || require('electron');
    const child = spawn(electron, ['.', ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : []), '--mute-audio',
        '--remote-debugging-port=0', '--disable-background-networking', '--no-proxy-server',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'], { cwd: desktop, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const exited = once(child, 'exit');
    let logs = '';
    for (const pipe of [child.stdout, child.stderr]) pipe.on('data', chunk => { logs = (logs + chunk).slice(-18_000); });
    let browser;
    let step = 'boot';
    try {
        const endpoint = await until(() => {
            if (child.exitCode !== null) throw new Error('Electron exited');
            return readFile(join(profile, 'DevToolsActivePort'), 'utf8').then(raw => raw.split('\n')[0]).catch(() => null);
        }, 'Electron DevTools');
        browser = await puppeteer.connect({ browserURL: 'http://127.0.0.1:' + endpoint });
        const findPage = async suffix => (await browser.pages()).find(page => page.url().endsWith(suffix));
        const main = await until(() => findPage('/main.html'), 'main window');
        await main.waitForFunction(() => typeof window.chatAPI?.openVoiceChatWindow === 'function');
        const open = async (selected, previous) => {
            const result = await main.evaluate(data => window.chatAPI.openVoiceChatWindow(data), {
                agentId: selected.itemId, topicId: selected.topicId,
            });
            assert.deepEqual(result, { success: true });
            const page = await until(async () => (await browser.pages()).find(candidate =>
                candidate !== previous && !candidate.isClosed() && candidate.url().endsWith('/Voicechatmodules/voicechat.html')),
            'actual VoiceChat window');
            page.on('pageerror', error => { logs += '\nVoiceChat exception: ' + error.message; });
            await page.waitForFunction(() => document.querySelector('#sendMessageBtn')?.disabled === false &&
                document.querySelector('#voice-core-status')?.textContent.includes('已连接'), { timeout: 20_000 });
            return page;
        };
        const voice = await open(descriptor);
        step = 'submit from actual VoiceChat';
        let stream;
        provider.setReply((_body, response) => {
            response.setHeader('Content-Type', 'text/event-stream');
            response.write('data: {"choices":[{"delta":{"content":"正式回复："},"finish_reason":null}]}\n\n');
            stream = response;
        });
        await voice.type('#messageInput', '请打开窗户');
        await voice.click('#sendMessageBtn');
        await until(() => stream, 'native turn called isolated provider');
        await voice.waitForFunction(() => !document.querySelector('#voice-cancel-reply').disabled);
        await voice.evaluate(() => {
            window.voiceFixtureEvents = [];
            window.electronAPI.onVoiceCoreEvent(event => window.voiceFixtureEvents.push(event.type));
        });
        for (const observer of fixture.core.observers) observer.end();
        await voice.waitForFunction(() => window.voiceFixtureEvents?.includes('disconnected') &&
            document.querySelector('#voice-core-status').textContent.includes('已连接'), { timeout: 10_000 });
        step = 'stop audio and detach';
        await voice.click('#voice-stop-audio');
        await voice.click('#close-btn-voicechat');
        await until(async () => !(await findPage('/Voicechatmodules/voicechat.html')), 'VoiceChat closed');
        const work = fixture.core.store.db.prepare('SELECT id,status FROM works WHERE conversation_id=?').get(key);
        assert.equal(work.status, 'running');
        stream.end('data: {"choices":[{"delta":{"content":"窗户还关着。"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
        await until(() => fixture.core.store.work(work.id).status === 'completed', 'formal completion after close');
        const formal = await reader.call(route + '/messages');
        assert.ok(marks.context_assembled > marks.coreAdmitted && marks.firstText >= marks.context_assembled);
        assert.deepEqual(formal.messages.map(message => message.content), ['请打开窗户', '正式回复：窗户还关着。']);
        const reopened = await open(descriptor);
        step = 'reopened VoiceChat history';
        await reopened.waitForFunction(() => document.querySelector('#chatMessages')?.innerText.includes('窗户还关着。'));
        assert.equal(provider.calls.length, 1);
        assert.equal((await reader.call(second.route + '/messages')).messages.length, 0);
        step = 'switch bound topic';
        const switched = await open(second.descriptor, reopened);
        await until(() => reopened.isClosed(), 'previous topic window closed');
        assert.equal(await switched.$eval('#chatMessages', element => element.innerText), '');
        step = 'recover original receipt after response failure';
        provider.setReply((_body, response) => response.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '同一条回执。' }, finish_reason: 'stop' }],
        })));
        loseReceipt = true;
        await switched.type('#messageInput', '确认只发送一次');
        await switched.click('#sendMessageBtn');
        await switched.waitForFunction(() => document.querySelector('#voice-core-status').textContent.includes('发送未确认'));
        assert.equal(await switched.$eval('#messageInput', element => element.value), '确认只发送一次');
        await switched.click('#sendMessageBtn');
        await switched.waitForFunction(() => document.querySelector('#messageInput').value === '' &&
            document.querySelector('#chatMessages').innerText.includes('同一条回执。'));
        assert.deepEqual((await reader.call(second.route + '/messages')).messages.map(message => message.content),
            ['确认只发送一次', '同一条回执。']);
        assert.equal(provider.calls.length, 2);
        step = 'share main text history with VoiceChat';
        const fromMain = await main.evaluate(descriptor => window.chatAPI.prepareSharedSend({
            descriptor, message: { id: crypto.randomUUID(), role: 'user', content: '来自主聊天的文字' },
        }), second.descriptor);
        assert.equal(fromMain.core, true);
        await switched.waitForFunction(() => document.querySelector('#chatMessages').innerText.includes('来自主聊天的文字'));
        await until(() => fixture.core.store.work(fromMain.serverSession.executionId).status === 'completed', 'main text Work completed');
        step = 'explicit reply cancellation';
        provider.setReply((_body, response) => {
            response.setHeader('Content-Type', 'text/event-stream');
            response.write('data: {"choices":[{"delta":{"content":"等待停止"}}]}\n\n');
        });
        await switched.type('#messageInput', '请停止这条回复');
        await switched.click('#sendMessageBtn');
        await switched.waitForFunction(() => !document.querySelector('#voice-cancel-reply').disabled);
        await until(() => provider.calls.length === 4, 'cancellable turn dispatched');
        const cancellation = fixture.core.store.db.prepare('SELECT id FROM works WHERE conversation_id=? AND status=?')
            .get(second.key, 'running');
        assert.ok(cancellation);
        await switched.click('#voice-cancel-reply');
        await until(() => fixture.core.store.work(cancellation.id).status === 'cancelled', 'explicit Work cancellation');
        assert.equal(fixture.core.store.work(fromMain.serverSession.executionId).status, 'completed');
        t.diagnostic(JSON.stringify({ entry: 'actual sandboxed desktop VoiceChat', history: formal.messages.map(message => message.content),
            workAfterClose: work.status, providerCalls: provider.calls.length, otherTopicInitiallyEmpty: true, reconnected: true,
            switchedTopic: true, recoveredWithoutDuplicate: true, sharedWithMainText: true, explicitReplyCancelled: true,
            admissionToContextMs: marks.context_assembled - marks.coreAdmitted,
            contextToFirstTextMs: marks.firstText - marks.context_assembled }));
    } catch (error) {
        throw new Error(step + ': ' + error.message + '\n' + logs, { cause: error });
    } finally {
        browser?.disconnect();
        if (child.exitCode === null) child.kill();
        await exited.catch(() => {});
        await rm(profile, { recursive: true, force: true });
    }
});
