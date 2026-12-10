'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { BOX, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');
const exec = promisify(execFile);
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
    try {
        const { stdout } = await exec('/usr/bin/which', ['dws'], { env: { PATH: process.env.PATH } });
        return stdout.trim();
    } catch { return null; }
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
    const root = await fs.mkdtemp('/tmp/nhc-');
    const configDir = path.join(root, 'dws');
    const socket = path.join(root, 'ipc', 'control.sock');
    const { receipt } = await fixtureBinding(configDir);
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
            data = { messages: [{ openMessageId: messageId, openConversationId: messageId === 'group-img' ? 'group-b' : 'direct-a',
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
    const dws = new DwsEmployee(f.core, { agentUuid: protocol.agentUuid, profile, binary, configDir, socket,
        owner: 'kaka', seed: seed.key, storageId: f.core.store.storageId,
        childEnv: { DINGTALK_CHAT_MCP_URL: origin + '/chat', DWS_CHAT_MCP_URL: origin + '/chat',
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
    const status = await ctl('runtime', 'start');
    assert.equal(status.transportReady, true);
    assert.equal(status.executorReady, true);
    assert.ok(status.runtimeInstanceId);
    await fs.appendFile(path.join(configDir, 'events.ndjson'), JSON.stringify(event('first')) + '\n');
    let workId;
    await wait(() => {
        const row = f.core.store.db.prepare("SELECT id, external_delivery_json FROM works WHERE json_extract(external_source_json,'$.message')='first'").get();
        workId = row?.id;
        return row?.external_delivery_json && JSON.parse(row.external_delivery_json).state === 'confirmed';
    });
    assert.equal(provider.calls.length, 1);
    assert.match(JSON.stringify(provider.calls[0].messages), /Kaka native identity/);
    assert.equal(await dws.ingest(event('first', { event_id: 'redelivered' })), workId);
    await assert.rejects(dws.ingest(event('first', { content: 'changed' })), { code: 'DWS_EVENT_CONFLICT' });
    assert.equal(await dws.ingest(event('self', { sender_open_dingtalk_id: 'Dself' })), undefined);
    assert.equal(await dws.ingest(event('normal-group', { type: 'user_im_message_receive_group_all' })), undefined);
    const row = f.core.store.work(workId);
    assert.throws(() => f.core.topic(f.core.local.actor, f.core.workspace, row.conversation_id, 'read'), { code: 'CORE_TOPIC_NOT_FOUND' });
    assert.ok(!f.core.local.allTopicRows().some(topic => topic.id === row.conversation_id));

    const group = await dws.ingest(event('group-img', { type: 'user_im_message_receive_at', conversation_id: 'group-b',
        content: '请描述图 [图片消息](mediaId=asset)' }));
    await wait(() => f.core.store.work(group)?.status === 'completed');
    assert.notEqual(f.core.store.work(group).conversation_id, row.conversation_id);
    assert.match(JSON.stringify(provider.calls.at(-1)), /image_url/);
    if (process.env.VCP_CORE_CDS_BINARY) {
        const actor = dws.acceptedActor(row);
        const topic = f.core.resolveAcceptedTopic(row);
        const windows = await f.core.searchMemories(topic, actor, { query: '桃花' });
        assert.ok(windows.windows.length, JSON.stringify(windows));
        assert.ok(windows.windows.every(window => window.topicId === topic.key));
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
    const revoked = await dws.ingest(event('revoked'));
    const stopped = await ctl('runtime', 'stop');
    assert.equal(stopped.runtimeInstanceId, status.runtimeInstanceId);
    assert.equal(stopped.released, true);
    assert.equal(dws.authority(row), true);
    await ctl('runtime', 'release');
    assert.equal(dws.authority(row), true, 'host release precedes the official unbind receipt');
    await fs.writeFile(receipt, JSON.stringify({ ...binding, bindingRevision: 2, bindingState: 'unbound', desiredState: 'stopped' }));
    f.core.runner.scheduled = false;
    f.core.runner.recoverExternal();
    assert.equal(f.core.store.work(revoked).status, 'cancelled');
    assert.equal(f.core.store.work(workId).status, 'completed');
});

test('official v1.0.71 DWS Tool discovery, preview and confirmation boundary', async t => {
    const binary = await officialBinary();
    if (!binary) return t.skip('Place verified DWS v1.0.71 on PATH to run the official CLI contract');
    const configDir = await fs.mkdtemp('/tmp/nhc-tool-');
    t.after(() => fs.rm(configDir, { recursive: true, force: true }));
    const tool = require(BOX + '/Plugin/DWS/DWS').createTool({ binary, configDir, profile });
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
});

test('official Skills index and real CLI read and confirmed write against loopback MCP', async t => {
    const binary = await officialBinary();
    if (!binary) return t.skip('Place verified DWS v1.0.71 and dws-skills.zip together on PATH');
    const archive = path.join(path.dirname(binary), 'dws-skills.zip');
    try { await fs.access(archive); } catch { return t.skip('Place the official Skills archive alongside DWS'); }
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
        DINGTALK_TODO_MCP_URL: local + '/mcp', DWS_TODO_MCP_URL: local + '/mcp', DWS_TRUSTED_DOMAINS: '127.0.0.1',
        HTTP_PROXY: local, HTTPS_PROXY: local, NO_PROXY: '127.0.0.1'
    } });
    const read = await tool.execute({ command: 'Execute', cliPath: 'todo task list' });
    assert.equal(read.fixtureId, 'accepted-by-loopback');
    assert.equal(calls[0].name, 'get_user_todos_in_current_org');
    const write = { cliPath: 'todo task delete', parameters: { 'task-id': 'fixture-task' } };
    const schema = await tool.execute({ command: 'Schema', cliPath: write.cliPath });
    assert.equal(schema.confirmation, 'user_required');
    await assert.rejects(tool.execute({ ...write, command: 'Execute' }), /DWS_CONFIRMATION_REQUIRED/);
    assert.equal(calls.length, 1);
    const native = require(BOX + '/modules/requestExecutionContext');
    let approvalChecks = 0;
    const confirmed = await native.runCoreTurn({
        workId: 'dws-tool-work', workspace: 'test', signal: new AbortController().signal, fence() {},
        coreNativeAuthority: { assert(name, resource) { assert.equal(name, 'dwsProfiles'); assert.equal(resource, sha(profile)); }, assertCurrent() {} }
    }, () => native.withTrustedToolApproval(() => { approvalChecks++; }, () =>
        tool.execute({ ...write, command: 'ExecuteConfirmed' })));
    assert.equal(confirmed.fixtureId, 'accepted-by-loopback');
    assert.equal(approvalChecks, 1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].arguments.taskId, 'fixture-task');
});
