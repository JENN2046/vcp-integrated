const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const deep = require('../VCPDistributedServer/Plugin/DeepMemo/DeepMemoService');
const topic = require('../VCPDistributedServer/Plugin/TopicMemo/TopicMemo');
const sanitize = require('@vcp/core-rules/sanitizer')(createRequire(__filename));
const literal = '```html\n<script>URL.createObjectURL(blob);</script>\n<div onclick="literalCode()">example</div>\n```';
const fixture = '<p>visible text</p>\n'+literal+'\n<script>outsidehidden()</script>';
const authority = {
    userName: '用户',
    findAgent: async () => ({uuid:'owner', name:'fixture', topics:[{id:'old',name:'old topic'}, {id:'active',name:'active topic'}]}),
    history: async ({topicId}) => topicId === 'old' ? [
        {id:'first',role:'assistant',content:'previous'},
        {id:'exact',role:'assistant',content:fixture},
        {id:'later',role:'user',content:'later'}
    ] : []
};

test('sanitizer and DeepMemo retain explicit fenced source as literal code, not ordinary HTML scripts', () => {
    for (const cleaner of [value => sanitize.sanitizeContent(value), deep._test.cleanMemoryOutput]) {
        const result = cleaner(fixture);
        assert.ok(result.includes(literal), result);
        assert.match(result,/visible text/);
        assert.doesNotMatch(result,/outsidehidden/);
    }
});

test('DeepMemo explicitly reports search coverage and exact topic/message IDs for native TopicMemo readback', async () => {
    const reply = await deep.processToolCall({keyword:'createObjectURL'}, {vcpContext:{agentId:'owner',topicId:'active'}}, {
        search: async request => {
            assert.equal(request.excludeCurrentTopic,true);
            assert.equal(request.currentTopicId,'active');
            return { coverage: { readableTopics: 2, searchedTopics: 1, version: 'fixture-seq' },
                windows:[{topicId:'old',topicName:'old topic',messages:[{msgId:'exact',role:'assistant',contentRaw:fixture}]}] };
        }
    });
    assert.match(reply,/排除当前话题 "active"/);
    assert.match(reply,/fixture-seq/);
    assert.match(reply,/topic_id="old"/);
    assert.match(reply,/messageId="exact"/);
    assert.match(reply,/createObjectURL/);
    const result = await topic.processToolCall({command:'GetTopicContent',maid:'owner',topic_id:'old',messageId:'exact'},
        {vcpContext:{topicId:'active'}},authority);
    assert.match(result,/messageId: "exact"/);
    assert.match(result,/createObjectURL/);
    assert.doesNotMatch(result,/previous|later|outsidehidden/);
    const missing = await topic.processToolCall({command:'GetTopicContent',maid:'owner',topic_id:'old',messageId:'deleted'},
        {vcpContext:{topicId:'active'}},authority);
    assert.match(missing,/未找到指定 messageId/);
    assert.doesNotMatch(missing,/previous|later/);
});

test('TopicMemo marks actual current topic even when paged out, ignores model-supplied current topic identity', async () => {
    const reply = await topic.processToolCall({command:'ListTopics',maid:'owner',limit:1,currentTopicId:'old'},
        {vcpContext:{topicId:'active'}},authority);
    assert.match(reply,/当前话题（可信会话）：active topic，ID: "active"/);
    assert.doesNotMatch(reply,/old topic.*当前话题/);
});

test('SearchTopic accepts limit as legacy alias, canonical maxResults takes priority', async () => {
    const multi = {...authority, history: async()=> [
        {id:'a',role:'assistant',content:'needle first'},
        {id:'b',role:'assistant',content:'needle second'},
        {id:'c',role:'assistant',content:'needle third'},
    ]};
    const args={command:'SearchTopic',maid:'owner',topic_id:'old',query:'needle',limit:1};
    const one = await topic.processToolCall(args,{},multi);
    assert.match(one,/needle first/);
    assert.match(one,/maxResults=1，尚有楼层未扫描/);
    assert.doesNotMatch(one,/needle second|needle third/);
    const two = await topic.processToolCall({...args,maxResults:2},{},multi);
    assert.match(two,/needle second/);
    assert.doesNotMatch(two,/needle third/);
});

test('literal protocol examples do not bypass context HTML sanitization; actual native blocks still pass through',()=>{
    const code='```text\n<<<[TOOL_REQUEST]>>>\n<<<[END_TOOL_REQUEST]>>>\n```';
    const input=code+'\n<p>visible</p><script>shouldBeRemoved()</script>';
    const result=sanitize.sanitizeContent(input);
    assert.ok(result.includes(code));
    assert.match(result,/visible/);
    assert.doesNotMatch(result,/shouldBeRemoved/);
    const raw='<<<[TOOL_REQUEST]>>>tool_name:「始」Tool「末」\ntext:「始」<div>payload</div>「末」\n<<<[END_TOOL_REQUEST]>>>';
    assert.equal(sanitize.sanitizeContent(raw),raw);
});
