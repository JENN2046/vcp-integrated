'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const BOX = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const { createGrantReader, createWorkAuthority } = require(BOX + '/core/nativeCapabilityGrants');
const { ExecutionConfiguration } = require(BOX + '/core/executionConfiguration');

const prompt = 'Kerr native persona fixture';
const binding = { ownerId: 'Kerr', aaBaseName: 'Kerr', aaName: 'Kerr', agentAlias: 'Kerr' };
const owner = { kind: 'owner', alias: 'Kerr' };
const aa = { kind: 'aa', name: 'Kerr', alias: 'Kerr' };
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'core-native-persona-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'native-capability-grants.json');
    const write = (bindings = [binding], agents = { Kerr: { diaries: ['Kerr notes'], TopicMemo: ['Peer'] } }, version = 2) => {
        const doc = { version, workspace: 'personal', agents, ...(bindings === null ? {} : { diaryBindings: bindings }) };
        fs.writeFileSync(file + '.next', JSON.stringify(doc), { mode: 0o600, flag: 'wx' });
        fs.renameSync(file + '.next', file);
    };
    write();
    const read = createGrantReader(dir);
    return { write, read, create: (id, subject, workspace = 'personal') => createWorkAuthority(read, workspace, id, () => {}, subject) };
}
test('one explicit stable native diary scope, independent execution and implicit history ownership', t => {
    const f = fixture(t), a = f.create('Kerr', owner), b = f.create('aa:Kerr', aa);
    assert.equal(a.allows('diaries', 'Kerr notes'), true);
    assert.equal(b.allows('diaries', 'Kerr notes'), true);
    assert.equal(b.agentId, 'aa:Kerr');
    assert.equal(a.allows('TopicMemo', 'Kerr'), true);
    assert.equal(b.allows('TopicMemo', 'Kerr'), false);
    assert.equal(b.allows('DeepMemo', 'Kerr'), false);
    assert.equal(b.allows('TopicMemo', 'Peer'), false);
    assert.equal(a.allows('TopicMemo', 'Peer'), true);
    assert.equal(b.allows('diaries', 'Other'), false);
});
test('wrong owner, wrong role, alias spoofing, copied persona and same-name identities deny sharing', t => {
    const f = fixture(t);
    for (const [id, subject, workspace] of [
        ['Other', { ...owner, prompt }], ['aa:Other', { ...aa, prompt }],
        ['Kerr', aa], ['aa:Kerr', owner],
        ['aa:Kerr', { ...aa, name: 'Other' }], ['aa:Kerr', { ...aa, alias: 'Other' }],
        ['Kerr', { kind: 'owner', prompt }], ['aa:Kerr', { kind: 'aa', name: 'Kerr', prompt }],
        ['Kerr', { ...owner, alias: 'Other' }], ['Kerr', undefined],
        ['aa:Kerr', aa, 'another-workspace']
    ]) assert.equal(f.create(id, subject, workspace).allows('diaries', 'Kerr notes'), false);
});
test('persona text is not an authority factor for an explicitly bound stable identity', t => {
    const f = fixture(t);
    for (const text of [prompt, 'edited native persona', '', undefined]) {
        for (const [id, subject] of [['Kerr', owner], ['aa:Kerr', aa]]) {
            const authority = f.create(id, { ...subject, prompt: text });
            assert(authority.allows('diaries', 'Kerr notes'));
            authority.assertCurrent();
        }
    }
});
test('binding ambiguity, unknown metadata and duplicate route-local grants fail closed', t => {
    const f = fixture(t);
    for (const bindings of [[binding, binding], [binding, { ...binding, ownerId: 'Other', aaBaseName: 'Other' }],
        [{ ...binding, ownerId: 42 }], [{ ...binding, promptSha256: '0'.repeat(64) }], { invalid: true }]) {
        f.write(bindings);
        assert.equal(f.create('Kerr', owner).allows('diaries', 'Kerr notes'), false);
        assert.equal(f.create('aa:Kerr', aa).allows('diaries', 'Kerr notes'), false);
    }
    f.write([binding], { Kerr: { diaries: ['Kerr notes'] }, 'aa:Kerr': { diaries: ['Other'] } });
    assert.equal(f.create('aa:Kerr', aa).allows('diaries', 'Other'), false);
    assert.equal(f.create('Kerr', owner).allows('diaries', 'Kerr notes'), false);
});
test('live scope and stable binding revocation fence accepted routes without fallback', t => {
    const f = fixture(t), a = f.create('Kerr', owner), b = f.create('aa:Kerr', aa);
    for (const x of [a, b]) assert(x.allows('diaries', 'Kerr notes'));
    f.write([]);
    for (const x of [a, b]) {
        assert.throws(() => x.assertCurrent(), { code: 'CORE_NATIVE_CAPABILITY_REVOKED' });
        x.beginResourceRead();
        assert.equal(x.allows('diaries', 'Kerr notes'), false);
    }
    f.write();
    const c = f.create('aa:Kerr', aa);
    assert(c.allows('diaries', 'Kerr notes'));
    f.write([{ ...binding, agentAlias: 'Different' }]);
    assert.throws(() => c.assertCurrent(), { code: 'CORE_NATIVE_CAPABILITY_REVOKED' });
    f.write();
    const d = f.create('aa:Kerr', aa);
    assert(d.allows('diaries', 'Kerr notes'));
    f.write([binding], { Kerr: { diaries: [] } });
    assert.throws(() => d.assertCurrent(), { code: 'CORE_NATIVE_CAPABILITY_REVOKED' });
});
test('legacy hash bindings require explicit conversion without disabling unrelated exact grants', t => {
    const f = fixture(t), warnings = [], warn = console.warn;
    console.warn = message => warnings.push(message);
    t.after(() => { console.warn = warn; });
    f.write([{ ...binding, promptSha256: '0'.repeat(64) }, { ownerId: 'Unrelated', aaBaseName: { toString: 0 } }], {
        Kerr: { diaries: ['Kerr notes'], TopicMemo: ['Peer'] },
        Peer: { diaries: ['Peer notes'] }, 'aa:Other': { diaries: ['Other notes'] }
    }, 1);
    assert(f.create('Peer').allows('diaries', 'Peer notes'));
    assert(f.create('aa:Other').allows('diaries', 'Other notes'));
    assert.equal(warnings.length, 0);
    const old = f.create('Kerr', owner);
    assert(old.allows('TopicMemo', 'Peer'));
    assert.equal(old.allows('diaries', 'Kerr notes'), false);
    assert.equal(f.create('aa:Kerr', aa).allows('diaries', 'Kerr notes'), false);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /CORE_NATIVE_BINDING_MIGRATION_REQUIRED/);
    f.write();
    old.beginResourceRead();
    assert.equal(old.allows('diaries', 'Kerr notes'), false);
    assert(f.create('Kerr', owner).allows('diaries', 'Kerr notes'));
    assert(f.create('aa:Kerr', aa).allows('diaries', 'Kerr notes'));
});
test('version 1 without bindings retains independent exact route grants', t => {
    const f = fixture(t);
    f.write(null, { Kerr: { diaries: ['Kerr notes'] }, 'aa:Other': { diaries: ['Other notes'] } }, 1);
    assert(f.create('Kerr').allows('diaries', 'Kerr notes'));
    assert(f.create('aa:Other').allows('diaries', 'Other notes'));
    assert.equal(f.create('Other', { ...owner, prompt }).allows('diaries', 'Kerr notes'), false);
});
test('native alias snapshot reuses original resolver; untrusted aliases and nested persona references reject', async () => {
    const m = new Map([['Kerr', prompt], ['Other', '{{Kerr}}']]);
    const ec = new ExecutionConfiguration({ isAgent: name => m.has(name), getAgentPrompt: async name => m.get(name) });
    const cfg = await ec.normalize({ ownerType: 'agent' }, { name: 'Kerr', model: 'fixture', systemPrompt: '{{Kerr}}' });
    assert.equal(cfg.promptPolicy, 'native-alias-snapshot');
    assert.equal(cfg.agentAlias, 'Kerr');
    assert.equal(cfg.systemPrompt, prompt);
    assert.equal(await ec.resolveAgentAlias('Kerr'), prompt);
    await assert.rejects(ec.resolveAgentAlias('Other'), { code: 'CONFIG_PROMPT_SNAPSHOT_UNAVAILABLE' });
    await assert.rejects(ec.resolveAgentAlias('Unknown'), { code: 'CONFIG_PROMPT_SNAPSHOT_UNAVAILABLE' });
});
test('accepted Work retains its stable authority and frozen persona after a native edit', async t => {
    const { CoreRunner } = require(BOX + '/core/runner');
    const native = require(BOX + '/modules/requestExecutionContext');
    const f = fixture(t), runner = Object.create(CoreRunner.prototype);
    const config = { name: 'Kerr', model: 'fixture', promptPolicy: 'native-alias-snapshot', agentAlias: 'Kerr', systemPrompt: prompt };
    const work = { id: 'accepted-work', principal: 'desktop:fixture', conversation_id: 'topic', status: 'running', group_ordinal: null, steering_count: 0, frozen_config_json: JSON.stringify(config) };
    let resolved = 0, executed = 0;
    Object.assign(runner, {
        readNativeGrants: f.read,
        isExternalWork: () => false, grantsForTopic: () => f.read,
        resolveAgentAlias: async () => { resolved++; return 'edited after acceptance'; },
        resolveAcceptedTopic: () => ({ workspace: 'personal', ownerId: 'Kerr' }),
        automaticCompaction: async () => {}, publish: () => {},
        buildPacket: async (_topic, _work, frozen) => ({ messages: [{ role: 'system', content: frozen.systemPrompt }] }),
        flowlock: { afterFinal: () => false, endWork: () => {} },
        store: {
            work: () => work, unresolved: () => false, saveFinal: () => {},
            transaction: fn => fn(), finish: () => { work.status = 'completed'; return { seq: 1 }; },
            setState: (_id, state, error) => { work.status = state; work.error = error; return work; },
            db: { prepare: () => ({ run: () => ({ changes: 1 }) }) }
        },
        chat: { executeTurn: async ({ body }, sink) => {
            executed++;
            assert.equal(body.messages[0].content, prompt);
            assert.equal(native.agentPrompt('Kerr'), prompt);
            assert(native.currentCoreNativeAuthority().allows('diaries', 'Kerr notes'));
            native.assertDispatch();
            sink.onModelFinal({ content: 'fixture completed' });
        } }
    });
    await runner.run(work, { controller: new AbortController(), approvals: new Map(), presentations: new Map() });
    assert.equal(work.status, 'completed', work.error);
    assert.equal(executed, 1);
    assert.equal(resolved, 0);
});
test('AA rejects an unavailable configured native persona before accepting a task', async () => {
    const { CoreAgentAssistant } = require(BOX + '/core/agentAssistant');
    const aa = Object.create(CoreAgentAssistant.prototype);
    aa.resolveAgentAlias = async () => { throw Object.assign(Error('unavailable'), { code: 'CONFIG_PROMPT_SNAPSHOT_UNAVAILABLE' }); };
    await assert.rejects(aa.accept({ id: 'work' }, {
        pluginName: 'AgentAssistant', requestId: 'work', nativeTaskId: 'task', agentBaseName: 'Kerr', agentName: 'Kerr'
    }, 'Kerr'), { code: 'CONFIG_PROMPT_SNAPSHOT_UNAVAILABLE' });
});

test('native AA distinguishes builtin and ordinary variables from actual persona references', async t => {
    assert.ok(process.env.VCP_TEST_SERVER, 'Use the isolated native host suite');
    const native = require(BOX + '/modules/requestExecutionContext');
    const manager = require(BOX + '/modules/agentManager');
    const plugin = require(BOX + '/Plugin/AgentAssistant/AgentAssistant');
    const originalAccept = native.acceptNativeTask, originalIsAgent = manager.isAgent;
    const cases = [
        ['BuiltinVariable', '{{MaidName}}', undefined],
        ['OrdinaryVariable', '{{VarFixturePrompt}}', undefined],
        ['NativeAlias', '{{Kerr}}', 'Kerr'],
        ['ExplicitAlias', '{{agent:Kerr}}', 'Kerr'],
        ['MissingExplicitAlias', '{{agent:MissingFixture}}', 'MissingFixture']
    ];
    const file = path.join(BOX, 'Plugin/AgentAssistant/config.json');
    assert.equal(fs.existsSync(file), false, 'Only create synthetic AA config in the clean copied host');
    fs.writeFileSync(file, JSON.stringify({ agents: cases.map(([name, systemPrompt]) => ({
        baseName: name, chineseName: name, modelId: 'fixture-only', systemPrompt
    })) }), { mode: 0o600, flag: 'wx' });
    manager.isAgent = alias => alias === 'Kerr';
    let captured;
    native.acceptNativeTask = async metadata => {
        captured = metadata;
        throw Object.assign(Error('stop before accepting a synthetic task'), { code: 'TEST_METADATA_CAPTURE' });
    };
    t.after(async () => {
        native.acceptNativeTask = originalAccept;
        manager.isAgent = originalIsAgent;
        await plugin.shutdown();
        fs.unlinkSync(file);
    });
    plugin.initialize({ PORT: '9', Key: 'fixture-only' }, { vcpLogFunctions: { pushVcpInfo() {} } });
    for (const [name, _template, expected] of cases) {
        captured = null;
        await assert.rejects(plugin.processToolCall({
            agent_name: name, task_delegation: 'true', prompt: 'synthetic metadata inspection'
        }), { code: 'TEST_METADATA_CAPTURE' });
        assert.equal(captured?.configuredPersonaAlias, expected, name);
        assert.equal(captured?.agentBaseName, name);
    }
});

test('v3 AA receives only explicit shared reads and the owner keeps its domain after an alias change', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-v3-aa-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    fs.writeFileSync(path.join(dir, 'native-capability-grants.json'), JSON.stringify({
        version: 3, workspace: 'personal', personalMemory: { Kerr: 'Personal notes' },
        agents: { Kerr: { diaries: ['Shared notes'] } }, diaryBindings: [binding]
    }), { mode: 0o600 });
    const read = createGrantReader(dir, id => id === 'Kerr');
    const assistant = createWorkAuthority(read, 'personal', 'aa:Kerr', () => {}, aa);
    assert(assistant.allows('diaries', 'Shared notes'));
    assert.equal(assistant.allows('diaries', 'Personal notes'), false);
    assert.equal(assistant.ownsDiary('Personal notes'), false);
    const current = createWorkAuthority(read, 'personal', 'Kerr', () => {}, { kind: 'owner', alias: 'Other' });
    assert(current.allows('diaries', 'Shared notes'));
    assert(current.ownsDiary('Personal notes'));
});

test('mobile admission, persona edit and group-member retirement share the formal Owner authority', async t => {
    const { coreFixture } = require('./fixtures/coreSingleHarness.cjs');
    const f = await coreFixture(t, { config: {}, executeTurn() { throw Error('No model needed'); } }, {
        modelCatalog: async () => ({ status: 200, data: { purpose: 'chat', data: [{ id: 'synthetic' }] } })
    });
    fs.writeFileSync(path.join(f.directory, 'native-capability-grants.json'), JSON.stringify({
        version: 3, workspace: f.workspace, agents: {}, personalMemory: {}
    }), { mode: 0o600 });
    const mobile = await f.pair('mobile', ['read', 'execute', 'create-agent']);
    const create = async requestId => {
        const response = await f.request('/mobile/api/core/personal/agent-creation', { headers: {
            cookie: mobile.cookie, 'x-nativesync-entry-id': mobile.identity.entryId,
            'x-nativesync-session-marker': mobile.identity.sessionMarker
        }, body: { requestId, name: 'Same name', model: 'synthetic' } });
        assert.equal(response.status, 200);
        return response.json();
    };
    const authority = id => createWorkAuthority(f.core.readNativeGrants, f.workspace, id, () => {}, { kind: 'owner' });
    const current = await create('memory-owner-creation-1');
    assert.deepEqual(await create('memory-owner-creation-1'), current);
    const groupSpeaker = authority(current.agentId);
    const folder = groupSpeaker.personalFolder();
    assert.ok(groupSpeaker.ownsDiary(folder));
    await f.core.local.defineAgent(current.agentId, { version: 1, config: {
        name: 'Edited name', model: 'synthetic', systemPrompt: 'New persona'
    } }, () => {});
    assert.equal(authority(current.agentId).personalFolder(), folder);
    f.core.local.remove('agent', current.agentId, null, f.core.local.actor, 'retire-memory-owner', () => {});
    assert.throws(() => groupSpeaker.assertCurrent(), { code: 'CORE_NATIVE_CAPABILITY_REVOKED' });
    const recreated = await create('memory-owner-creation-2');
    assert.notEqual(recreated.agentId, current.agentId);
    const next = authority(recreated.agentId);
    assert.notEqual(next.personalFolder(), folder);
    assert.equal(next.allows('diaries', folder), false);
});

test('invitation grants retain exact peer bounds across scope loss, mixed names and malformed ceilings',t=>{
    const f=fixture(t);
    const apply=policy=>f.write(null,{Kerr:policy});
    const fresh=()=>f.create('Kerr',owner);
    const named={projectInviteRead:['aa:星舟','aa:Reader'],projectInviteEdit:['aa:Editor']};
    apply(named);
    const wake=fresh();
    assert.equal(wake.projectInviteAccess('星舟'),'read');
    assert.equal(wake.projectInviteAccess('Reader'),'read');
    assert.equal(wake.projectInviteAccess('reader'),undefined);
    assert.equal(wake.projectInviteAccess('Editor'),'edit');
    apply({projectDelegation:'edit'});
    assert.equal(wake.projectInviteAccess('Reader'),undefined);
    const next=fresh();
    assert.equal(next.projectInviteAccess('星舟'),'edit');
    apply({...named,projectDelegation:'read'});
    assert.equal(next.projectInviteAccess('Editor'),'read');
    assert.equal(next.projectInviteAccess('New'),undefined);
    apply(named);
    assert.equal(next.projectInviteAccess('Editor'),undefined);
    for(const bad of [null,true,'all','',[],{}]){
        apply({...named,projectDelegation:bad});
        assert.equal(fresh().projectInviteAccess('Editor'),undefined);
    }
    apply({projectDelegation:'edit',projectInviteRead:[]});
    assert.equal(fresh().projectInviteAccess('Reader'),undefined);
    apply({});
    assert.equal(fresh().projectInviteAccess('Reader'),undefined);
});
