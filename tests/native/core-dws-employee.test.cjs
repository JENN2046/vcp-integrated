'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { BOX, coreFixture, host, localProvider } = require('./fixtures/coreSingleHarness.cjs');
const exec = promisify(execFile);
const { setTimeout: delay } = require('node:timers/promises');

// The transport probe invokes the actual CLI. Its subprocess budget is 15 s,
// longer than the shared in-process Core polling helper's 2.5 s budget.
async function wait(predicate, label = 'DWS fixture state') {
    const deadline = Date.now() + 18000;
    do {
        if (await predicate()) return;
        await delay(25);
    } while (Date.now() < deadline);
    throw Error('Timed out waiting for ' + label);
}
// The pinned real CLI can detach a CLITRACK sender whose cache writes outlive
// its command. Telemetry is not part of these loopback protocol fixtures.
const officialFixtureEnv = { DO_NOT_TRACK: '1' };
async function assertNoDetachedTelemetry(configDir) {
    await assert.rejects(fs.lstat(path.join(configDir, '.cache', 'dws', 'clitrack')), { code: 'ENOENT' });
}
const profile = 'corp:employee';
const sha = value => createHash('sha256').update(value).digest('hex');
const protocol = { protocolVersion: 1, agentUuid: 'fixture-agent', dwsProfile: profile, bindingRevision: 1 };
const binding = { schemaVersion: 1, agentUuid: protocol.agentUuid, dwsProfile: profile, operatorOpenDingTalkId: 'Doperator',
    channel: 'dsh', bindingRevision: 1, bindingState: 'bound', desiredState: 'running',
    runtimeBindingId: 'fixture-binding', deviceId: 'fixture-device' };

async function fixtureBinding(directory) {
    const config = path.join(directory, 'digital-employees');
    const hashed = sha(profile);
    const runtime = path.join(config, 'employee-' + hashed);
    const receipt = path.join(config, hashed + '.json');
    await fs.mkdir(runtime, { recursive: true, mode: 0o700 });
    await fs.writeFile(receipt, JSON.stringify(binding), { mode: 0o600 });
    await fs.writeFile(path.join(runtime, 'adapter.json'), JSON.stringify({
        binding, selfOpenDingTalkId: 'Dself', selfIdentityProfile: profile
    }), { mode: 0o600 });
    return { runtime, receipt };
}

async function officialBinary() {
    const directory = process.env.VCP_NHC_DWS_DIR;
    if (!directory) return null;
    assert.ok(path.isAbsolute(directory));
    const binary = path.join(directory, 'dws');
    assert.equal(sha(await fs.readFile(binary)), 'c07aac14696872187c1382977190e13a5c2fce97cdee35c469dca2e57f5df77e');
    return binary;
}

async function installWireFixture(directory, official, png) {
    const executable = path.join(directory, 'test-dws');
    await fs.writeFile(path.join(directory, 'media.png'), png);
    await fs.writeFile(executable, '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const p = require('node:path');
const dir = ${JSON.stringify(directory)}, official = ${JSON.stringify(official)};
const args = process.argv.slice(2);
const get = flag => args[args.indexOf(flag) + 1];
const out = v => process.stdout.write(JSON.stringify(v) + '\\n');
if (args.includes('consume')) {
    process.stderr.write('[event] ready\\n');
    setTimeout(() => process.stderr.write('[event] transport {"state":"connected","observed":true}\\n'), 40);
    const events = p.join(dir, 'events.ndjson');
    let consumed = 0;
    const handle = setInterval(() => {
        if (!fs.existsSync(events)) return;
        const messages = fs.readFileSync(events, 'utf8');
        process.stdout.write(messages.slice(consumed));
        consumed = messages.length;
    }, 30);
    process.stdin.resume();
    process.stdin.once('end', () => clearInterval(handle));
} else if (args.includes('+messages-reply')) {
    let text = '';
    process.stdin.on('data', value => text += value);
    process.stdin.on('end', () => {
        fs.appendFileSync(p.join(dir, 'delivery'), JSON.stringify({ text, args }) + '\\n');
        if (official) {
            const child = spawn(official, ['--token', 'nhc-synthetic-token', ...args], { stdio: ['pipe', 'inherit', 'inherit'] });
            child.stdin.end(text);
            child.on('close', code => process.exitCode = code === null ? 1 : code);
            return;
        }
        if (get('--message-id') === 'unknown') { process.exitCode = 1; return; }
        out({ deliveryStatus: 'delivered', openMessageId: 'fixture-reply', conversationId: get('--group'), idempotencyKey: get('--idempotency-key') });
    });
} else if (args.includes('download-media')) {
    fs.appendFileSync(p.join(dir, 'media-audit'), JSON.stringify({
        message: get('--message-id'), conversation: get('--open-conversation-id'), media: get('--resource-id')
    }) + '\\n');
    if (get('--open-conversation-id') === 'not-authorized') process.exit(3);
    fs.copyFileSync(p.join(dir, 'media.png'), get('--output'));
    out({ success: true });
} else if (official) {
    const child = spawn(official, args, { stdio: 'inherit' });
    child.on('close', code => process.exitCode = code === null ? 1 : code);
} else if (args.includes('capabilities')) {
    out({ protocolVersion: 1, capabilities: { chatDelivery: true, bindingAccessPolicy: true } });
} else if (args.includes('binding')) {
    process.stdin.resume();
    process.stdin.once('end', () => out(${JSON.stringify({ ...protocol, channel: 'dsh', bindingState: 'bound',
        desiredState: 'running', selfOpenDingTalkId: 'Dself', accessPolicy: 'platform' })}));
} else {
    process.stderr.write('[employee] leased\\n');
    process.stdin.resume();
    process.stdin.once('end', () => out({status: 'released', agentUuid: 'fixture-agent', dwsProfile: 'corp:employee'}));
}
`, { mode: 0o700 });
    return executable;
}

function event(message, fields = {}) {
    return { type: 'user_im_message_receive_o2o_all', event_id: 'event-' + message, message_id: message,
        conversation_id: 'direct-a', sender_open_dingtalk_id: 'Dperson', content: '桃花桃花', ...fields };
}

test('DWS private IPC, original Kaka Work, scoped history, image, replay and unknown delivery', async t => {
    // Register the independent timer cleanup before the Core/transport hooks.
    // A failed DWS assertion must not leave AgentAssistant's interval alive
    // and turn a useful assertion failure into a CI step timeout.
    let assistant, assistantConfig;
    t.after(async () => {
        try { await assistant?.shutdown(); }
        finally { if (assistantConfig) await fs.rm(assistantConfig, { force: true }); }
    });
    const root = await fs.mkdtemp('/tmp/nhc-');
    const configDir = path.join(root, 'dws');
    const socket = path.join(root, 'ipc', 'control.sock');
    const { receipt, runtime } = await fixtureBinding(configDir);
    const sharp = require(BOX + '/node_modules/sharp');
    const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#ff0000' } }).png().toBuffer();
    const official = await officialBinary();
    const binary = await installWireFixture(configDir, official, png);
    const lookedUp = [], sentByDws = [];
    const wire = require('node:http').createServer(async (req, res) => {
        if (req.method !== 'POST') { res.writeHead(404).end(); return; }
        let body = '';
        for await (const chunk of req) body += chunk;
        const { id, params } = JSON.parse(body);
        let data;
        if (params.name === 'list_messages_by_ids') {
            const messageId = params.arguments.openMsgIds[0];
            lookedUp.push(messageId);
            data = { messages: [{ openMessageId: messageId, openConversationId: ['wrong-target', 'group-img', 'group-other', 'group-renamed'].includes(messageId) ? 'group-b' : 'direct-a',
                senderOpenDingTalkId: 'Dperson' }] };
        } else if (params.name === 'send_personal_message') {
            const quote = JSON.parse(params.arguments.content);
            sentByDws.push(quote);
            data = { openMessageId: 'reply-' + quote.referenceOpenMessageId,
                status: quote.referenceOpenMessageId === 'unknown' ? 'processing' : 'delivered' };
        } else { res.writeHead(404).end(); return; }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ success: true, data }) }] } }));
    });
    await new Promise(resolve => wire.listen(0, '127.0.0.1', resolve));
    await fs.writeFile(path.join(configDir, 'profiles.json'), JSON.stringify({
        version: 2, currentProfile: profile, profiles: [{ name: 'fixture', corpId: 'corp', userId: 'employee', status: 'active' }]
    }));
    const origin = 'http://127.0.0.1:' + wire.address().port;
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const manager = require(BOX + '/modules/agentManager');
    manager.setAgentDir(root);
    manager.agentMap.set('Kaka', 'Kaka.txt');
    await fs.writeFile(path.join(root, 'Kaka.txt'), 'Kaka native identity for NHC fixture');
    const f = await coreFixture(t, chat, { root, agentManager: manager });
    t.after(() => { wire.closeAllConnections(); return new Promise(resolve => wire.close(resolve)); });
    const { DwsEmployee } = require(BOX + '/core/dwsEmployee');
    const config = { name: 'Kaka', model: 'synthetic', systemPrompt: '{{agent:Kaka}}' };
    await f.core.local.defineAgent('kaka', { version: 0, config }, () => {});
    const seed = await f.define({ ownerId: 'kaka', config });
    let dws = new DwsEmployee(f.core, { agentUuid: protocol.agentUuid, profile, binary, configDir, socket,
        owner: 'kaka', seed: seed.key, storageId: f.core.store.storageId,
        childEnv: { ...officialFixtureEnv, DINGTALK_CHAT_MCP_URL: origin + '/chat', DWS_CHAT_MCP_URL: origin + '/chat',
            DINGTALK_IM_MCP_URL: origin + '/im', DWS_IM_MCP_URL: origin + '/im',
            DWS_TRUSTED_DOMAINS: '127.0.0.1', HTTP_PROXY: origin, HTTPS_PROXY: origin, NO_PROXY: '127.0.0.1' } });
    f.core.dws = dws;
    dws.listen();
    await wait(() => dws.server.listening);
    const ctl = async (operation, action, overrides) => {
        const command = path.join(BOX, 'bin', 'dsh-dingtalk');
        const child = require('node:child_process').spawn(process.execPath, [command, 'digital-employee', operation, '--stdin', '--json'],
            { env: { VCP_DWS_SOCKET: socket } });
        return require(BOX + '/modules/dwsCliProcess').childResult(child, JSON.stringify({
            ...protocol, ...(action ? { action } : { schemaVersion: 1, operatorOpenDingTalkId: binding.operatorOpenDingTalkId }), ...overrides
        }));
    };
    await assert.rejects(ctl('register', null, { dwsProfile: 'wrong:profile' }));
    assert.equal((await ctl('register')).status, 'created');
    const guard = path.join(runtime, 'lease-guard.json');
    await fs.writeFile(guard, JSON.stringify({ agentUuid: protocol.agentUuid, revision: 1, runtimeInstanceId: 'unknown-fixture-instance' }));
    assert.equal((await ctl('runtime', 'status')).runtimeState, 'unknown');
    assert.equal((await ctl('runtime', 'start')).released, false, 'a new host must not replace the old guard');
    assert.equal(JSON.parse(await fs.readFile(guard, 'utf8')).runtimeInstanceId, 'unknown-fixture-instance');
    await fs.unlink(guard);
    const status = await ctl('runtime', 'start');
    assert.equal(status.transportReady, true);
    assert.equal(status.executorReady, true);
    assert.ok(status.runtimeInstanceId);
    if (official) {
        const { randomUUID } = require('node:crypto');
        const duplicateLease = exec(official, ['--profile', profile, 'dingtalk-tag', 'connect', '--channel', 'dsh',
            '--agent-uuid', protocol.agentUuid, '--local-lease', '--binding-revision', '1', '--runtime-instance-id',
            randomUUID(), '--yes', '--format', 'json'], { timeout: 350, env: {
            ...officialFixtureEnv, HOME: configDir, DWS_CONFIG_DIR: configDir, DWS_KEYCHAIN_DIR: path.join(configDir, 'keychain'),
            PATH: '/usr/bin:/bin', CI: '1', HTTP_PROXY: origin, HTTPS_PROXY: origin, NO_PROXY: '127.0.0.1'
        } });
        await assert.rejects(duplicateLease, error => !error.stderr.includes('[employee] leased'));
        assert.equal(JSON.parse(await fs.readFile(guard, 'utf8')).runtimeInstanceId, status.runtimeInstanceId);
    }
    await fs.appendFile(path.join(configDir, 'events.ndjson'), JSON.stringify(event('first')) + '\n');
    let workId;
    await wait(() => {
        const row = f.core.store.db.prepare("SELECT id, external_delivery_json FROM works WHERE json_extract(external_source_json,'$.message')='first'").get();
        workId = row?.id;
        const delivery = row?.external_delivery_json && JSON.parse(row.external_delivery_json);
        assert.notEqual(delivery?.state, 'unknown', 'first reply was not confirmed by the official CLI');
        return delivery?.state === 'confirmed';
    }, 'first native Work and confirmed DWS reply');
    assert.equal(provider.calls.length, 1);
    assert.match(JSON.stringify(provider.calls[0].messages), /Kaka native identity/);
    assert.equal(await dws.ingest(event('first', { event_id: 'redelivered' })), workId);
    await assert.rejects(dws.ingest(event('first', { content: 'changed' })), { code: 'DWS_EVENT_CONFLICT' });
    assert.equal(await dws.ingest(event('self', { sender_open_dingtalk_id: 'Dself' })), undefined);
    assert.equal(await dws.ingest(event('normal-group', { type: 'user_im_message_receive_group_all' })), undefined);
    const row = f.core.store.work(workId);
    assert.throws(() => f.core.topic(f.core.local.actor, f.core.workspace, row.conversation_id, 'read'), { code: 'CORE_TOPIC_NOT_FOUND' });
    assert.ok(!f.core.local.allTopicRows().some(topic => topic.id === row.conversation_id));
    const diaryRoot = path.join(root, 'native-diaries');
    for (const [folder, text] of [['SharedScope', 'authorized reminder'], ['PrivateScope', 'private reminder']]) {
        await fs.mkdir(path.join(diaryRoot, folder), { recursive: true });
        await fs.writeFile(path.join(diaryRoot, folder, 'note.txt'), text);
    }
    await fs.writeFile(path.join(f.core.directory || f.directory, 'native-capability-grants.json'), JSON.stringify({
        version: 1, workspace: f.core.workspace, agents: { kaka: { diaries: ['SharedScope', 'PrivateScope'] } }
    }), { mode: 0o600 });
    dws.config.resources = { diaries: ['SharedScope'] };
    const native = require(BOX + '/modules/requestExecutionContext');
    const { createWorkAuthority } = require(BOX + '/core/nativeCapabilityGrants');
    const processor = new (require(BOX + '/Plugin/RAGDiaryPlugin/DirectDiaryTextProcessor'))();
    processor.setDailyNoteRootPath(diaryRoot);
    const runDiary = (grants, fence, text) => native.runCoreTurn({
        workId, signal: new AbortController().signal, fence,
        coreNativeAuthority: createWorkAuthority(grants, f.workspace, 'kaka', fence, { kind: 'owner', alias: 'Kaka' })
    }, () => processor.processContent(text));
    const acceptedTopic = f.core.resolveAcceptedTopic(row);
    const fence = () => dws.assertActor(acceptedTopic.actor);
    assert.match(await runDiary(f.core.readNativeGrants, () => {}, '{{SharedScope日记本}}'), /authorized reminder/);
    assert.match(await runDiary(f.core.grantsForTopic(acceptedTopic), fence, '{{SharedScope日记本}}'), /authorized reminder/);
    assert.equal(await runDiary(f.core.grantsForTopic(acceptedTopic), fence, '{{PrivateScope日记本}}'), '');
    assert.match(await runDiary(f.core.readNativeGrants, () => {}, '{{PrivateScope日记本}}'), /private reminder/);

    const group = await dws.ingest(event('group-img', { type: 'user_im_message_receive_at', conversation_id: 'group-b',
        sender: '同名\n同事', content: '松柏松柏 请描述图 [图片消息](mediaId=asset)' }));
    await wait(() => f.core.store.work(group)?.status === 'completed');
    assert.notEqual(f.core.store.work(group).conversation_id, row.conversation_id);
    assert.match(JSON.stringify(provider.calls.at(-1)), /image_url/);
    const groupRow = f.core.store.work(group);
    const groupInput = f.core.store.history(groupRow).find(message => message.id === groupRow.user_message_id);
    assert.equal(groupInput.name, '同名 同事');
    assert.equal(groupInput.content, '松柏松柏 请描述图 [图片消息](mediaId=asset)');
    const firstSpeaker = groupInput.externalSpeaker.id;
    assert.match(firstSpeaker, /^dws_[a-f0-9]{24}$/);
    const otherSpeakerWork = await dws.ingest(event('group-other', { type: 'user_im_message_receive_at',
        conversation_id: 'group-b', sender: '同名 同事', sender_open_dingtalk_id: 'Danother', content: '另一位同事的内容' }));
    await wait(() => f.core.store.work(otherSpeakerWork)?.status === 'completed', 'same display name, distinct group participant');
    const otherGroupRow = f.core.store.work(otherSpeakerWork);
    assert.equal(otherGroupRow.conversation_id, groupRow.conversation_id);
    const speakerMessages = provider.calls.at(-1).messages.filter(message => message.role === 'user');
    const otherInput = f.core.store.history(otherGroupRow).find(message => message.id === otherGroupRow.user_message_id);
    assert.notEqual(otherInput.externalSpeaker.id, firstSpeaker);
    assert.match(JSON.stringify(speakerMessages[0].content), new RegExp(firstSpeaker));
    assert.match(JSON.stringify(speakerMessages[1].content), new RegExp(otherInput.externalSpeaker.id));
    assert.match(JSON.stringify(speakerMessages[1].content), /同名 同事/);
    const renamed = await dws.ingest(event('group-renamed', { type: 'user_im_message_receive_at',
        conversation_id: 'group-b', sender: '新的名字', content: '回到第一位发言者' }));
    await wait(() => f.core.store.work(renamed)?.status === 'completed', 'rename preserves actor identity');
    const latestSpeaker = provider.calls.at(-1).messages.filter(message => message.role === 'user').at(-1);
    assert.match(JSON.stringify(latestSpeaker.content), new RegExp(firstSpeaker));
    assert.match(JSON.stringify(latestSpeaker.content), /新的名字/);
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages), /Danother|Dperson/);
    const quoted = await dws.ingest(event('quoted', {
        quoted_message: { conversation_id: 'direct-a', message_id: 'first',
            sender: 'Dperson', content: '[图片消息](mediaId=old-asset)' }
    }));
    await wait(() => f.core.store.work(quoted)?.status === 'completed', 'quoted image reaches Kaka');
    assert.match(JSON.stringify(provider.calls.at(-1)), /image_url/);
    const forwarded = await dws.ingest(event('forwarded', {
        forward_messages: [{ conversation_id: 'not-authorized', message_id: 'private-id',
            content: '[图片消息](mediaId=forwarded-image)' }]
    }));
    await wait(() => f.core.store.work(forwarded)?.status === 'completed', 'forwarded image uses outer message');
    const audit = (await fs.readFile(path.join(configDir, 'media-audit'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.deepEqual(audit.find(entry => entry.media === 'forwarded-image'), {
        media: 'forwarded-image', conversation: 'direct-a', message: 'forwarded'
    });
    await assert.rejects(dws.ingest(event('cross-quote', {
        quoted_message: { conversation_id: 'not-authorized', message_id: 'private-id', content: '[图片消息](mediaId=private-image)' }
    })), { code: 'DWS_PROCESS_UNCONFIRMED' });
    await fs.writeFile(path.join(configDir, 'media.png'), 'not an image');
    await assert.rejects(dws.ingest(event('invalid-media', { content: '[图片消息](mediaId=invalid)' })));
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM works WHERE json_extract(external_source_json,'$.message')='invalid-media'").get().n, 0);
    if (process.env.VCP_CORE_CDS_BINARY) {
        const actor = dws.acceptedActor(row);
        const topic = f.core.resolveAcceptedTopic(row);
        const windows = await f.core.searchMemories(topic, actor, { query: '桃花' });
        assert.ok(windows.windows.length, JSON.stringify(windows));
        assert.ok(windows.windows.every(window => window.topicId === topic.key));
        const otherWork = f.core.store.work(group);
        const otherTopic = f.core.resolveAcceptedTopic(otherWork);
        const other = await f.core.searchMemories(otherTopic, dws.acceptedActor(otherWork), { query: '松柏' });
        assert.ok(other.windows.length);
        assert.ok(other.windows.every(window => window.topicId === otherTopic.key));
        assert.deepEqual((await f.core.searchMemories(topic, actor, { query: '松柏' })).windows, []);
    }
    const manifest = require(path.resolve(__dirname, '../../apps/desktop/VCPDistributedServer/Plugin/TopicMemo/plugin-manifest.json'));
    const plugins = chat.config.pluginManager.plugins;
    plugins.set(manifest.name, { ...manifest, pluginType: 'distributed' });
    t.after(() => plugins.delete(manifest.name));
    let toolRound = 0;
    provider.setReply((_body, res) => {
        const content = toolRound++ === 0 ? [
            '<<<[TOOL_REQUEST]>>>', 'tool_name:「始」TopicMemo「末」,', 'command:「始」GetTopicContent「末」,',
            'maid:「始」Kaka「末」,', 'topic_id:「始」' + row.conversation_id + '「末」', '<<<[END_TOOL_REQUEST]>>>'
        ].join('\n') : 'scope result';
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
    const toolWork = await dws.ingest(event('tool'));
    await wait(() => f.core.store.work(toolWork)?.status === 'completed');
    assert.equal(f.core.store.db.prepare("SELECT status FROM work_invocations WHERE work_id=? AND plugin_name='TopicMemo'").get(toolWork).status, 'returned');
    assert.match(JSON.stringify(provider.calls.at(-1).messages), /桃花/);
    const aaDir = path.join(BOX, 'Plugin', 'AgentAssistant');
    const aaConfig = path.join(aaDir, 'config.json');
    await fs.writeFile(aaConfig, JSON.stringify({
        delegationMaxRounds: 2, delegationTimeout: 60000,
        agents: [{ baseName: 'NHC', modelId: 'dws-child', chineseName: 'NHC delegate', systemPrompt: 'Isolated delegation.' }]
    }), { flag: 'wx' });
    assistantConfig = aaConfig;
    assistant = require(path.join(aaDir, 'AgentAssistant'));
    assistant.initialize({ PORT: '1', Key: 'fixture-key' }, {});
    plugins.set('AgentAssistant', { name: 'AgentAssistant', pluginType: 'hybridservice', communication: { protocol: 'direct' } });
    chat.config.pluginManager.serviceModules.set('AgentAssistant', { module: assistant });
    plugins.set('NHCChildTool', { name: 'NHCChildTool', pluginType: 'hybridservice', communication: { protocol: 'direct' } });
    chat.config.pluginManager.serviceModules.set('NHCChildTool', { module: { async processToolCall() {
        return 'isolated child tool result';
    } } });
    const toolText = (name, fields) => ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」' + name + '「末」,',
        ...Object.entries(fields).map(([key, value]) => key + ':「始」' + value + '「末」,'), '<<<[END_TOOL_REQUEST]>>>'].join('\n');
    let parentRound = 0, childTurns = 0;
    provider.setReply((body, res) => {
        const content = body.model === 'dws-child'
            ? (++childTurns === 1 ? toolText('NHCChildTool', {}) : '[[Flowlock::Complete]]\nprivate child proof')
            : parentRound++ === 0 ? toolText('AgentAssistant', {
                agent_name: 'NHC delegate', task_delegation: 'true', prompt: 'Use the isolated child tool.'
            }) : 'parent reply';
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
    const delegate = await dws.ingest(event('delegate'));
    let task;
    await wait(async () => {
        const work = f.core.store.work(delegate);
        if (work.status !== 'completed') return false;
        [task] = await f.core.runner.agentAssistant.list(work);
        return task?.state === 'completed';
    }, 'native DWS AA delegation');
    assert.equal(childTurns, 2);
    assert.equal(f.core.store.db.prepare("SELECT count(*) AS n FROM work_invocations WHERE plugin_name='NHCChildTool'").get().n, 0);
    assert.match(f.core.runner.agentAssistant.result(f.core.store.work(delegate), task.id).content, /private child proof/);
    const unknown = await dws.ingest(event('unknown'));
    await wait(() => f.core.store.work(unknown)?.external_delivery_json?.includes('"unknown"'));
    assert.equal(f.core.store.work(unknown).status, 'completed');
    await dws.ingest(event('unknown', { event_id: 'again' }));
    const sent = (await fs.readFile(path.join(configDir, 'delivery'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(sent.filter(item => item.args.includes('unknown')).length, 1);
    if (official) {
        assert.ok(lookedUp.includes('first'));
        assert.equal(sentByDws.filter(reply => reply.referenceOpenMessageId === 'unknown').length, 1);
        assert.equal(sentByDws.find(reply => reply.referenceOpenMessageId === 'first').content, 'core reply');
        assert.equal(JSON.parse(f.core.store.work(unknown).external_delivery_json).messageId, 'reply-unknown');
        const mismatch = await dws.ingest(event('wrong-target'));
        await wait(() => f.core.store.work(mismatch)?.external_delivery_json?.includes('"unknown"'));
        assert.ok(lookedUp.includes('wrong-target'));
        assert.ok(!sentByDws.some(reply => reply.referenceOpenMessageId === 'wrong-target'));
    }

    f.core.runner.scheduled = true;
    const queued = await dws.ingest(event('queued'));
    await fs.rename(receipt, receipt + '.held');
    f.core.runner.recoverExternal();
    assert.equal(f.core.store.work(queued).status, 'queued');
    await fs.rename(receipt + '.held', receipt);
    f.core.runner.scheduled = false;
    f.core.runner.recoverExternal();
    await wait(() => f.core.store.work(queued)?.status === 'completed');
    f.core.runner.scheduled = true;
    const cancelled = await dws.ingest(event('cancel'));
    const actor = dws.acceptedActor(f.core.store.work(cancelled));
    assert.throws(() => f.core.store.control(row.conversation_id, 'another-principal', 'cancel-fixture', cancelled, 'cancel'),
        { code: 'WORK_CONTROL_FORBIDDEN' });
    assert.equal(f.core.store.control(row.conversation_id, actor.principal, 'cancel-fixture', cancelled, 'cancel').status, 'cancelled');
    const pending = await dws.ingest(event('pending-final'));
    const beforeExit = dws.instance;
    assert.equal(dws.worker.kill('SIGKILL'), true);
    await wait(() => dws.status(1).released, 'dead Consumer drains and releases only its original lease');
    const afterExit = await ctl('runtime', 'status');
    assert.equal(afterExit.runtimeState, 'stopped');
    assert.equal(afterExit.transportReady, false);
    assert.equal(afterExit.executorReady, false);
    assert.equal(afterExit.runtimeInstanceId, beforeExit);
    assert.equal(dws.authority(row), true);
    assert.equal(f.core.store.work(pending).status, 'queued');
    const restarted = await ctl('runtime', 'start');
    assert.equal(restarted.transportReady, true);
    assert.notEqual(restarted.runtimeInstanceId, beforeExit);
    const stopped = await ctl('runtime', 'stop');
    assert.equal(stopped.runtimeInstanceId, restarted.runtimeInstanceId);
    assert.equal(stopped.released, true);
    assert.equal(dws.authority(row), true);
    await ctl('runtime', 'release');
    assert.equal(dws.authority(row), true, 'host release precedes the official unbind receipt');
    await fs.rename(receipt, receipt + '.held');
    f.core.store.db.prepare("UPDATE works SET status='running',dispatched=1 WHERE id=?").run(pending);
    f.core.store.saveFinal(f.core.store.work(pending), 'saved official final');
    const restoredCore = await f.restart({ dwsEmployee: dws.config });
    dws = restoredCore.dws;
    assert.equal(restoredCore.store.work(pending).status, 'running');
    assert.match(restoredCore.store.work(pending).pending_final_json, /saved official final/);
    await fs.rename(receipt + '.held', receipt);
    dws.listen();
    await wait(() => dws.server.listening);
    assert.equal((await ctl('runtime', 'start')).transportReady, true);
    await wait(() => restoredCore.store.work(pending).status === 'completed', 'original pending final recovered');
    await dws.ingest(event('unknown', { event_id: 'restart-replay' }));
    assert.equal(JSON.parse(restoredCore.store.work(unknown).external_delivery_json).state, 'unknown');
    assert.equal((await fs.readFile(path.join(configDir, 'delivery'), 'utf8')).split('unknown').length - 1, 1);
    // Inject the durable state left by a crash after reservation and before the CLI result.
    const held = restoredCore.store.db.prepare("UPDATE works SET external_delivery_json=? WHERE id=? AND external_delivery_json IS NULL")
        .run(JSON.stringify({ key: 'held-original-key', state: 'dispatching' }), pending);
    assert.equal(held.changes, 1);
    await dws.ingest(event('pending-final', { event_id: 'held-replay' }));
    assert.equal(JSON.parse(restoredCore.store.work(pending).external_delivery_json).key, 'held-original-key');
    assert.doesNotMatch(await fs.readFile(path.join(configDir, 'delivery'), 'utf8'), /pending-final/);
    f.core.runner.scheduled = true;
    const revoked = await dws.ingest(event('revoked'));
    await ctl('runtime', 'stop');
    await fs.writeFile(receipt, JSON.stringify({ ...binding, bindingRevision: 2, bindingState: 'unbound', desiredState: 'stopped' }));
    f.core.runner.scheduled = false;
    f.core.runner.recoverExternal();
    assert.equal(f.core.store.work(revoked).status, 'cancelled');
    assert.equal(f.core.store.work(workId).status, 'completed');
    if (official) await assertNoDetachedTelemetry(configDir);
});

test('official v1.0.71 DWS Tool discovery, preview and confirmation boundary', async t => {
    const binary = await officialBinary();
    if (!binary) return t.skip('Run scripts/test-nhc-isolated.sh with the verified release archives');
    const configDir = await fs.mkdtemp('/tmp/nhc-tool-');
    t.after(() => fs.rm(configDir, { recursive: true, force: true }));
    const tool = require(BOX + '/Plugin/DWS/DWS').createTool({ binary, configDir, profile, childEnv: officialFixtureEnv });
    const todo = await tool.execute({ command: 'Schema', cliPath: 'todo task list' });
    assert.equal(todo.effect, 'read');
    const preview = await tool.execute({ command: 'Preview', cliPath: 'todo task list', parameters: { size: '2' } });
    assert.equal(preview.dry_run, true);
    assert.equal(preview.arguments.pageSize, '2');
    const publish = { cliPath: 'dingtalk-tag manage publish', parameters: { 'agent-uuid': 'fixture-agent' } };
    assert.equal((await tool.execute({ ...publish, command: 'Preview' })).executed, false);
    await assert.rejects(tool.execute({ ...publish, command: 'Execute' }), /DWS_CONFIRMATION_REQUIRED/);
    await assert.rejects(tool.execute({ ...publish, command: 'ExecuteConfirmed' }), { code: 'CORE_TRUSTED_APPROVAL_REQUIRED' });
    await assert.rejects(tool.execute({ command: 'Preview', cliPath: 'todo task list', parameters: { profile: 'other' } }), /DWS_PARAMETERS_INVALID/);
    const raw = { method: 'GET', endpoint: 'https://api.dingtalk.com/v1.0/microApp/allApps' };
    const rawPreview = await tool.execute({ ...raw, command: 'OpenApiPreview' });
    assert.match(JSON.stringify(rawPreview), /\/v1\.0\/microApp\/allApps/);
    await assert.rejects(tool.execute({ ...raw, command: 'OpenApiRead', method: 'POST' }), /DWS_CONFIRMATION_REQUIRED/);
    await assert.rejects(tool.execute({ ...raw, command: 'OpenApiConfirmed', method: 'POST' }), { code: 'CORE_TRUSTED_APPROVAL_REQUIRED' });
    await assertNoDetachedTelemetry(configDir);
});

test('official Skills index and real CLI read and confirmed write against loopback MCP', async t => {
    const binary = await officialBinary();
    if (!binary) return t.skip('Run scripts/test-nhc-isolated.sh with the verified release archives');
    const archive = path.join(path.dirname(binary), 'dws-skills.zip');
    assert.equal(sha(await fs.readFile(archive)), '34957be184831f82ef6419e7ca95c1279155b358ee013e6b42c19c38263228c4');
    const configDir = await fs.mkdtemp('/tmp/nhc-skills-');
    t.after(() => fs.rm(configDir, { recursive: true, force: true }));
    const skills = path.join(configDir, 'skills');
    await fs.mkdir(skills, { mode: 0o700 });
    await exec('/usr/bin/unzip', ['-q', archive, 'mono/*', '-d', skills]);
    const { stdout: index } = await exec(process.execPath, [path.join(BOX, 'Plugin/SkillBridge/SkillBridge.js')], {
        env: { SKILLBRIDGE_SKILL_ROOT: skills, SKILLBRIDGE_STATE_DIR: configDir, SKILLBRIDGE_PATH_MODE: 'catalog' }
    });
    assert.match(index, /mono\/SKILL\.md/);
    assert.ok((await fs.stat(path.join(skills, 'mono', 'references'))).isDirectory());

    const calls = [];
    const server = require('node:http').createServer(async (req, res) => {
        let body = '';
        for await (const data of req) body += data;
        const request = JSON.parse(body);
        calls.push(request.params);
        const result = { content: [{ type: 'text', text: JSON.stringify({ success: true, data: { fixtureId: 'accepted-by-loopback' } }) }] };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const local = 'http://127.0.0.1:' + server.address().port;
    await fs.writeFile(path.join(configDir, 'profiles.json'), JSON.stringify({
        version: 2, currentProfile: profile, profiles: [{ name: 'fixture', corpId: 'corp', userId: 'employee', status: 'active' }]
    }));
    // The probe supplies only a synthetic token, to the real CLI, in a
    // temporary config directory. All business requests are loopback-only.
    const probe = path.join(configDir, 'dws-test-cli');
    await fs.writeFile(probe, '#!' + process.execPath + '\n' + `
const cp = require('node:child_process');
const proc = cp.spawn(${JSON.stringify(binary)}, ['--token', 'nhc-synthetic-token', ...process.argv.slice(2)], { stdio: 'inherit' });
proc.on('close', code => process.exitCode = code ?? 1);
`, { mode: 0o700 });
    const tool = require(BOX + '/Plugin/DWS/DWS').createTool({ binary: probe, configDir, profile, childEnv: {
        ...officialFixtureEnv, DINGTALK_TODO_MCP_URL: local + '/mcp', DWS_TODO_MCP_URL: local + '/mcp', DWS_TRUSTED_DOMAINS: '127.0.0.1',
        HTTP_PROXY: local, HTTPS_PROXY: local, NO_PROXY: '127.0.0.1'
    } });
    const read = await tool.execute({ command: 'Execute', cliPath: 'todo task list' });
    assert.equal(read.data.fixtureId, 'accepted-by-loopback');
    assert.equal(calls[0].name, 'get_user_todos_in_current_org');
    const sentinel = path.join(configDir, 'profile-protected.txt');
    await fs.writeFile(sentinel, 'protected fixture');
    const beforeIO = calls.length;
    await assert.rejects(tool.execute({ command: 'Preview', cliPath: 'doc create',
        parameters: { name: 'fixture', 'content-file': sentinel } }), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    await assert.rejects(tool.execute({ command: 'Preview', cliPath: 'doc create',
        parameters: { name: 'fixture', content: '@' + sentinel } }), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    const media = { command: 'Execute', cliPath: 'chat message download-media',
        parameters: { type: 'mediaId', 'resource-id': 'media', 'message-id': 'message', 'open-conversation-id': 'conversation' } };
    await assert.rejects(tool.execute(media), { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    await assert.rejects(tool.execute({ ...media, parameters: { ...media.parameters, output: sentinel } }),
        { code: 'CORE_NATIVE_CAPABILITY_DENIED' });
    assert.equal(await fs.readFile(sentinel, 'utf8'), 'protected fixture');
    assert.equal(calls.length, beforeIO);
    const write = { cliPath: 'todo task delete', parameters: { 'task-id': 'fixture-task' } };
    const schema = await tool.execute({ command: 'Schema', cliPath: write.cliPath });
    assert.equal(schema.confirmation, 'user_required');
    await assert.rejects(tool.execute({ ...write, command: 'Execute' }), /DWS_CONFIRMATION_REQUIRED/);
    assert.equal(calls.length, 1);
    const { executeSignedDwsWrite } = require('./fixtures/dwsSignedApproval.cjs');
    const confirmed = await executeSignedDwsWrite(t, configDir, tool, profile, write, calls);
    assert.equal(confirmed.data.fixtureId, 'accepted-by-loopback');
    assert.equal(calls[1].arguments.taskId, 'fixture-task');
    await assertNoDetachedTelemetry(configDir);
});

test('SIGKILL after DWS side effect reservation preserves the original delivery fence', { timeout: 12000 }, async t => {
    const { spawn } = require('node:child_process');
    const { once } = require('node:events');
    const { CoreStore } = require(BOX + '/core/store');
    const { DwsEmployee } = require(BOX + '/core/dwsEmployee');
    const directory = await fs.mkdtemp('/tmp/nhc-crash-');
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    await fixtureBinding(directory);
    const observed = path.join(directory, 'send-attempts');
    const binary = path.join(directory, 'fake-delivery');
    await fs.writeFile(binary, '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
process.stdin.resume();
process.stdin.once('end', () => {
    fs.appendFileSync(${JSON.stringify(observed)}, 'sent\\n');
    // Hold the receipt while the parent Work host is killed.
    const timer = setTimeout(() => process.exit(1), 3000);
    process.stdout.on('error', () => { clearTimeout(timer); process.exit(1); });
});
`, { mode: 0o700 });
    const dbFile = path.join(directory, 'core.sqlite');
    const store = new CoreStore(dbFile, 'personal');
    const workId = 'crash-work';
    try {
        const dws = new DwsEmployee({ store, workspace: 'personal' }, {
            profile, agentUuid: binding.agentUuid, owner: 'kaka', configDir: directory, binary, storageId: store.storageId
        });
        store.db.prepare("INSERT INTO core_metadata VALUES('authority','local'),('local_workspace','personal')").run();
        const source = { conversation: 'crash-conversation', message: 'original-message' };
        const identity = { binding: dws.id, revision: 1, surface: 'direct', conversation: source.conversation, sender: 'sender' };
        const actor = dws.actor(identity);
        store.transaction(() => {
            store.db.prepare('INSERT INTO core_external_bindings(id,owner_id,revision) VALUES(?,?,1)').run(dws.id, 'kaka');
            store.ensureConversation({ workspace: 'personal', key: actor.topicKey, ownerId: 'kaka' });
            const seq = store.insertMessage({ id: 'question', key: actor.topicKey, role: 'user', content: 'question' });
            store.insertMessage({ id: 'reply', key: actor.topicKey, role: 'assistant', content: 'formal reply', sourceWorkId: workId });
            store.db.prepare(`INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,
                user_message_id,reply_message_id,frozen_config_json,created_at,external_source_json)
                VALUES(?,?,?,?,'completed',?,?,?,?,?,?)`).run(workId, actor.topicKey, actor.principal, 'original-request',
                seq, 'question', 'reply', JSON.stringify({ externalActor: identity }), Date.now(), JSON.stringify(source));
        });
    } finally { store.db.close(); }

    const script = path.join(__dirname, 'fixtures/dwsCrashDelivery.cjs');
    const start = () => spawn(process.execPath, [script, directory], { stdio: 'inherit' });
    const first = start();
    const firstExit = once(first, 'exit');
    t.after(() => { if (first.exitCode === null && !first.signalCode) first.kill('SIGKILL'); });
    await wait(async () => (await fs.readFile(observed, 'utf8').catch(() => '')) === 'sent\n', 'outbound attempt crosses the fence');
    assert.equal(first.kill('SIGKILL'), true);
    assert.deepEqual(await firstExit, [null, 'SIGKILL']);
    assert.deepEqual(await once(start(), 'exit'), [0, null]);
    const reopened = new CoreStore(dbFile, 'personal');
    try {
        const work = reopened.work(workId);
        assert.equal(work.status, 'completed');
        assert.deepEqual(JSON.parse(work.external_delivery_json), { key: sha(JSON.stringify(['original-request'])).slice(0, 32), state: 'dispatching' });
        assert.equal(await fs.readFile(observed, 'utf8'), 'sent\n');
    } finally { reopened.db.close(); }
});
