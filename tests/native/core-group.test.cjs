'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { BOX, CHAT, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

const members = [
    { id: 'memberA', name: 'Member A', model: 'synthetic', systemPrompt: 'First speaker' },
    { id: 'memberB', name: 'Member B', model: 'synthetic', systemPrompt: 'Second speaker' }
];
const ids = members.map(member => member.id);
const group = (f, mode) => f.define({ ownerType: 'group', ownerId: mode, name: mode,
    config: { group: { name: mode, mode, members: ids }, agents: members } });

test('Core regular groups share native scheduling, context and official history across clients', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const sequential = await group(f, 'sequential');
    const natural = await group(f, 'naturerandom');
    const inviteOnly = await group(f, 'invite_only');
    for (const mode of ['jev','game']) await assert.rejects(group(f, mode), { code: 'CORE_GROUP_MODE_NOT_MIGRATED' });
    const reader = await f.mobile(['read']);
    const phone = await f.mobile();
    const desktop = await f.desktop();
    const session = await f.request('/mobile/api/session', { headers: { cookie: phone.cookie } }).then(r => r.json());
    const directoryGroup = session.topics.find(topic => topic.key === inviteOnly.key);
    assert.deepEqual(directoryGroup.members, [
        { id: ids[0], name: 'Member A', unavailable: false },
        { id: ids[1], name: 'Member B', unavailable: false }
    ]);
    const observer = new AbortController();
    const events = [];
    const { consumeSharedEvents } = await import(CHAT + '/modules/services/nativeSync/sharedEventClient.mjs');
    const stream = consumeSharedEvents(await reader.observe(sequential.route + '/observe', observer.signal),
        (payload, type) => events.push({ payload, type }), { signal: observer.signal, envelope: true }).catch(error => { if (!observer.signal.aborted) throw error; });
    const settled = id => wait(() => f.core.store.work(id)?.status === 'completed', 'group completion');
    try {
        const png = await require(BOX + '/node_modules/sharp')({
            create: { width: 16, height: 16, channels: 3, background: '#ff5500' }
        }).png().toBuffer();
        const file = path.join(desktop.data, 'UserData', 'attachments', 'group-image.png');
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, png);
        const sent = await desktop.runtime.coreSingle.send(sequential.descriptor,
            { id: 'native-group-user', role: 'user', content: 'Group fixture prompt',
                attachments: [{ id: 'group-image', name: 'group-image.png', type: 'image/png', size: png.length, internalPath: file }] });
        const id = sent.serverSession.executionId;
        await settled(id);
        const snapshot = await reader.call(sequential.route + '/messages');
        assert.deepEqual(snapshot.messages.map(row => row.role), ['user','assistant','assistant']);
        assert.deepEqual(snapshot.messages.slice(1).map(row => row.agentId), ids);
        assert.equal(snapshot.messages[1].sourceWorkId, id);
        const traces = (await desktop.runtime.coreSingle.modelTrajectory(sequential.descriptor, 10)).records;
        assert.deepEqual(traces.map(call => [call.source.workId, call.source.kind, call.source.agentId, call.replyMessageId]),
            snapshot.messages.slice(1).map(row => [id, 'group', row.agentId, row.id]));
        assert.match(traces[1].request.messages.map(message => message.parts.map(part => part.text).join('')).join(' '), /Second speaker/);
        assert.match(JSON.stringify(provider.calls[1].messages), /core reply/);
        assert.equal(provider.calls.slice(0, 2).filter(call => call.messages.some(message =>
            Array.isArray(message.content) && message.content.some(part => part.type === 'image_url'))).length, 2);
        await wait(() => events.some(row => row.type === 'work_state' && row.payload.status === 'completed'), 'group observation final');
        await t.test('nonstream group previews carry both speaker identities', () => {
            const previews = events.filter(row => row.type === 'work_preview' && row.payload.speaker);
            assert.deepEqual(previews.map(({ payload }) => [payload.step, payload.speaker, payload.speakerName, payload.text]),
                members.map((member, step) => [step, member.id, member.name, '']));
            assert.deepEqual(snapshot.messages.slice(1).map(row => row.name), members.map(member => member.name));
        });
        assert.deepEqual((await desktop.runtime.coreSingle.history(sequential.descriptor)).history.map(row => row.id),
            snapshot.messages.map(row => row.id));
    } finally {
        observer.abort();
        await stream;
    }
    const input = { requestId: 'natural-fixture-request', text: '@Member B Natural prompt' };
    await settled((await phone.call(natural.route + '/send', input, 202)).id);
    assert.ok((await reader.call(natural.route + '/messages')).messages.length >= 2);
    await settled((await phone.call(inviteOnly.route + '/send', { ...input, requestId: 'invite-only-fixture' }, 202)).id);
    const calls = provider.calls.length;
    const invitation = { agentId: ids[1], requestId: 'invite-second' };
    const invited = await phone.call(inviteOnly.route + '/invitations', invitation, 202);
    assert.equal(invited.recovery.kind, 'invitation');
    assert.equal((await phone.call(inviteOnly.route + '/invitations', invitation, 202)).id, invited.id);
    await settled(invited.id);
    assert.equal(provider.calls.length, calls + 1);
    const history = (await reader.call(inviteOnly.route + '/messages')).messages;
    assert.deepEqual(history.map(row => row.role), ['user','assistant']);
    assert.equal(history.at(-1).agentId, ids[1]);
});

test('Core settles a recovered group final and runs only the next undispatched member', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { key } = await group(f, 'sequential');
    const { core, workspace } = f;
    core.runner.draining = true;
    const actor = core.local.actor;
    const topic = core.topic(actor, workspace, key, 'execute');
    const { workId } = core.store.admit(topic, actor.principal, 'group-recover-id', { text: 'Original request' }, () => ({
        config: { ...core.configuration(topic), groupId: topic.ownerId, topicId: topic.topicId }, attachments: []
    }));
    core.store.db.prepare("UPDATE works SET status='running',dispatched=1,group_plan_json=? WHERE id=?")
        .run(JSON.stringify(ids), workId);
    core.store.saveFinal(core.store.work(workId), 'saved member final');
    const reopened = await f.restart();
    await wait(() => reopened.store.work(workId)?.status === 'completed', 'next speaker after restart');
    assert.equal(provider.calls.length, 1);
    assert.match(JSON.stringify(provider.calls[0].messages), /saved member final/);
    assert.deepEqual(reopened.store.snapshot(key, Number.MAX_SAFE_INTEGER, 100).slice(1).map(row => row.agentId), ids);
});

test('an empty-topic invitation and redo use Core without placeholder messages', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { key, descriptor } = await group(f, 'invite_only');
    const { runtime } = await f.desktop();
    const client = runtime.coreSingle;
    const invitation = await client.invite(descriptor, ids[0]);
    await wait(() => f.core.store.work(invitation.id)?.status === 'completed', 'empty invitation');
    assert.equal(f.core.store.work(invitation.id).user_message_id, null);
    const first = (await client.history(descriptor)).history;
    assert.deepEqual(first.map(row => row.role), ['assistant']);
    const original = first[0].id;
    const redo = await client.invite(descriptor, ids[0], { id: original });
    await wait(() => f.core.store.work(redo.id)?.status === 'completed', 'redo');
    const history = (await client.history(descriptor)).history;
    assert.equal(history.length, 1);
    assert.notEqual(history[0].id, original);
    assert.equal(provider.calls.length, 2);
    assert.equal(f.core.store.changes(key, 0, 10).find(event => event.action === 'delete').messageId, original);
});

for (const action of ['cancel', 'incomplete', 'retire']) {
    test('a late group observer sees the current member and no partial final on ' + action, async t => {
        const provider = await localProvider(t);
        const f = await coreFixture(t, host(provider).chat);
        const { route } = await f.define({ ownerType: 'group', ownerId: 'group-preview', config: {
            group: { name: 'Observed group', mode: 'sequential', members: ids },
            agents: members.map(member => ({ ...member, streamOutput: true }))
        } });
        let unfinished;
        provider.setReply((_body, res) => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            if (provider.calls.length === 1) {
                res.end('data: {"choices":[{"index":0,"delta":{"content":"first final"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
            } else {
                unfinished = res;
                res.write('data: {"choices":[{"index":0,"delta":{"content":"second partial"},"finish_reason":null}]}\n\n');
            }
        });
        const phone = await f.mobile();
        const reader = await f.mobile(['read']);
        const { consumeSharedEvents } = await import(CHAT + '/modules/services/nativeSync/sharedEventClient.mjs');
        const observer = new AbortController();
        const events = [];
        let live;
        try {
            const work = await phone.call(route + '/send', { requestId:'preview-' + action, text:'start' }, 202);
            await wait(() => unfinished && [...f.core.runner.running.values()].some(turn=>turn.text==='second partial'), 'streaming second member');
            live = consumeSharedEvents(await reader.observe(route + '/observe', observer.signal),
                (payload, type) => events.push({ payload, type }), { signal:observer.signal, envelope:true })
                .catch(error=>{ if (!observer.signal.aborted) throw error; });
            await wait(() => events.some(e=>e.type==='work_preview'), 'reconnected Work preview');
            assert.deepEqual(events.find(e=>e.type==='work_preview').payload, {
                workId:work.id, text:'second partial', speaker:ids[1], speakerName:members[1].name, step:1
            });
            if (action === 'cancel') await phone.call(route + '/works/' + work.id + '/cancel', { requestId:'preview-cancel-turn' });
            else if (action === 'retire') {
                f.core.local.remove('agent', ids[1], null, f.core.local.actor, 'retire-active-speaker', () => {});
                unfinished.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
            } else unfinished.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n');
            const terminal = { cancel: 'cancelled', retire: 'failed', incomplete: 'review_required' }[action];
            await wait(() => events.some(e=>e.type==='work_state' && e.payload.status===terminal), 'group stopped with '+terminal);
            const history = (await reader.call(route + '/messages')).messages;
            assert.deepEqual(history.map(row=>row.content), ['start','first final']);
            assert.equal(history[1].agentId, ids[0]);
            assert.equal(provider.calls.length, 2);
        } finally {
            observer.abort();
            unfinished?.destroy();
            await live;
        }
    });
}

test('mobile regenerates the last group reply with its original speaker and keeps the old reply until commit', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { route, key } = await group(f, 'invite_only');
    const phone = await f.mobile();
    const viewer = await f.mobile(['read']);
    const initial = await phone.call(route + '/invitations', {
        requestId: 'fixture-mobile-group-first', agentId: ids[0]
    }, 202);
    await wait(() => f.core.store.work(initial.id)?.status === 'completed', 'group invitation settles');
    const source = (await phone.call(route + '/messages')).messages[0];
    const redo = route + '/messages/' + source.id + '/redo';
    const body = { requestId: 'fixture-mobile-group-redo', revision: source.revision };
    assert.equal(source.agentId, ids[0]);
    await viewer.call(redo, body, 403);
    const conflict = await phone.call(redo, { ...body, requestId: 'fixture-mobile-stale-redo', revision: 999 }, 409);
    assert.equal(conflict.error.code, 'MESSAGE_REVISION_CONFLICT');
    await phone.call(redo, { ...body, agentId: ids[1] }, 400);

    let upstream;
    provider.setReply((_body, res) => { upstream = res; });
    const accepted = await phone.call(redo, body, 202);
    await wait(() => upstream, 'mobile group redo dispatches');
    assert.deepEqual((await phone.call(route + '/messages')).messages.map(m => m.id), [source.id]);
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1)), new RegExp(source.content));
    upstream.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Mobile group replacement.' }, finish_reason: 'stop' }] }));
    await wait(() => f.core.store.work(accepted.id)?.status === 'completed', 'mobile group redo commits');
    const [replacement] = (await phone.call(route + '/messages')).messages;
    assert.equal(replacement.agentId, source.agentId);
    assert.notEqual(replacement.id, source.id);
    assert.equal(f.core.store.changes(key, 0, 10).find(r => r.action === 'delete').messageId, source.id);
    assert.equal((await phone.call(redo, body, 202)).id, accepted.id);
    provider.setReply((_body, res) => { res.writeHead(400); res.end('{}'); });
    const failure = await phone.call(route + '/messages/' + replacement.id + '/redo',
        { requestId: 'fixture-mobile-group-failure', revision: replacement.revision }, 202);
    await wait(() => ['failed','review_required'].includes(f.core.store.work(failure.id)?.status), 'failed group redo settles');
    assert.deepEqual((await phone.call(route + '/messages')).messages.map(m => m.id), [replacement.id]);
    provider.setReply((_body, res) => res.end(JSON.stringify({ choices: [{ message: {
        role: 'assistant', content: 'Follow-up invitation.' }, finish_reason: 'stop' }] })));
    const later = await phone.call(route + '/invitations', {
        requestId: 'fixture-mobile-follow-up', agentId: ids[0]
    }, 202);
    await wait(() => f.core.store.work(later.id)?.status === 'completed', 'follow-up invitation settles');
    const laterWork = f.core.store.work(later.id);
    assert.equal(laterWork.user_message_id, replacement.id);
    const laterRedo = await phone.call(route + '/messages/' + laterWork.reply_message_id + '/redo', {
        requestId: 'fixture-redo-with-assistant-anchor', revision: 1
    }, 202);
    await wait(() => f.core.store.work(laterRedo.id)?.status === 'completed', 'assistant-anchored redo settles');
    assert.equal(f.core.store.work(laterRedo.id).user_message_id, replacement.id);
    const visible = (await phone.call(route + '/messages')).messages;
    assert.deepEqual(visible.map(m => m.id), [replacement.id, f.core.store.work(laterRedo.id).reply_message_id]);
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM messages WHERE conversation_id=? AND role='user'").get(key).n, 0);
});

test('group steering continues the current native speaker and commits one reply per member', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const topic = await group(f, 'sequential');
    const phone = await f.mobile();
    let upstream;
    const answer = (res, content) => res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }]
    }));
    provider.setReply((_body, res) => {
        if (!upstream) upstream = res;
        else answer(res, 'Steered group member reply.');
    });
    const accepted = await phone.call(topic.route + '/send', {
        requestId: 'group-steering-source', text: 'Start group fixture.'
    }, 202);
    await wait(() => upstream, 'first speaker dispatched');
    const request = { requestId: 'group-steering-message', text: 'Use the updated group constraint.' };
    const route = topic.route + '/works/' + accepted.id + '/steer';
    const steered = await phone.call(route, request, 202);
    assert.deepEqual(await phone.call(route, request, 202), steered);
    answer(upstream, 'Superseded member draft.');
    await wait(() => f.core.store.work(accepted.id)?.status === 'completed', 'group finishes after steer');
    assert.equal(provider.calls.length, 3);
    assert.match(JSON.stringify(provider.calls[1].messages), /updated group constraint/);
    const history = await phone.call(topic.route + '/messages');
    assert.deepEqual(history.messages.filter(message => message.role === 'assistant').map(message => message.agentId), ids);
    assert.equal(history.messages.filter(message => message.id === steered.messageId).length, 1);
    assert.deepEqual(history.messages.map(message => message.role), ['user', 'user', 'assistant', 'assistant']);
    assert.doesNotMatch(JSON.stringify(history), /Superseded member draft/);
    const page = await phone.call(topic.route + '/messages?limit=3');
    assert.equal(page.messages[0].id, steered.messageId);
    const older = await phone.call(topic.route + '/messages?before=' + page.nextBefore);
    assert.equal(older.messages.length, 1);
    assert.equal(older.messages[0].content, 'Start group fixture.');

});

test('group Flowlock starts and settles one native group continuation', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const topic = await group(f, 'sequential');
    const phone = await f.mobile();
    provider.setReply((_body, res) => res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Group heartbeat complete.\n[[Flowlock::Stop]]' }, finish_reason: 'stop' }]
    })));
    await phone.call(topic.route + '/flowlock', {
        requestId: 'native-group-flowlock-start', action: 'start', immediate: true, prompt: 'Group heartbeat fixture.'
    });
    await wait(() => f.core.store.db.prepare(
        "SELECT 1 FROM works WHERE conversation_id=? AND request_id LIKE 'flowlock_%' AND status='completed'"
    ).get(topic.key), 'group Flowlock work settles');
    assert.deepEqual(f.core.runner.flowlock.state(topic.key), { active: false });
    const { messages } = await phone.call(topic.route + '/messages');
    assert.equal(messages[0].name, 'Flowlock');
    assert.deepEqual(messages.slice(1).map(message => message.agentId), ids);
});

test('group compaction keeps the visible history and uses its checkpoint for the next member', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const topic = await group(f, 'sequential');
    const desktop = await f.desktop();
    const phone = await f.mobile();
    const result = await phone.call(topic.route + '/send', {
        requestId: 'native-group-before-compaction', text: 'Old group history marker'
    }, 202);
    await wait(() => f.core.store.work(result.id)?.status === 'completed', 'initial group history');
    const path = desktop.runtime.coreSingle.route(desktop.runtime.coreSingle.mapping(topic.descriptor), 'compact');
    const receipt = await desktop.runtime.send(path, { body: {
        requestId: 'group-compaction-fixture', model: 'synthetic'
    } });
    assert.equal(receipt.success, true);
    const history = await phone.call(topic.route + '/messages');
    assert(history.messages.some(message => message.content === 'Old group history marker'));
    assert(history.messages.some(message => message.id === receipt.messageId && message.contextCompaction));
    const next = await phone.call(topic.route + '/send', {
        requestId: 'native-group-after-compaction', text: 'Continue from group checkpoint.'
    }, 202);
    await wait(() => f.core.store.work(next.id)?.status === 'completed', 'group consumes checkpoint');
    const wire = JSON.stringify(provider.calls.at(-2).messages);
    assert.doesNotMatch(wire, /Old group history marker/);
    assert.match(wire, /Continue from group checkpoint/);
});

test('mobile can regenerate an earlier group member using the exact acknowledged suffix', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { route } = await group(f, 'sequential');
    const phone = await f.mobile();
    provider.setReply((_body, response) => {
        const content = ['Original A', 'Original B', 'Replacement A'][provider.calls.length - 1];
        response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
    const initial = await phone.call(route + '/send', { requestId: 'mobile-group-before', text: 'Group seed' }, 202);
    await wait(() => f.core.store.work(initial.id)?.status === 'completed', 'both members respond');
    const original = (await phone.call(route + '/messages')).messages;
    const [, target, suffix] = original;
    assert.equal(target.agentId, ids[0]);
    assert.equal(suffix.agentId, ids[1]);
    const redo = route + '/messages/' + target.id + '/redo';
    const request = { requestId: 'mobile-group-older', revision: target.revision,
        expectedTail: [{ id: suffix.id, revision: suffix.revision }] };
    const stale = await phone.call(redo, { ...request, expectedTail: [{ id: suffix.id, revision: suffix.revision + 1 }] }, 409);
    assert.equal(stale.error.code, 'CORE_REGENERATION_HISTORY_CHANGED');
    assert.deepEqual((await phone.call(route + '/messages')).messages.map(row => row.id), original.map(row => row.id));
    const accepted = await phone.call(redo, request, 202);
    await wait(() => f.core.store.work(accepted.id)?.status === 'completed', 'older reply is committed');
    const final = (await phone.call(route + '/messages')).messages;
    assert.deepEqual(final.map(row => row.content), ['Group seed', 'Replacement A']);
    assert.equal(final.at(-1).agentId, ids[0]);
    assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages), /Original A|Original B/);
    assert.equal((await phone.call(redo, request, 202)).id, accepted.id);
});
