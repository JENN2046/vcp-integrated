'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const root = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const native = require(path.join(root, 'modules/requestExecutionContext'));
const { createWorkAuthority, createGrantReader } = require(path.join(root, 'core/nativeCapabilityGrants'));
const { createStdioContext, validateNativeRequest } = require(path.join(root, 'modules/nativeConversationTransport'));
const name = 'JennShootingOperations';
const basePath = path.join(root, 'Plugin', name);
const plugin = { ...JSON.parse(fs.readFileSync(path.join(basePath, 'plugin-manifest.json.block'))), basePath };
const request = { command: 'read_state', maid: 'Kaka' };
const calendar = (resourceId='R1') => ({command:'preview_calendar',maid:'Kaka',payload_json:JSON.stringify({
    resourceId,startDate:'2026-10-12',endDate:'2026-10-12'
})});
const token = require('node:crypto').randomBytes(32).toString('hex');
const denied = { code: 'CORE_NATIVE_CAPABILITY_DENIED' };

async function fixture(t, handler) {
    const tmp = fs.mkdtempSync(path.join(tmpdir(), 'jso-scope-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const calls = [];
    const server = createServer(async (req, res) => {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const args = JSON.parse(Buffer.concat(chunks));
        calls.push({ method: req.method, path: req.url, args, authenticated: req.headers.authorization === 'Bearer ' + token });
        res.end(JSON.stringify(handler ? handler(args) : args.command==='preview_calendar'?{
            ok:true,agent:{action:args.command,mode:'planner'},resourceId:'R1',businessTimeZone:'Asia/Shanghai',configVersion:'synthetic-v3',
            days:[{date:'2026-10-12',windows:[{start:'2026-10-12T01:00:00.000Z',end:'2026-10-12T04:00:00.000Z'}]}]
        }:{
            ok: true, agent: { action: 'read_state',mode:'planner' }, resources: [{ resourceId: 'R1' }], sessions: []
        }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const file = path.join(tmp, 'binding.env');
    const binding = [
        'JSO_LOCAL_AGENT_ENDPOINT=http://127.0.0.1:' + server.address().port + '/api/v2/agent/tools',
        'JSO_LOCAL_AGENT_TOKEN=' + token, 'JSO_RESOURCE_IDS=R1', 'JSO_CALL_POLICY=read-only'
    ].join('\n');
    fs.writeFileSync(file, binding, { mode: 0o600 });
    const owner = 'fixture-kaka';
    const grants = path.join(tmp, 'native-capability-grants.json');
    const allow = yes => fs.writeFileSync(grants, JSON.stringify({ version: 2, workspace: 'personal',
        agents: { [owner]: { jsoResources: yes ? ['R1'] : [] }, other: { jsoResources: ['R1'] } }
    }), { mode: 0o600 });
    allow(true);
    process.env.VCP_JSO_KAKA_BINDING_FILE = file;
    process.env.VCP_JSO_KAKA_OWNER = owner;
    t.after(() => {
        delete process.env.VCP_JSO_KAKA_BINDING_FILE;
        delete process.env.VCP_JSO_KAKA_OWNER;
    });
    const controller = new AbortController();
    const run = (fn, id = owner, clientKind = 'desktop', privateOwnerTurn=true) => native.runCoreTurn({
        workId: 'synthetic', clientKind, privateOwnerTurn, signal: controller.signal, fence() {},
        coreNativeAuthority: createWorkAuthority(createGrantReader(tmp), 'personal', id, () => {}, { kind: 'owner' })
    }, fn);
    async function open() {
        const ctx = await run(() => createStdioContext(plugin, {}));
        t.after(ctx.close);
        const { endpoint, capability } = JSON.parse(ctx.env.VCP_EXECUTION_CONTEXT);
        return (args, kind = 'agent') => fetch(endpoint, {
            method: 'POST', headers: { authorization: 'Bearer ' + capability },
            body: JSON.stringify({ kind, args })
        });
    }
    return { calls, run, file, binding, allow, open, controller };
}

test('blocked by default; no native action, stdin credential fallback or signature-as-identity', async t => {
    const { calls, run, allow } = await fixture(t);
    assert.equal(plugin.name, name);
    assert.deepEqual(plugin.capabilities.invocationCommands.map(x => x.commandIdentifier), ['read_state','preview_calendar']);
    assert.equal(validateNativeRequest({ plugins: new Map([[name, plugin]]) }, name, 'Bearer ' + token,
        { action: 'status', payload: {} }).status, 404);
    const plain = spawnSync(process.execPath, ['JsoAgentLocal.js'], {
        cwd: basePath, input: JSON.stringify(request), env: { JSO_LOCAL_AGENT_TOKEN: token }
    });
    assert.equal(JSON.parse(plain.stdout).status, 'error');
    const open = () => createStdioContext(plugin, { JSO_LOCAL_AGENT_TOKEN: token });
    await assert.rejects(open(), denied);
    await assert.rejects(run(open, 'other'), denied);
    await assert.rejects(run(open, 'aa:fixture-kaka'), denied);
    await assert.rejects(run(open, undefined, 'order-chat'), denied);
    await assert.rejects(run(open, undefined, 'desktop',false), denied);
    allow(false);
    await assert.rejects(run(open), denied);
    assert.equal(calls.length, 0);
});

test('scope, command and native owner checks also hold inside broker', async t => {
    const { calls, open } = await fixture(t);
    for (const arg of [
        { command: 'reschedule' }, { command: 'read_receipt' }, { command: 'preview_calendar' }, calendar('R2'), {command:'preview_shift'}, {command:'create'}, {command:'edit'}, {command:'upload'}, {command:'schedule'}, {command:'cancel'}, {command:'propose_reschedule'}, {command:'RecordSharedDriveDelivery'},
        { ...request, token }, { ...request, valet: 'other' }, { ...request, payload_json: '{"role":"owner"}' },
        { ...request, payload_json: '{"resourceScope":["R2"],"resourceScope":["R1"]}' },
        { ...request, payload_json: '{"resourceScope":[]}' }, { ...request, payload_json: '{"resourceScope":["R2"]}' }
    ]) assert.equal((await (await open())(arg)).status, 403);
    assert.equal((await (await open())({}, 'owner-session')).status, 403);
    assert.equal(calls.length, 0);
});

test('exact grants are checked again on dispatch and release; cancelled Work never dispatches', async t => {
    const f = await fixture(t, () => {
        f.allow(false);
        return { ok: true, agent: { action: 'read_state',mode:'planner' }, resources: [], sessions: [] };
    });
    const first = await f.open();
    f.allow(false);
    assert.equal((await first(request)).status, 403);
    f.allow(true);
    const next = await f.open();
    assert.equal((await next(request)).ok, false);
    f.allow(true);
    const last = await f.open();
    f.controller.abort();
    assert.equal((await last(request)).status, 403);
    assert.equal(f.calls.length, 1);
});

test('only operator local, read-only, private bindings are accepted', async t => {
    const { file, binding, run, calls } = await fixture(t);
    const open = () => createStdioContext(plugin, {});
    for (const bad of [binding.replace('read-only', 'native-direct-and-confirm'), binding.replace('R1', ''),
        binding.replace('127.0.0.1', 'invalid.example'), binding.replace('/agent/tools', '/agent/other')]) {
        fs.writeFileSync(file, bad);
        await assert.rejects(run(open), /JSO_LOCAL_BINDING_INVALID|CORE_NATIVE_CAPABILITY_DENIED/);
    }
    fs.writeFileSync(file, binding);
    fs.chmodSync(file, 0o644);
    await assert.rejects(run(open), /JSO_LOCAL_BINDING_INVALID/);
    assert.equal(calls.length, 0);
});

test('real PluginManager stdio dispatch, stripped credential and exact POST with default scope', async t => {
    const { calls, run } = await fixture(t);
    const pm = require(path.join(root, 'Plugin.js'));
    pm.plugins.set(name, plugin);
    t.after(() => pm.plugins.delete(name));
    const spawn = pm._spawnPluginProcess;
    let children = 0;
    t.mock.method(pm, '_spawnPluginProcess', function (command, args, options) {
        children++;
        assert.equal(JSON.stringify(options.env).includes(token), false);
        return spawn.call(this, command, args, options);
    });
    const exec = () => pm.executePlugin(name, JSON.stringify(request));
    await assert.rejects(exec(), denied);
    await assert.rejects(run(exec, 'other'), denied);
    assert.equal(children, 0);
    const result = await run(exec);
    assert.equal(result.status, 'success');
    assert.equal(result.result.agent.action, 'read_state');
    assert.equal(children, 1);
    assert.deepEqual(calls, [{ method: 'POST', path: '/api/v2/agent/tools',
        args: { command: 'read_state', payload_json: '{"resourceScope":["R1"]}' }, authenticated: true }]);
});

test('one invocation cannot be replayed or release data outside requested resources', async t => {
    const f = await fixture(t, () => ({ ok: true, agent: { action: 'read_state',mode:'planner' },
        sessions: [{ resourceId: 'R2' }], resources: [] }));
    const send = await f.open();
    const r = await send({ ...request, payload_json: '{"resourceScope":["R1"]}' });
    assert.equal(r.status, 403);
    assert.equal((await r.text()).includes('R2'), false);
    assert.equal((await send(request)).status, 403);
    assert.equal(f.calls.length, 1);
});

test('managed registry disabled → enabled for Kaka only → disabled without changing shipped manifest', async t => {
    const { run, calls, file } = await fixture(t);
    const dir = path.join(path.dirname(file), 'managed');
    fs.mkdirSync(dir, { mode: 0o700 });
    process.env.VCP_NATIVE_PLUGIN_STATE_DIR = dir;
    const state = require(path.join(root, 'modules/nativePluginState'));
    const pm = require(path.join(root, 'Plugin.js'));
    t.after(async () => {
        await pm.shutdownAllPlugins();
        delete process.env.VCP_NATIVE_PLUGIN_STATE_DIR;
    });
    const load = async () => assert.equal((await pm.loadPlugins()).ok, true);
    const activate = async enabled => {
        await state.write(name, { name, contract: state.contract(plugin), enabled });
        await load();
    };
    await load();
    assert.ok(!pm.getPlugin(name));
    await activate(true);
    assert.ok(pm.getPlugin(name));
    const call = () => pm.processToolCall(name, { ...request, payload_json: '{}' });
    await assert.rejects(call(), /CORE_NATIVE_CAPABILITY_DENIED/);
    await assert.rejects(run(call, 'other'), /CORE_NATIVE_CAPABILITY_DENIED/);
    assert.equal(calls.length, 0);
    const result = await run(call);
    assert.equal(result.agent.action, 'read_state');
    assert.equal(calls.length, 1);
    await activate(false);
    assert.ok(!pm.getPlugin(name));
});

test('calendar lists business windows, never verified availability; old read state leaves absent data unverified',async t=>{
    const {open,calls}=await fixture(t);
    const read=await (await open())(request);
    const facts=await read.json();
    assert.equal(facts.ordersVerified,false);
    assert.equal(facts.progressVerified,false);
    assert.equal(facts.deliveryVerified,false);
    assert.equal(Object.hasOwn(facts,'orders'),false);
    const res=await (await open())(calendar());
    assert.equal(res.status,200);
    const body=await res.json();
    assert.equal(body.windowKind,'business_hours_only');
    assert.equal(body.availabilityVerified,false);
    assert.equal(body.days[0].windows[0].start,'2026-10-12T01:00:00.000Z');
    assert.deepEqual(calls.map(c=>c.args.command),['read_state','preview_calendar']);
});
test('wrong resource or response action rejected rather than projected', async t => {
    const f = await fixture(t, args => ({
        ok: true, agent: {action:'preview_calendar', mode:'planner'},
        resourceId:'R2', businessTimeZone:'Asia/Shanghai',days:[{date:'2026-10-12',windows:[]}]
    }));
    assert.equal((await (await f.open())(calendar())).status, 403);
    assert.equal((await (await f.open())(request)).status, 503);
});
test('the peer must report planner mode',async t=>{
    const bad=await fixture(t,args=>({ok:true,agent:{action:args.command,mode:'executor'},resourceId:'R1',days:[]}));
    assert.equal((await (await bad.open())(calendar())).status,503);
});
