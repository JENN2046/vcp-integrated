'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { coreFixture, wait, BOX, CHAT, localProvider, host } = require('./fixtures/coreSingleHarness.cjs');

const fixtureConfig = { name: 'Fixture Agent', model: 'synthetic', systemPrompt: 'Isolated fixture.' };

test('S7 closed fork sends a single sponsored delivery to a second formal fork', async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const f = await coreFixture(t, chat);
    const { core } = f;
    const src = await f.define({ config: fixtureConfig });
    const dst = await f.define({ ownerId: 'peer-agent', topicId: 'peer-topic', name: 'Peer destination',
        config: { name: 'Peer Agent', model: 'peer-model', systemPrompt: 'Peer context' } });
    pluginManager.plugins.set('TopicSponsor', { name: 'TopicSponsor', pluginType: 'distributed' });
    t.after(() => pluginManager.plugins.delete('TopicSponsor'));

    const phone = await f.mobile();
    const fork=async p=>{
        const id=require('node:crypto').randomUUID();
        core.store.ensureConversation(core.topic(core.local.actor,f.workspace,p.key,'execute'));
        core.store.insertMessage({key:p.key,id,role:'user',content:'sync anchor'});
        const t=await phone.call('/core/personal/topic-creation',{sourceKey:p.key,name:'fork',requestId:require('node:crypto').randomUUID(),branchFrom:{messageId:id,revision:1}});
        return {...t,descriptor:{...p.descriptor,topicId:t.topicId},route:'/core/personal/'+t.key};
    };
    const {descriptor,key}=await fork(src);
    const peer=await fork(dst);
    const desktop=await f.desktop('A');
    const block = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」TopicSponsor「末」,',
        'command:「始」ReplyToTopic「末」,', 'topic_id:「始」' + peer.key + '「末」,',
        'source_topic_id:「始」' + descriptor.topicId + '「末」,',
        'message:「始」Peer delivery fixture.「末」', '<<<[END_TOOL_REQUEST]>>>'].join('\n');
    provider.setReply((body, response) => {
        const text = body.model === 'peer-model' ? 'Peer reply.' : body.messages.some(row => JSON.stringify(row.content).includes('targetSharedId'))
            ? 'Sent to peer.' : block;
        response.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
    });
    const accepted = await desktop.runtime.prepareSharedSend({ descriptor, serverSession: true,
        message: { id: 'core-sponsor-user', role: 'user', content: 'Send the peer message.', attachments: [] } });
    await desktop.close();
    await wait(() => {
        const work = core.store.work(accepted.serverSession.executionId);
        if (work.error_code) throw Error(work.error_code);
        return work.status === 'completed';
    }, 'Sponsor source completed');
    await wait(() => core.store.db.prepare("SELECT 1 FROM works WHERE conversation_id=? AND status='completed'").get(peer.key), 'Sponsor destination completed');
    const { messages } = await phone.call(peer.route + '/messages');
    assert.equal(messages.length,3);messages.shift();
    assert.equal(messages[0].role, 'assistant');
    assert.equal(messages[0].name, 'Fixture Agent');
    assert.match(messages[0].content, /Peer delivery fixture/);
    assert.equal(messages[1].content, 'Peer reply.');
    assert.equal(provider.calls.length, 3);


    const caller=core.store.work(accepted.serverSession.executionId);
    assert.equal(caller.conversation_id,key);
    const target=core.store.db.prepare("select frozen_config_json from works where conversation_id=?").get(peer.key);
    assert.equal(JSON.parse(target.frozen_config_json).sponsoredByWorkId,caller.id);
    assert.ok(messages[0].content.includes(key));
    assert.doesNotMatch(JSON.stringify(provider.calls.find(c=>c.model==='peer-model')),/Send the peer message/);
    await f.restart();
    for (const p of [src,dst])assert.equal((await phone.call(p.route+'/messages')).messages.length,1);
    const again=(await phone.call(peer.route+'/messages')).messages;
    assert.equal(again.length,3);assert.equal(again[1].id,messages[0].id);
    assert.equal(provider.calls.length,3);
});