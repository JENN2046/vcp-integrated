'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const BOX = process.env.VCP_TEST_SERVER || path.resolve(__dirname, '../../apps/server');
const { CoreService } = require(BOX + '/core/service');
const { CoreStore } = require(BOX + '/core/store');
const { LocalWorkspace, localTopicKey } = require(BOX + '/core/localWorkspace');

const agent = (systemPrompt = '{{NativeOne}}') => ({
    name: 'Synthetic owner', model: 'synthetic-model', systemPrompt
});

// Admission tests use the real service, workspace normalization and SQLite store.
// The scheduler does not run, and all native persona reads are synthetic.
function fixture(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'core-persona-admission-'));
    const prompts = new Map([['NativeOne', 'Native persona version one.'], ['NativeTwo', 'Second native persona.']]);
    const reads = [];
    let nextRead;
    const manager = {
        isAgent: alias => prompts.has(alias),
        async getAgentPrompt(alias) {
            reads.push(alias);
            const intercept = nextRead;
            nextRead = null;
            return intercept ? intercept(alias) : prompts.get(alias);
        }
    };
    const core = Object.create(CoreService.prototype);
    core.workspace = 'personal';
    core.store = new CoreStore(path.join(directory, 'core.sqlite'), core.workspace);
    core.local = new LocalWorkspace(core.store, core.workspace, manager);
    core.runner = { draining: false, publish() {}, wake() {} };
    core.attachments = { topics: new Map(), claim: () => [], associate() {} };
    t.after(() => {
        core.store.db.close();
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const actor = core.local.actor;
    async function define(config = agent(), { ownerType = 'agent', ownerId = 'owner', topicId = 'topic' } = {}) {
        const key = localTopicKey(ownerType, ownerId, topicId);
        const body = { ownerType, ownerId, topicId, name: 'Synthetic topic', config };
        await core.local.define(key, body, value => core.supportsGroup(value));
        return { topic: core.topic(actor, core.workspace, key, 'execute'), body };
    }
    const send = (topic, requestId, text = 'Synthetic input') =>
        core.send(topic, actor.principal, { requestId, text }, () => core.topic(actor, core.workspace, topic.key, 'execute'), actor);
    const frozen = receipt => JSON.parse(core.store.work(receipt.workId).frozen_config_json);
    const counts = () => Object.fromEntries(['works', 'messages', 'idempotency_receipts'].map(table =>
        [table, core.store.db.prepare('SELECT count(*) n FROM ' + table).get().n]));
    function pauseNextRead() {
        const started = Promise.withResolvers(), finished = Promise.withResolvers();
        nextRead = async alias => {
            const snapshot = prompts.get(alias);
            started.resolve();
            await finished.promise;
            return snapshot;
        };
        return { started: started.promise, release: () => finished.resolve() };
    }
    return { core, actor, prompts, reads, define, send, frozen, counts, pauseNextRead };
}

test('each new Work refreshes native persona while replay, steering and recovery retain its accepted snapshot', async t => {
    const f = fixture(t);
    const { topic } = await f.define();
    const storedDefinition = f.core.local.row('personal', topic.key).configuration;
    f.prompts.set('NativeOne', 'Native persona version two.');
    const first = await f.send(topic, 'persona_first');
    assert.equal(f.frozen(first).systemPrompt, 'Native persona version two.');
    assert.equal(f.frozen(first).agentAlias, 'NativeOne');
    assert.equal(f.frozen(first).promptTemplate, '{{NativeOne}}');
    assert.equal(f.core.local.row('personal', topic.key).configuration, storedDefinition);

    f.prompts.delete('NativeOne');
    f.reads.length = 0;
    assert.deepEqual(await f.send(topic, 'persona_first'), first);
    f.core.store.steer(topic.key, f.actor.principal, 'persona_steer', first.workId, 'Synthetic continuation');
    f.core.store.recover(() => true);
    assert.equal(f.frozen(first).systemPrompt, 'Native persona version two.');
    assert.equal(f.core.store.work(first.workId).steering_count, 1);
    assert.deepEqual(f.reads, []);
    const priorCounts = f.counts();
    await assert.rejects(f.send(topic, 'persona_missing'), { code: 'CONFIG_PROMPT_SNAPSHOT_UNAVAILABLE' });
    assert.deepEqual(f.counts(), priorCounts);

    f.prompts.set('NativeOne', 'Native persona version three.');
    const second = await f.send(topic, 'persona_second');
    assert.notEqual(first.workId, second.workId);
    assert.equal(f.frozen(second).systemPrompt, 'Native persona version three.');
    assert.equal(f.frozen(first).systemPrompt, 'Native persona version two.');
});

test('desktop persona text stays authoritative without native alias lookups', async t => {
    const f = fixture(t);
    const { topic } = await f.define(agent('Synthetic desktop instructions.'));
    f.reads.length = 0;
    const receipt = await f.send(topic, 'desktop_persona');
    assert.equal(f.frozen(receipt).promptPolicy, 'desktop');
    assert.equal(f.frozen(receipt).systemPrompt, 'Synthetic desktop instructions.');
    assert.deepEqual(f.reads, []);
});

test('group admission snapshots each distinct native alias once and preserves unavailable and desktop members', async t => {
    const f = fixture(t);
    const config = {
        group: { name: 'Synthetic group', mode: 'sequential', members: ['a', 'b', 'c', 'gone'] },
        agents: [
            { id: 'a', ...agent() }, { id: 'b', ...agent() },
            { id: 'c', ...agent('Synthetic desktop member.') }, { id: 'gone', unavailable: true }
        ]
    };
    const { topic } = await f.define(config, { ownerType: 'group', ownerId: 'group' });
    f.prompts.set('NativeOne', 'New shared native persona.');
    f.reads.length = 0;
    const first = await f.send(topic, 'group_persona');
    const snapshot = f.frozen(first);
    assert.deepEqual(f.reads, ['NativeOne']);
    assert.deepEqual(snapshot.agents.map(a => a.systemPrompt),
        ['New shared native persona.', 'New shared native persona.', 'Synthetic desktop member.', undefined]);
    assert.deepEqual(snapshot.agents[3], { id: 'gone', unavailable: true });

    f.prompts.set('NativeOne', 'Native invitation persona.');
    const invitation = await f.core.invite(topic, f.actor, { requestId: 'group_invite', agentId: 'a' }, () => {});
    assert.equal(f.frozen(invitation).agents[0].systemPrompt, 'Native invitation persona.');
    f.core.store.insertMessage({
        id: 'synthetic_group_reply', key: topic.key, role: 'assistant', content: 'Synthetic prior response',
        historyMetadata: { agentId: 'a', groupId: topic.ownerId, topicId: topic.key, isGroupMessage: true }
    });
    f.prompts.set('NativeOne', 'Native redo persona.');
    const redo = { id: 'synthetic_group_reply', revision: 1 };
    const request = { requestId: 'group_redo', agentId: 'a' };
    const replacement = await f.core.invite(topic, f.actor, request, () => {}, redo);
    assert.equal(f.frozen(replacement).agents[0].systemPrompt, 'Native redo persona.');
    assert.equal(f.core.store.db.prepare('SELECT deleted FROM messages WHERE id=?').get(redo.id).deleted, 1);
    assert.equal(f.frozen(first).agents[0].systemPrompt, 'New shared native persona.');
    f.prompts.delete('NativeOne');
    assert.deepEqual(await f.core.invite(topic, f.actor, request, () => {}, redo), replacement);
});

for (const changed of ['topic', 'owner', 'group-member']) {
    test('concurrent ' + changed + ' configuration changes reject stale admission without partial writes', async t => {
        const f = fixture(t);
        const group = changed === 'group-member';
        const config = group
            ? { group: { name: 'Synthetic group', mode: 'sequential', members: ['owner'] },
                agents: [{ id: 'owner', ...agent() }] }
            : agent();
        const { topic, body } = await f.define(config, { ownerType: group ? 'group' : 'agent' });
        if (changed !== 'topic') await f.core.local.defineAgent('owner', { config: agent() }, () => {});
        const paused = f.pauseNextRead();
        const pending = f.send(topic, 'concurrent_' + changed.replace('-', '_'));
        await paused.started;
        if (changed === 'topic') {
            await f.core.local.define(topic.key, { ...body, config: agent('Changed topic instructions.') }, () => true);
        } else {
            await f.core.local.defineAgent('owner', { version: 1, config: agent('Changed owner instructions.') }, () => {});
        }
        paused.release();
        await assert.rejects(pending, { code: 'CORE_DEFINITION_CHANGED' });
        assert.deepEqual(f.counts(), { works: 0, messages: 0, idempotency_receipts: 0 });
        const retry = await f.send(topic, 'retry_' + changed.replace('-', '_'));
        assert.equal(group ? f.frozen(retry).agents[0].systemPrompt : f.frozen(retry).systemPrompt,
            changed === 'topic' ? 'Changed topic instructions.' : 'Changed owner instructions.');
    });
}

test('a concurrent duplicate request returns the committed Work before checking obsolete preparation', async t => {
    const f = fixture(t);
    const { topic, body } = await f.define();
    const paused = f.pauseNextRead();
    const waiting = f.send(topic, 'duplicate_persona');
    await paused.started;
    f.prompts.set('NativeOne', 'The winning accepted persona.');
    const accepted = await f.send(topic, 'duplicate_persona');
    await f.core.local.define(topic.key, { ...body, config: agent('Later desktop instructions.') }, () => true);
    paused.release();
    assert.deepEqual(await waiting, accepted);
    assert.equal(f.frozen(accepted).systemPrompt, 'The winning accepted persona.');
    assert.deepEqual(f.counts(), { works: 1, messages: 1, idempotency_receipts: 1 });
});

test('mobile model lookup completes before the native snapshot and retains the chosen override', async t => {
    const f = fixture(t);
    const { topic } = await f.define();
    f.core.remote = {};
    f.core.availableChatModelIds = async () => {
        f.prompts.set('NativeOne', 'Native persona after model selection.');
        return ['synthetic-override'];
    };
    const receipt = await f.core.send(topic, 'mobile:synthetic', {
        requestId: 'mobile_persona', text: 'Synthetic input', model: 'synthetic-override'
    }, () => {}, { kind: 'mobile', sourceId: 'synthetic' });
    assert.equal(f.frozen(receipt).systemPrompt, 'Native persona after model selection.');
    assert.equal(f.frozen(receipt).model, 'synthetic-override');
});

test('TopicSponsor creates a fresh target persona snapshot and replays it without native rereads', async t => {
    const f = fixture(t);
    const source = (await f.define(agent('Synthetic source persona.'), { ownerId: 'source', topicId: 'origin' })).topic;
    const target = (await f.define(agent(), { ownerId: 'target', topicId: 'destination' })).topic;
    const parent = await f.send(source, 'sponsor_parent');
    f.core.store.setState(parent.workId, 'running');
    const invocation = { invocationId: 'synthetic_sponsor_invocation' };
    f.core.store.db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES(?,?,'TopicSponsor','dispatched')")
        .run(invocation.invocationId, parent.workId);
    const work = f.core.store.work(parent.workId);
    const args = { topic_id: target.key, message: 'Synthetic sponsored input' };
    f.prompts.set('NativeOne', 'New target persona.');
    const result = await f.core.deliverSponsoredMessage(work, invocation, args);
    assert.equal(f.frozen(result.result).systemPrompt, 'New target persona.');
    assert.equal(f.frozen(result.result).sponsoredByWorkId, parent.workId);
    f.prompts.delete('NativeOne');
    f.reads.length = 0;
    assert.deepEqual(await f.core.deliverSponsoredMessage(work, invocation, args), result);
    assert.deepEqual(f.reads, []);
});
