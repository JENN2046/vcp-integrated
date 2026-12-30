'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { BOX, CHAT, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

test('authorized Core memory reads project inserts, edits and deletes into the native CDS', {
    skip: !process.env.VCP_CORE_CDS_BINARY
}, async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    const f = await coreFixture(t, chat);
    const { core, workspace } = f;
    const { key, route, descriptor } = await f.define({ config: { name: 'Fixture Agent', model: 'synthetic', systemPrompt: 'Isolated input' } });
    const desktop = await f.desktop();
    const mobile = await f.mobile(['read']);
    const actor = core.local.actor;
    const topic = core.topic(actor, workspace, key, 'execute');
    core.store.transaction(() => {
        core.store.ensureConversation(topic);
        core.store.insertMessage({ id: 'bridge_before', key: topic.key, role: 'user', content: '昨天的青铜器笔记' });
        core.store.insertMessage({ id: 'bridge_target', key: topic.key, role: 'assistant', content: '今天查阅了红外光谱和长江大桥\n```html\n<script>URL.createObjectURL(blob);</script>\n```' });
        core.store.insertMessage({ id: 'bridge_after', key: topic.key, role: 'user', content: '明天继续记录' });
    });
    const search = (query, options = {}) => mobile.call(route + '/memories', { query, windowBefore: 1, windowAfter: 1, ...options });
    const sibling = await f.define({ topicId: 'sibling', config: { name: 'Fixture Agent', model: 'synthetic', systemPrompt: 'Isolated input' } });
    const histories = t.mock.method(core.store, 'cdsHistory');
    const first = await search('{红外光谱|长江大桥:2},[晚霞]');
    assert.deepEqual(first.windows[0].messages.map(message => message.msgId), ['bridge_before', 'bridge_target', 'bridge_after']);
    assert.equal(Object.hasOwn(first, 'formattedResult'), false);
    assert.deepEqual(Object.keys(first.windows[0].messages[0]).sort(), ['msgId', 'ordinal']);
    assert.deepEqual(histories.mock.calls.map(call => call.arguments[0]).sort(), [key, sibling.key].sort());
    histories.mock.resetCalls();
    assert.equal((await search('红外光谱', { excludeCurrentTopic: true })).windows.length, 0);
    assert.equal(histories.mock.callCount(), 0);
    const codeHits = await search('createObjectURL');
    assert.ok(codeHits.windows.some(w => w.messages.some(m=>m.msgId==='bridge_target')));
    await mobile.call(route.replace('/personal/', '/foreign/') + '/memories', { query: '红外光谱' }, 403);

    const { createCoreMemory } = require(CHAT + '/modules/services/nativeSync/coreMemory');
    let attached = true;
    const adapter = createCoreMemory(desktop.data, () => attached ? desktop : null);
    const memo = require(CHAT + '/VCPDistributedServer/Plugin/TopicMemo/TopicMemo');
    memo.initialize({ services: { coreMemory: adapter } });
    const input = { maid: 'Fixture Agent', command: 'GetTopicContent', topic_id: key };
    assert.match(await memo.processToolCall(input), /红外光谱/);
    const list=await memo.processToolCall({ ...input, command: 'ListTopics' });
    assert.ok(list.includes(descriptor.topicId) && !list.includes(key));
    assert.match(await memo.processToolCall({...input,topic_id:descriptor.topicId}),/红外光谱/);
    assert.match(await memo.processToolCall({ ...input, command: 'OutlineTopic' }), /红外光谱/);
    assert.match(await memo.processToolCall({ ...input, command: 'SearchTopic', query: '红外光谱' }), /红外光谱/);
    const mappings = desktop.runtime.localTopics;
    const existing = mappings.get(key);
    mappings.delete(key);
    const define = t.mock.method(desktop.runtime, 'define', () => { throw Error('unexpected publication on read'); });
    try {
        assert.match(await memo.processToolCall({...input,topic_id:descriptor.topicId}), /红外光谱/);
        await assert.rejects(adapter.history({agentId:descriptor.itemId, topicId:sibling.key, nativeTopicId:descriptor.topicId}),
            {code:'CORE_TOPIC_OWNER_MISMATCH'});
        assert.equal(define.mock.callCount(),0);
    } finally {
        define.mock.restore();
        if (existing) mappings.set(key,existing);
    }
    const deep = require(CHAT + '/VCPDistributedServer/Plugin/DeepMemo/DeepMemoService');
    deep.initialize({ config: { DeepMemoExcludeCurrentTopic: false }, services: { coreMemory: adapter } });
    const context = { vcpContext: { agentId: descriptor.itemId, topicId: descriptor.topicId } };
    const recalled = await deep.processToolCall({ keyword: '红外光谱' }, context);
    assert.match(recalled,/桥/);
    assert.ok(recalled.includes('topic_id='+JSON.stringify(descriptor.topicId)) && !recalled.includes(key));
    assert.match(recalled,/投影版本 [a-f0-9]{16}/);
    assert.match(recalled,/messageId="bridge_target"/);
    const source = await memo.processToolCall({...input, messageId:'bridge_target'});
    assert.match(source,/URL\.createObjectURL/);
    assert.doesNotMatch(source,/昨天的青铜器笔记|明天继续记录/);
    const manifest = require(CHAT + '/VCPDistributedServer/Plugin/TopicMemo/plugin-manifest.json');
    pluginManager.plugins.set(manifest.name, { ...manifest, pluginType: 'distributed' });
    t.after(() => pluginManager.plugins.delete(manifest.name));
    const toolBlock = [
        '<<<[TOOL_REQUEST]>>>', 'tool_name:「始」TopicMemo「末」,', 'command:「始」GetTopicContent「末」,',
        'maid:「始」Fixture Agent「末」,', 'topic_id:「始」' + topic.key + '「末」', '<<<[END_TOOL_REQUEST]>>>'
    ].join('\n');
    provider.setReply((body, res) => {
        const content = provider.calls.length === 1 ? toolBlock : 'Scoped native memory result';
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
    const execute = await f.mobile();
    const accepted = await execute.call(route + '/send', { text: 'Use the authorized history tool.', requestId: 'memo-native-work' }, 202);
    await wait(() => ['completed','failed','review_required'].includes(core.store.work(accepted.id)?.status), 'Core memory tool settles');
    assert.equal(core.store.work(accepted.id).status, 'completed');
    assert.equal(core.store.db.prepare("SELECT status FROM work_invocations WHERE work_id=? AND plugin_name='TopicMemo'").get(accepted.id).status, 'returned');
    assert.match(JSON.stringify(provider.calls[1].messages), /话题：One history|话题.*One history/);
    const afterExplicit = provider.calls.length;
    provider.setReply((_body, res) => {
        const content = provider.calls.length === afterExplicit + 1 ?
            toolBlock.replace('maid:「始」Fixture Agent「末」,\n', '') : 'Scoped implicit owner';
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
    });
    const implicit = await execute.call(route + '/send', { text: 'Read my topic.', requestId: 'memo-without-owner' }, 202);
    await wait(() => ['completed','failed','review_required'].includes(core.store.work(implicit.id)?.status), 'Scoped topic lookup');
    assert.equal(core.store.work(implicit.id).status, 'completed');
    assert.match(JSON.stringify(provider.calls[afterExplicit + 1].messages), /红外光谱/);
    const mapping = desktop.runtime.coreSingle.mapping(descriptor);
    const messageRoute = desktop.runtime.coreSingle.route(mapping, 'messages/bridge_target');
    await desktop.runtime.send(messageRoute, { body: { requestId: 'cds-edit-target', revision: 1, text: '修改为自然语言处理' } });
    histories.mock.resetCalls();
    assert.equal((await search('红外光谱')).windows.length, 0);
    assert.deepEqual(histories.mock.calls.map(call => call.arguments[0]), [key]);
    assert.equal((await search('自然语言处理')).windows.length, 1);
    assert.match(await memo.processToolCall(input), /自然语言处理/);
    await desktop.runtime.send(messageRoute, { body: { requestId: 'cds-remove-target', revision: 2, remove: true } });
    histories.mock.resetCalls();
    assert.equal((await search('自然语言处理')).windows.length, 0);
    assert.deepEqual(histories.mock.calls.map(call => call.arguments[0]), [key]);
    assert.doesNotMatch(await memo.processToolCall(input), /自然语言处理/);
    const filename = path.join(desktop.data, 'UserData', descriptor.itemId,
        'topics', descriptor.topicId, 'history.json');
    const fs = require('node:fs');
    if (fs.existsSync(filename)) assert.deepEqual(JSON.parse(fs.readFileSync(filename, 'utf8')), []);
    await desktop.close();
    attached = false;
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, JSON.stringify([{ role: 'user', content: 'obsolete legacy history' }]));
    await assert.rejects(memo.processToolCall(input), { code: 'CORE_HISTORY_OFFLINE_UNAVAILABLE' });
});
