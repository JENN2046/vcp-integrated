'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { BOX, CHAT, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-receipt-'));
    const dir = path.join(root, 'narrow');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'note'), 'sample');
    const prev = process.env.ALLOWED_DIRECTORIES;
    process.env.ALLOWED_DIRECTORIES = dir;
    t.after(() => {
        if (prev === undefined) delete process.env.ALLOWED_DIRECTORIES;
        else process.env.ALLOWED_DIRECTORIES = prev;
        fs.rmSync(root, { recursive: true, force: true });
    });
    return { dir, root };
}

function turn(manager, name, run, bindings = manager.captureToolBindings()) {
    const native = require(BOX + '/modules/requestExecutionContext');
    const events = [], dispatches = [];
    return native.runCoreTurn({
        workId: 'test', workspace: 'personal', toolBindings: bindings, signal: new AbortController().signal,
        fence() {}, observe(type, event) {
            if (type === 'approval_requested') assert.equal(manager.handleCoreDeviceApprovalResponse('personal', event.hostApprovalRequestId, true), true);
        }, bridge: {
            onToolDispatch(event) { dispatches.push(event); },
            onToolSettled(event) { events.push(event); }
        }
    }, () => run(args => manager.processToolCall(name, args, null, null, { toolCallRecordHandle: { id: 'test' } }),
        events, dispatches));
}

async function fileCases(manager, name, dir) {
    const missing = { command: 'ReadFile', path: path.join(dir, 'missing') };
    await turn(manager, name, async (invoke, events, dispatches) => {
        await assert.rejects(invoke(missing), /ENOENT/);
        assert.equal(events[0].evidenceVersion, 1);
        assert.equal(events[0].errorCode, 'TOOL_READ_FAILED');
        assert.equal(events[0].value.items[0].code, 'ENOENT');
        await assert.rejects(invoke(missing), /ALREADY_FAILED/);
        await assert.rejects(invoke({ path:missing.path, command:missing.command }), /ALREADY_FAILED/);
        assert.equal(dispatches.length, 1);
        await assert.rejects(invoke({ command1: 'ReadFile', path1: missing.path, command2: 'FileInfo', path2: dir }), /ENOENT/);
        assert.deepEqual(events[1].value.items.map(item => item.status), ['error', 'success']);
        assert.equal(events[1].errorCode, 'TOOL_READ_FAILED');
        assert.match(JSON.stringify(await invoke({ command: 'ReadFile', path: path.join(dir, 'note') })), /sample/);
        assert.equal(events[2].errorCode, 'TOOL_READ_RETURNED');
        const mixed = { command1: 'WriteFile', path1: path.join(dir, 'made'), content1: 'once',
            command2: 'ReadFile', path2: missing.path };
        await assert.rejects(invoke(mixed), /ENOENT/);
        assert.equal(events[3].errorCode, 'TOOL_PARTIAL');
        assert.equal(events[3].outcome, 'unknown');
        assert.deepEqual(events[3].value.items.map(item => item.effect), ['accepted', 'none']);
        await assert.rejects(invoke(mixed), /UNCONFIRMED/);
        assert.equal(dispatches.length, 4);
        assert.equal(fs.readFileSync(mixed.path1, 'utf8'), 'once');
        assert.equal(fs.existsSync(mixed.path1 + '(1)'), false);
    });
}

test('native stdio file scope, config revision, refusal and per-item settlement', async t => {
    const { dir, root } = fixture(t);
    const manager = require(BOX + '/Plugin');
    t.after(() => manager.toolApprovalManager.shutdown());
    manager.setWebSocketServer({ broadcast() {}, cancelVcpLogApprovalCache() {} });
    const basePath = BOX + '/Plugin/FileOperator';
    const plugin = { ...JSON.parse(fs.readFileSync(basePath + '/plugin-manifest.json.block')), basePath };
    manager.plugins.set(plugin.name, plugin);
    t.after(() => manager.plugins.delete(plugin.name));
    plugin.pluginSpecificEnvConfig = { ALLOWED_DIRECTORIES: dir };
    const bindings = manager.captureToolBindings();
    await fileCases(manager, plugin.name, dir);
    // Pre-upgrade Work lacks a captured target. A new scope cannot be inferred.
    await turn(manager, plugin.name, async (invoke, events, sent) => {
        await assert.rejects(invoke({ command: 'ReadFile', path: path.join(dir,'note') }), /TARGET_CHANGED/);
        assert.equal(sent.length, 0);
    }, null);
    const outside = dir + '2';
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'sample'), 'outside');
    fs.symlinkSync(outside, path.join(dir, 'link'), 'dir');
    fs.symlinkSync(path.join(outside, 'new'), path.join(dir, 'dangling'));
    const result = await manager.executePlugin(plugin.name, JSON.stringify({
        command1: 'ReadFile', path1: path.join(outside, 'sample'),
        command2: 'FileInfo', path2: path.join(dir, 'link', 'sample'),
        command3: 'WriteFile', path3: path.join(dir, 'dangling'), content3: 'no',
        command4: 'CopyFile', source4: path.join(outside, 'sample'), destination4: path.join(dir, 'copy'),
        command5: 'MoveFile', source5: path.join(dir, 'note'), destination5: path.join(root, 'moved'),
        command6: 'ListAllowedDirectories'
    }));
    assert.deepEqual(result.fileItems.map(item => item.status), ['error','error','error','error','error','success']);
    assert.deepEqual(fs.readdirSync(outside), ['sample']);
    assert.equal(fs.existsSync(path.join(dir, 'copy')), false);
    assert.equal(fs.existsSync(path.join(root, 'moved')), false);
    plugin.pluginSpecificEnvConfig.ALLOWED_DIRECTORIES = '';
    await turn(manager, plugin.name, async (invoke, events, sent) => {
        await assert.rejects(invoke({ command: 'ListAllowedDirectories' }), /TARGET_CHANGED/);
        assert.equal(sent.length, 0);
    }, bindings);
    assert.match((await manager.executePlugin(plugin.name, JSON.stringify({ command: 'ReadFile', path: path.join(dir, 'note') }))).error, /FILE_SCOPE_EMPTY/);
    delete plugin.pluginSpecificEnvConfig.ALLOWED_DIRECTORIES;
    delete process.env.ALLOWED_DIRECTORIES;
    assert.match((await manager.executePlugin(plugin.name, JSON.stringify({ command: 'ListAllowedDirectories' }))).error, /FILE_SCOPE_UNCONFIGURED/);
    plugin.pluginSpecificEnvConfig.ALLOWED_DIRECTORIES = dir;
    fs.renameSync(dir, dir + '-old');
    fs.mkdirSync(dir);
    await turn(manager, plugin.name, async invoke => {
        await assert.rejects(invoke({ command: 'ListAllowedDirectories' }), /TARGET_CHANGED/);
    }, bindings);
});

test('authenticated Core WS reaches the Linux desktop file service, preserving target identity and stages', { timeout: 30000 }, async t => {
    const { dir } = fixture(t);
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    t.after(() => pluginManager.toolApprovalManager.shutdown());
    t.after(() => require(BOX + '/modules/toolCallRecordStore').shutdown());
    const hub = require(BOX + '/WebSocketServer');
    const WebSocket = require(BOX + '/node_modules/ws');
    chat.config.webSocketServer = hub;
    pluginManager.setWebSocketServer(hub);
    const f = await coreFixture(t, chat, { jevService: null, modelCatalog: async () => [] });
    hub.initialize(f.server, { coreWsAccess: f.core.remote, vcpKey: 'fixture-only', heartbeatEnabled: false });
    hub.setPluginManager(pluginManager);
    t.after(() => hub.shutdown());
    const sockets = [];
    async function connect(channel = 'distributed') {
        const paired = await f.pair('desktop', ['read', 'execute', ...(channel === 'distributed' ? ['distributed-node'] : ['notifications', 'approve-tools'])]);
        const res = await f.request('/core/api/personal/ws-ticket', {
            headers: { authorization: 'Bearer ' + paired.token, 'x-vcp-core-storage-id': f.core.store.storageId },
            body: { channel }
        });
        const ticket = await res.json();
        const ws = new WebSocket(f.endpoint.replace('https:', 'wss:') + ticket.wsPath, {
            ca: f.certificate, headers: { Origin: f.endpoint, 'X-VCP-WS-Ticket': ticket.ticket }
        });
        sockets.push(ws);
        await once(ws, 'open');
        return ws;
    }
    try {
        const ws = await connect();
        const desktop = CHAT + '/VCPDistributedServer';
        const DistributedServer = require(desktop + '/VCPDistributedServer');
        const node = new DistributedServer({ appDataRoot: dir });
        const manager = require(desktop + '/Plugin');
        const plugin = require(desktop + '/Plugin/FileOperator/plugin-manifest.json');
        const service = require(desktop + '/Plugin/FileOperator/FileOperator');
        await service.initialize({});
        manager.plugins.set(plugin.name, plugin);
        manager.serviceModules.set(plugin.name, { module: service });
        node.ws = ws;
        node.registerTools();
        let executions = 0;
        const handler = raw => {
            const frame = JSON.parse(raw);
            if (frame.type !== 'execute_tool') return;
            executions++;
            return node.handleToolExecutionRequest(frame.data, null, ws);
        };
        ws.on('message', handler);
        await wait(() => pluginManager.getPlugin(plugin.name)?.fileScope, 'authenticated native file adapter');
        const snapshot = pluginManager.captureToolBindings();
        await fileCases(pluginManager, plugin.name, dir);
        // The real Work path includes pairing, ordinary approval, model feedback,
        // durable settlement and a second question in the very same topic.
        const approver = await connect('vcplog');
        approver.coreWs = true;
        const { sendCoreApproval } = require(CHAT + '/modules/services/coreWsClient.cjs');
        let challenge;
        approver.on('message', raw => {
            const frame = JSON.parse(raw);
            if (frame.type === 'tool_approval_request') challenge = frame.data;
        });
        const block = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」FileOperator「末」,',
            'command:「始」ReadFile「末」,', 'path:「始」' + path.join(dir, 'absent') + '「末」',
            '<<<[END_TOOL_REQUEST]>>>'].join('\n');
        const before = executions;
        provider.setReply((body, res) => {
            const content = provider.calls.length === 1 ? block : provider.calls.length === 2 ? 'file missing' : 'following up';
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
        });
        const { route } = await f.define({ config: { name: 'Fixture', model: 'synthetic', systemPrompt: 'Synthetic only.', streamOutput: false } });
        const phone = await f.mobile();
        const first = await phone.call(route + '/send', { requestId: 'file-read', text: 'Read the synthetic absent file.' }, 202);
        await wait(() => challenge, 'native approval for file read');
        const decision = { type: 'tool_approval_response', data: { requestId: challenge.requestId, approved: true } };
        assert.equal((await sendCoreApproval(approver, decision)).accepted, true);
        const id = first.id || first.workId;
        await wait(() => f.core.store.work(id)?.status === 'completed', 'missing file reaches the model');
        assert.match(JSON.stringify(provider.calls[1].messages), /ENOENT/);
        const ledger = f.core.store.db.prepare('SELECT status,error_code FROM work_invocations WHERE work_id=?').all(id);
        assert.deepEqual(ledger.map(row => [row.status, row.error_code]), [['error', 'TOOL_READ_FAILED']]);
        const next = await phone.call(route + '/send', { requestId: 'file-followup', text: 'What should I check?' }, 202);
        await wait(() => f.core.store.work(next.id || next.workId)?.status === 'completed', 'same topic follow-up');
        assert.match(JSON.stringify(provider.calls[2].messages), /file missing/);
        assert.equal(executions, before + 1);
        assert.equal((await sendCoreApproval(approver, decision)).accepted, false);
        ws.off('message', handler);
        const other = await connect();
        const args = { command: 'ReadFile', path: path.join(dir, 'missing') };
        await turn(pluginManager, plugin.name, async (invoke, events) => {
            const pending = invoke(args);
            const [raw] = await once(ws, 'message');
            const { data } = JSON.parse(raw);
            const frame = { type: 'tool_result', data: { requestId: data.requestId, status: 'error', error: 'forged',
                fileReceipt: { ...data.fileRequest, items: [{ index: 1, command: 'ReadFile', status: 'error' }] } } };
            other.send(JSON.stringify(frame));
            frame.data.fileReceipt.items[0].command = 'WriteFile';
            ws.send(JSON.stringify(frame));
            await handler(raw);
            await assert.rejects(pending, /ENOENT/);
            ws.send(JSON.stringify(frame));
            assert.equal(events.length, 1);
        });
        // An old client may return the very same error text, without a
        // verifiable command-level receipt. That remains unresolved.
        ws.send(JSON.stringify({ type: 'register_tools', data: { tools: [plugin] } }));
        await wait(() => !pluginManager.getPlugin(plugin.name)?.fileScope, 'legacy registration');
        await turn(pluginManager, plugin.name, async (invoke, events) => {
            const pending = invoke(args);
            const [raw] = await once(ws, 'message');
            const { data } = JSON.parse(raw);
            assert.equal(data.fileRequest, undefined);
            ws.send(JSON.stringify({ type: 'tool_result', data: { requestId: data.requestId,
                status: 'error', error: 'ENOENT', effect: 'none', evidenceVersion: 1, errorCode: 'TOOL_READ_FAILED' } }));
            await assert.rejects(pending, /ENOENT/);
            assert.equal(events.length, 0);
            await assert.rejects(invoke(args), /UNCONFIRMED/);
        });
        await turn(pluginManager, plugin.name, async (invoke, events) => {
            const pending = invoke({ command1: 'ReadFile', path1: args.path });
            const [raw] = await once(ws, 'message');
            const { data } = JSON.parse(raw);
            ws.send(JSON.stringify({ type: 'tool_result', data: { requestId: data.requestId,
                status: 'success', result: 'Batch completed' } }));
            await assert.rejects(pending, /FILE_BATCH_RECEIPT_UNCONFIRMED/);
            assert.equal(events.length, 0);
        });
        node.ws = other;
        node.registerTools();
        await wait(() => pluginManager.getPlugin(plugin.name)?.fileScope, 'new registration');
        await turn(pluginManager, plugin.name, async (invoke, events, sent) => {
            await assert.rejects(invoke(args), /TARGET_CHANGED/);
            assert.equal(sent.length, 0);
        }, snapshot);
        await turn(pluginManager, plugin.name, async (invoke, events, sent) => {
            const pending = invoke(args);
            await once(other, 'message');
            other.terminate();
            await assert.rejects(pending);
            assert.equal(sent.length, 1);
            assert.equal(events.length, 0);
            await assert.rejects(invoke(args), /UNCONFIRMED/);
        });
        pluginManager.registerDistributedTools('offline-fixture', [plugin]);
        await turn(pluginManager, plugin.name, async (invoke, events) => {
            await assert.rejects(invoke(args), /no longer available/);
            assert.equal(events[0].errorCode, 'TOOL_NOT_SENT');
            assert.equal(events[0].evidenceVersion, 1);
        });
        pluginManager.unregisterAllDistributedTools('offline-fixture');
    } finally {
        for (const ws of sockets) ws.terminate();
    }
});

test('administrative prerequisites and managed file settings are checked before approval', async t => {
    const { dir } = fixture(t);
    const manager = require(BOX + '/Plugin');
    t.after(() => manager.toolApprovalManager.shutdown());
    const state = require(BOX + '/modules/nativePluginState');
    for (const folder of ['LinuxShellExecutor', 'MediaRenderer', 'PluginManager', 'FileOperator']) {
        const basePath = path.join(BOX, 'Plugin', folder);
        const plugin = { ...JSON.parse(fs.readFileSync(basePath + '/plugin-manifest.json.block')), basePath };
        manager.plugins.set(plugin.name, plugin);
        t.after(() => manager.plugins.delete(plugin.name));
        if (folder === 'FileOperator') {
            const old = structuredClone(plugin);
            old.configSchema.ALLOWED_DIRECTORIES.description = '逗号分隔的允许进行文件操作的目录绝对路径列表。留空表示允许所有。';
            const saved = { name: plugin.name, enabled: true, configText: 'ALLOWED_DIRECTORIES=', contract: state.contract(old) };
            const record = { name: plugin.name, manifest: plugin };
            assert.equal(state.apply(record, saved).enabled, true);
            assert.equal(state.apply({ ...record, manifest: { ...plugin, requiresAdmin: true } }, saved).staleState, true);
            plugin.pluginSpecificEnvConfig = state.parseConfig(saved.configText, plugin);
            assert.equal(manager.toolAvailability(plugin).issue, 'FILE_SCOPE_EMPTY');
            await turn(manager, plugin.name, async (invoke, events, sent) => {
                await assert.rejects(invoke({ command: 'ReadFile', path: path.join(dir, 'note') }), /FILE_SCOPE_EMPTY/);
                assert.equal(sent.length, 0);
            });
            continue;
        }
        assert.equal(plugin.requiresAdmin, true);
        assert.equal(manager.toolAvailability(plugin).issue, 'USER_AUTH_UNAVAILABLE');
        await turn(manager, plugin.name, async (invoke, events, sent) => {
            await assert.rejects(invoke({ command: 'status' }), /USER_AUTH_UNAVAILABLE/);
            assert.equal(sent.length, 0);
            assert.equal(manager.pendingApprovals.size, 0);
        });
    }
});
