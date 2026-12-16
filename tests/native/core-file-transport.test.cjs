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
    const { chat, pluginManager } = host(await localProvider(t));
    const hub = require(BOX + '/WebSocketServer');
    const WebSocket = require(BOX + '/node_modules/ws');
    chat.config.webSocketServer = hub;
    pluginManager.setWebSocketServer(hub);
    const f = await coreFixture(t, chat, { jevService: null, modelCatalog: async () => [] });
    hub.initialize(f.server, { coreWsAccess: f.core.remote, vcpKey: 'fixture-only', heartbeatEnabled: false });
    hub.setPluginManager(pluginManager);
    t.after(() => hub.shutdown());
    const sockets = [];
    async function connect() {
        const paired = await f.pair('desktop', ['read', 'execute', 'distributed-node']);
        const res = await f.request('/core/api/personal/ws-ticket', {
            headers: { authorization: 'Bearer ' + paired.token, 'x-vcp-core-storage-id': f.core.store.storageId },
            body: { channel: 'distributed' }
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
        const handler = raw => {
            const frame = JSON.parse(raw);
            if (frame.type === 'execute_tool') return node.handleToolExecutionRequest(frame.data, null, ws);
        };
        ws.on('message', handler);
        await wait(() => pluginManager.getPlugin(plugin.name)?.fileScope, 'authenticated native file adapter');
        const snapshot = pluginManager.captureToolBindings();
        await fileCases(pluginManager, plugin.name, dir);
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
        node.ws = other;
        node.registerTools();
        await wait(() => pluginManager.captureToolBindings()[plugin.name] !== snapshot[plugin.name], 'new registration');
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
    } finally {
        for (const ws of sockets) ws.terminate();
    }
});
