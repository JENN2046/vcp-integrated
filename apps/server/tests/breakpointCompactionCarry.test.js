'use strict';
// 断点压缩：跨回复接着用（工具批次作契约点）、新的一句也算断点。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createLoopCompaction, carryKey } = require('../modules/vcpLoop/breakpointCompaction');
const { projectToolBatchForUpstream } = require('../modules/toolResultBatch');
const { normalizeChatOptions } = require('../modules/geminiContextImages');

const CHECKPOINT = '<context_checkpoint>\n### 1. 目标\n- 继续读文件\n</context_checkpoint>';
const ARCHIVE_PREFIX = '[系统提示:][VCHAT上下文智能压缩块]';

function archiveStream(text = CHECKPOINT) {
    const body = [
        { choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } },
    ].map(chunk => 'data: ' + JSON.stringify(chunk) + '\n\n').join('') + 'data: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

function tool(id) {
    return [
        { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'vcptools', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: id, content: '回执' },
    ];
}

// 处理器发给 Chat 的一批工具结果（modules/toolResultBatch.js 的线格式），Chat 原样存进回复里。
const batch = (anchor, body = '回执') =>
    `\n<<<[VCP_TOOL_BATCH_START:${anchor}]>>>\n${body}\n<<<[VCP_TOOL_BATCH_END:${anchor}]>>>\n`;

// 每个测试用自己的数据目录：接续记录存在 loop-compaction/carry/ 下。
function setup({ env = {}, fetch = async () => archiveStream() } = {}) {
    const rows = [];
    const calls = [];
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-carry-'));
    let n = 0;
    const make = () => {
        const loop = createLoopCompaction({
            env: { LoopCompaction: 'on', LoopCompactionHardLine: '15000', LoopCompactionWaitLine: '20000', LoopCompactionDir: path.join(root, 'loop-compaction'), ...env },
            model: 'm', requestId: 'req-' + (++n), write: row => rows.push(row),
            fetch: (url, options) => { calls.push(JSON.parse(options.body)); return fetch(url, options); },
        });
        loop.bindUpstream({ apiUrl: 'http://gw', apiKey: 'k', signal: new AbortController().signal });
        return loop;
    };
    return { make, rows, calls, root };
}

function round(loop, messages, k, prompt) {
    const body = { model: 'm', messages: structuredClone(messages) };
    loop.noteSent({ round: k, sentCount: messages.length, loopCount: messages.length, body })('m', JSON.stringify(body));
    loop.noteUsage({ prompt_tokens: prompt, completion_tokens: 10 });
}

async function settle(rows, type, count = 1) {
    for (let i = 0; i < 200 && rows.filter(row => row.type === type).length < count; i++) await new Promise(r => setTimeout(r, 5));
}

const SYSTEM = { role: 'system', content: '你是助手。' };
const history = () => [
    SYSTEM,
    { role: 'user', content: '先前的问题' },
    { role: 'assistant', content: '先前的回答，'.repeat(300) },
    { role: 'user', content: '请逐个读这些文件并汇总' },
];

// 一条回复：第 1 轮工具结果作为批次 A1 发给 Chat，过压缩线发存档（契约点 A1）；第 2 轮批次 A2；第 3 轮正常结束。
// 返回 Chat 存下的这条回复（各轮文字和批次原样拼成一条）。
async function compactedReply(t, raw, { anchors = ['A1', 'A2'], tail = '汇总完毕。', wait = true, native = false } = {}) {
    const loop = t.make();
    loop.noteRequestIn(raw);
    const messages = structuredClone(raw);
    loop.carryInto(messages);
    await loop.atRequestStart({ body: { model: 'm', messages }, messages });
    if (native) messages.push(...nativeStored({ receipts:false }).slice(0, 2));
    else messages.push({ role:'assistant', content:'我先读第一个。' + batch(anchors[0]) });
    round(loop, messages, 1, 16000);
    loop.noteBatch(batch(anchors[0]));
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    if (wait) await settle(t.rows, 'checkpoint', t.rows.filter(row => row.type === 'checkpoint').length + 1);
    messages.push(...tool('c2'));
    round(loop, messages, 2, 17000);
    loop.noteBatch(batch(anchors[1]));
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages });
    await loop.spliceAt(messages);
    round(loop, messages, 3, 5000);
    loop.atBreakpoint({ kind: 'reply_end', gateBusy: false });
    loop.noteReplyEnd();
    return { role: 'assistant', content: `我先读第一个。${batch(anchors[0])}再读第二个。${batch(anchors[1])}${tail}` };
}

test('存档按工具批次记下；下一句把契约点及之前换成存档，之后照 Chat 发来的保留', async () => {
    const t = setup();
    const raw = history();
    const stored = await compactedReply(t, raw);
    const record = JSON.parse(fs.readFileSync(path.join(t.root, 'loop-compaction', 'carry', carryKey('A1') + '.json'), 'utf8'));
    assert.equal(record.anchor, 'A1');
    assert.equal(record.content, CHECKPOINT);

    const loop = t.make();
    const raw2 = [...raw, stored, { role: 'user', content: '下一句' }];
    loop.noteRequestIn(raw2);
    const messages = structuredClone(raw2);
    assert.equal(loop.carryInto(messages), true);
    assert.deepEqual(messages[0], SYSTEM);
    assert.ok(messages[1].content.startsWith(ARCHIVE_PREFIX) && messages[1].content.includes(CHECKPOINT));
    assert.deepEqual(messages.slice(2), [
        { role: 'user', content: '请逐个读这些文件并汇总' }, // 用户原话照旧放在存档后面
        { role: 'assistant', content: `再读第二个。${batch('A2')}汇总完毕。` }, // 契约点之后的半条回复原样
        { role: 'user', content: '下一句' },
    ]);
    const carry = t.rows.find(row => row.type === 'carry');
    assert.equal(carry.anchor, 'A1');
    assert.ok(carry.tokensAfter < carry.tokensBefore);
});

test('不只紧接的下一句：中间又聊了几句、上一条回复之后改过或重新生成过，契约点还在就接得上', async () => {
    const t = setup();
    const raw = history();
    const stored = await compactedReply(t, raw);
    const later = [...raw, stored,
        { role: 'user', content: '再问一句' }, { role: 'assistant', content: '（这条被重新生成过）' },
        { role: 'user', content: '又一句' }];
    const loop = t.make();
    loop.noteRequestIn(later);
    const messages = structuredClone(later);
    assert.equal(loop.carryInto(messages), true);
    assert.deepEqual(messages.slice(-3), later.slice(-3));
});

test('契约点之前改过就不用它：编辑了更早的消息、批次没了（重新生成了那条回复），照完整历史发', async () => {
    const t = setup();
    const raw = history();
    const stored = await compactedReply(t, raw);
    const edited = structuredClone([...raw, stored, { role: 'user', content: '下一句' }]);
    edited[1].content = '先前的问题（改过）';
    const a = t.make();
    a.noteRequestIn(edited);
    assert.equal(a.carryInto(structuredClone(edited)), false);
    assert.equal(t.rows.find(row => row.type === 'carry_skipped').reason, 'history_changed');

    const regenerated = [...raw, { role: 'assistant', content: '重新生成的回复，没有工具批次' }, { role: 'user', content: '下一句' }];
    const b = t.make();
    b.noteRequestIn(regenerated);
    assert.equal(b.carryInto(structuredClone(regenerated)), false);
});

test('一条链压了又压：用最新的契约点；它之前改过时退回更早的那个', async () => {
    const t = setup();
    const raw = history();
    const first = await compactedReply(t, raw, { anchors: ['A1', 'A2'] });
    const raw2 = [...raw, first, { role: 'user', content: '接着做' }];
    const second = await compactedReply(t, raw2, { anchors: ['B1', 'B2'], tail: '第二条完毕。' });
    assert.ok(fs.existsSync(path.join(t.root, 'loop-compaction', 'carry', carryKey('B1') + '.json')));

    const raw3 = [...raw2, second, { role: 'user', content: '第三句' }];
    const loop = t.make();
    loop.noteRequestIn(raw3);
    const messages = structuredClone(raw3);
    assert.equal(loop.carryInto(messages), true);
    assert.equal(t.rows.findLast(row => row.type === 'carry').anchor, 'B1');
    assert.deepEqual(messages.at(-2), { role: 'assistant', content: `再读第二个。${batch('B2')}第二条完毕。` });

    // “接着做”那句改过：B1 之前的历史变了，退回 A1
    const edited = structuredClone(raw3);
    edited[raw2.length - 1].content = '接着做（改过）';
    const back = t.make();
    back.noteRequestIn(edited);
    assert.equal(back.carryInto(structuredClone(edited)), true);
    assert.equal(t.rows.findLast(row => row.type === 'carry').anchor, 'A1');
});

test('后台重启后照样接上，也不需要会话 ID：记录在磁盘上，按批次时间戳找', async () => {
    const t = setup();
    const raw = history();
    const stored = await compactedReply(t, raw);
    const raw2 = [...raw, stored, { role: 'user', content: '下一句' }];
    delete require.cache[require.resolve('../modules/vcpLoop/breakpointCompaction')];
    const fresh = require('../modules/vcpLoop/breakpointCompaction');
    const loop = fresh.createLoopCompaction({
        env: { LoopCompaction: 'on', LoopCompactionHardLine: '15000', LoopCompactionDir: path.join(t.root, 'loop-compaction') },
        model: 'm', requestId: 'restart', write: row => t.rows.push(row),
    });
    loop.noteRequestIn(raw2);
    assert.equal(loop.carryInto(structuredClone(raw2)), true);
});

test('角色拆分后批次是单独一条 user 消息：在这条之后切，不切开消息；Chat 自己压缩过就不接', async () => {
    const t = setup();
    const raw = history();
    const stored = await compactedReply(t, raw);
    const raw2 = [...raw, stored, { role: 'user', content: '下一句' }];
    const loop = t.make();
    loop.noteRequestIn(raw2);
    // 处理器（RoleDivider）把回复拆成 助手 / 批次 / 助手 / 批次 / 助手
    const divided = [...structuredClone(raw),
        { role: 'assistant', content: '我先读第一个。' }, { role: 'user', content: batch('A1').trim() },
        { role: 'assistant', content: '再读第二个。' }, { role: 'user', content: batch('A2').trim() },
        { role: 'assistant', content: '汇总完毕。' }, { role: 'user', content: '下一句' }];
    assert.equal(loop.carryInto(divided), true);
    assert.deepEqual(divided.slice(2), [
        { role: 'user', content: '请逐个读这些文件并汇总' },
        { role: 'assistant', content: '再读第二个。' }, { role: 'user', content: batch('A2').trim() },
        { role: 'assistant', content: '汇总完毕。' }, { role: 'user', content: '下一句' },
    ]);

    const withChatCheckpoint = [SYSTEM, { role: 'user', content: ARCHIVE_PREFIX + '\n旧摘要' }, ...raw2.slice(1)];
    const other = t.make();
    other.noteRequestIn(withChatCheckpoint);
    assert.equal(other.carryInto(structuredClone(withChatCheckpoint)), false);
    assert.equal(t.rows.findLast(row => row.type === 'carry_skipped').reason, 'chat_checkpoint');
});

test('多段内容里批次之后还有文字、切不开：不接，免得把没进存档的文字压掉', async () => {
    const t = setup();
    const raw = history();
    await compactedReply(t, raw);
    const stored = { role: 'assistant', content: [
        { type: 'text', text: `我先读第一个。${batch('A1')}` }, { type: 'text', text: '后面的文字' }] };
    const raw2 = [...raw, stored, { role: 'user', content: '下一句' }];
    const loop = t.make();
    loop.noteRequestIn(raw2);
    assert.equal(loop.carryInto(structuredClone(raw2)), false);
    assert.equal(t.rows.findLast(row => row.type === 'carry_skipped').reason, 'anchor_inline');
});

test('回复先于存档结束：下一句进来接过在路上的存档，回来后首轮之前拼上', async () => {
    const gate = deferred();
    const t = setup({ fetch: () => gate.promise.then(() => archiveStream()) });
    const raw = history();
    const stored = await compactedReply(t, raw, { wait: false });
    assert.equal(t.rows.filter(row => row.type === 'checkpoint').length, 0); // 还在路上

    const loop = t.make();
    const raw2 = [...raw, stored, { role: 'user', content: '下一句' }];
    loop.noteRequestIn(raw2);
    const messages = structuredClone(raw2);
    assert.equal(loop.carryInto(messages), false); // 先照完整历史，存档回来再拼
    assert.equal(t.rows.findLast(row => row.type === 'carry').pending, true);
    gate.resolve();
    await settle(t.rows, 'checkpoint');
    assert.equal(await loop.atRequestStart({ body: { model: 'm', messages }, messages }), true);
    assert.ok(messages[1].content.startsWith(ARCHIVE_PREFIX));
    assert.deepEqual(messages.at(-1), { role: 'user', content: '下一句' });
    assert.ok(fs.existsSync(path.join(t.root, 'loop-compaction', 'carry', carryKey('A1') + '.json'))); // 回来后也记下了
});

test('新的一句是断点：过压缩线和首轮一起发存档，契约点取历史里最后一个批次；过等待线先等存档拼好再发', async () => {
    const t = setup();
    const raw = [SYSTEM, { role: 'user', content: '读文件' },
        { role: 'assistant', content: `好。${batch('Z1', '很长的结果，'.repeat(12000))}读完了。` },
        { role: 'user', content: '下一句' }];
    const loop = t.make();
    loop.noteRequestIn(raw);
    const messages = structuredClone(raw);
    assert.equal(loop.carryInto(messages), false);
    assert.equal(await loop.atRequestStart({ body: { model: 'm', messages }, messages }), true); // 估算过了等待线
    assert.equal(t.calls.length, 1);
    assert.ok(messages[1].content.startsWith(ARCHIVE_PREFIX));
    const record = JSON.parse(fs.readFileSync(path.join(t.root, 'loop-compaction', 'carry', carryKey('Z1') + '.json'), 'utf8'));
    assert.equal(record.k, 0);

    // 再下一句：从 Z1 接上，存档之后是 Z1 之后的文字和后面的消息
    const raw2 = [...raw, { role: 'assistant', content: '回答' }, { role: 'user', content: '再下一句' }];
    const next = t.make();
    next.noteRequestIn(raw2);
    const messages2 = structuredClone(raw2);
    assert.equal(next.carryInto(messages2), true);
    assert.deepEqual(messages2.slice(2), [
        { role: 'user', content: '读文件' },
        { role: 'assistant', content: '读完了。' },
        { role: 'user', content: '下一句' }, { role: 'assistant', content: '回答' }, { role: 'user', content: '再下一句' },
    ]);
});

test('托盘块：拼接时留在存档之后，接续时换成这一句的', async () => {
    const t = setup();
    const raw = history();
    const stored = await compactedReply(t, raw);
    const raw2 = [...raw, stored, { role: 'user', content: '下一句' }];
    const loop = t.make();
    loop.noteRequestIn(raw2);
    const tray = { role: 'user', content: '[系统提示:] 记忆托盘：今天的新记忆' };
    const messages = [...structuredClone(raw2).slice(0, 2), tray, ...structuredClone(raw2).slice(2)];
    assert.equal(loop.carryInto(messages), true);
    assert.deepEqual(messages[2], tray); // 本句的托盘块留在存档之后
});

// 原生函数调用：Chat 把这条回复展开成 assistant(tool_calls) → tool → user(回执，带批次标记) 的一组组消息
// （VCPChat modules/chat/hostedToolHistory.js）。调用 id 和批次标记都在，任一个都能当契约点。
function nativeStored({ receipts = true } = {}) {
    const turn = (text, id, anchor) => [
        { role: 'assistant', content: text, tool_calls: [{ id, type: 'function', function: { name: 'vcptools', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: id, content: '原始结果保留上下文摘要' },
        ...(receipts ? [{ role: 'user', content: batch(anchor) }] : []),
    ];
    return [...turn('我先读第一个。', 'c1', 'A1'), ...turn('再读第二个。', 'c2', 'A2'), { role: 'assistant', content: '汇总完毕。' }];
}

test('原生调用：切在已归档的工具结果之后，保留显示回执', async () => {
    const t = setup();
    const raw = history();
    await compactedReply(t, raw, { native:true });
    assert.ok(fs.existsSync(path.join(t.root, 'loop-compaction', 'carry', carryKey('call:c1') + '.json')), '调用 id 也记下');
    const loop = t.make();
    const raw2 = [...raw, ...nativeStored(), { role: 'user', content: '下一句' }];
    loop.noteRequestIn(raw2);
    const messages = structuredClone(raw2);
    assert.equal(loop.carryInto(messages), true);
    assert.ok(messages[1].content.includes(CHECKPOINT));
    assert.deepEqual(messages.slice(2), [{ role: 'user', content: '请逐个读这些文件并汇总' }, ...nativeStored().slice(2), { role: 'user', content: '下一句' }]);
    assert.equal(t.rows.findLast(row => row.type === 'carry').anchor, 'call:c1');
});

test('原生调用：回执被客户端去掉了，按调用 id 接上，切在这批工具结果之后', async () => {
    const t = setup();
    const raw = history();
    await compactedReply(t, raw, { native:true });
    const loop = t.make();
    const stored = nativeStored({ receipts: false });
    const raw2 = [...raw, ...stored, { role: 'user', content: '下一句' }];
    loop.noteRequestIn(raw2);
    const messages = structuredClone(raw2);
    assert.equal(loop.carryInto(messages), true);
    assert.deepEqual(messages.slice(2), [{ role: 'user', content: '请逐个读这些文件并汇总' }, ...stored.slice(2), { role: 'user', content: '下一句' }]);
    assert.equal(t.rows.findLast(row => row.type === 'carry').anchor, 'call:c1');
});

test('原生调用：契约点所在回复之前的历史改过，不接', async () => {
    const t = setup();
    const raw = history();
    await compactedReply(t, raw, { native:true });
    const loop = t.make();
    const edited = raw.map((message, i) => i === 1 ? { ...message, content: '改过的问题' } : message);
    const raw2 = [...edited, ...nativeStored(), { role: 'user', content: '下一句' }];
    loop.noteRequestIn(raw2);
    assert.equal(loop.carryInto(structuredClone(raw2)), false);
    assert.equal(t.rows.findLast(row => row.type === 'carry_skipped').reason, 'history_changed');
});

test('carry rejects edits to the anchored text and permits edits after the marker', async () => {
    const t = setup();
    const raw = history();
    const stored = await compactedReply(t, raw);
    const next = {role:'user', content:'下一句'};
    const changed = [...raw, {...stored,content:stored.content.replace('我先读第一个。','已校订。')}, next];
    const first = t.make();
    first.noteRequestIn(changed);
    assert.equal(first.carryInto(changed), false);
    assert.match(changed.at(-2).content, /已校订/);
    const whitespaceChanged = [...raw];
    whitespaceChanged[2] = {...raw[2],content:raw[2].content + '\n  '};
    const whitespaceEditedInput = [...whitespaceChanged, stored, next];
    const whitespaceEdited = t.make();
    whitespaceEdited.noteRequestIn(whitespaceEditedInput);
    assert.equal(whitespaceEdited.carryInto(whitespaceEditedInput), false);
    const inserted = [...raw, {role:'user',content:'新插入的消息'}, stored, next];
    const withInsertion = t.make();
    withInsertion.noteRequestIn(inserted);
    assert.equal(withInsertion.carryInto(inserted), false);
    assert.equal(inserted.at(-3).content, '新插入的消息');

    const later = [...raw, {...stored,content:stored.content.replace('汇总完毕。','新结论。')}, next];
    const second = t.make();
    second.noteRequestIn(later);
    assert.equal(second.carryInto(later), true);
    assert.match(later.at(-2).content, /新结论/);
});

test('carry rejects changed multimodal data in the archived prefix', async () => {
    const t = setup();
    const firstImage = 'data:image/png;base64,AAAA';
    const secondImage = 'data:image/png;base64,BBBB';
    const raw = history();
    raw[1] = { role: 'user', content: [
        { type: 'text', text: '先前的问题' },
        { type: 'image_url', image_url: {url:firstImage} },
    ] };
    const stored = await compactedReply(t, raw);
    const next = {role:'user', content:'下一句'};
    const same = [...raw, stored, next];
    const first = t.make();
    first.noteRequestIn(same);
    assert.equal(first.carryInto(same), true);
    const changed = structuredClone([...raw, stored, next]);
    changed[1].content[1].image_url.url = secondImage;
    const second = t.make();
    second.noteRequestIn(changed);
    assert.equal(second.carryInto(changed), false);
    assert.equal(changed[1].content[1].image_url.url, secondImage);
});

test('carry rejects edits and deletions after the anchor when the archive consumed them', async () => {
    const t = setup();
    const prior = history();
    const anchored = { role: 'assistant', content: 'Archived reply.' + batch('covered-tail', '很长的归档证据。'.repeat(12000)) };
    const requirement = { role: 'user', content: 'Archive fixture requirement: keep the original.' };
    const raw = [...prior, anchored, requirement];
    const loop = t.make();
    loop.noteRequestIn(raw);
    const observed = structuredClone(raw);
    await loop.atRequestStart({ body: { model:'m', messages:observed }, messages:observed });
    await settle(t.rows, 'checkpoint');
    const next = { role:'user', content:'Continue' };

    const same = [...raw, next];
    const accepted = t.make();
    accepted.noteRequestIn(same);
    assert.equal(accepted.carryInto(same), true);

    for (const tail of [[{ ...requirement, content:'Archive fixture requirement: replace the original.' }], []]) {
        const changed = [...prior, anchored, ...tail, next];
        const rejected = t.make();
        rejected.noteRequestIn(changed);
        assert.equal(rejected.carryInto(changed), false);
        assert.ok(!changed.some(message => String(message.content).includes(ARCHIVE_PREFIX)));
    }
});

test('carry retains the history anchor of an archived provider-projected tool batch', async () => {
    const anchor = '2026-12-08T12:00:00.000Z';
    const receipt = { role: 'user', content: batch(anchor, 'real receipt') };
    const archivedTail = { role: 'user', content: 'Use the original requirement.' };
    const raw = [...history(), { role: 'assistant', content: 'Checking.' }, receipt, archivedTail];
    const next = { role: 'user', content: 'Continue.' };
    const projected = projectToolBatchForUpstream({ model: 'm', messages: raw });
    assert.match(projected.messages.at(-2).content, /工具返回批次结束/);
    assert.ok(!projected.messages.at(-2).content.includes('VCP_TOOL_BATCH_END'));

    for (const changesDispatchedHistory of [false, true]) {
        const fixture = setup();
        const loop = fixture.make();
        loop.noteRequestIn(raw);
        const sent = structuredClone(projected);
        if (changesDispatchedHistory) sent.messages.at(-2).content += ' Different provider input.';
        loop.noteSent({ round: 1, sentCount: sent.messages.length, loopCount: raw.length, body: projected })('m', JSON.stringify(sent));
        loop.noteUsage({ prompt_tokens: 16000, completion_tokens: 10 });
        loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages: [...raw, ...tool('after-send')] });
        await settle(fixture.rows, 'checkpoint');
        assert.deepEqual(fixture.calls[0].messages.slice(0, -1), sent.messages);

        const unchanged = structuredClone([...raw, next]);
        const continuation = fixture.make();
        continuation.noteRequestIn(unchanged);
        assert.equal(continuation.carryInto(unchanged), !changesDispatchedHistory);
        if (!changesDispatchedHistory) {
            assert.deepEqual(unchanged.slice(-2), [archivedTail, next]);
            const edited = [...raw.slice(0, -1), { ...archivedTail, content: 'Use the revised requirement.' }, next];
            const revised = fixture.make();
            revised.noteRequestIn(edited);
            assert.equal(revised.carryInto(edited), false);
        }
    }
});

test('archives the resized Gemini request and retains the original image in carry validation', async t => {
    const originalFlag = process.env.GeminiContextImageLimit;
    process.env.GeminiContextImageLimit = 'true';
    t.after(() => {
        if (originalFlag === undefined) delete process.env.GeminiContextImageLimit;
        else process.env.GeminiContextImageLimit = originalFlag;
    });
    const { default: sharp } = await import('sharp');
    const image = async background => 'data:image/png;base64,' + (await sharp({
        create: { width: 4000, height: 100, channels: 3, background },
    }).png().toBuffer()).toString('base64');
    const toMessage = url => ({ role: 'user', content: [{ type: 'image_url', image_url: { url } }] });
    const receipt = { role: 'user', content: batch('2026-12-08T12:01:00.000Z') };
    const raw = [...history(), toMessage(await image('red')), receipt];
    const projected = projectToolBatchForUpstream({ model: 'gemini-fixture', messages: raw });
    const original = JSON.stringify(projected);
    const sent = (await normalizeChatOptions({ body: original })).body;
    assert.notEqual(sent, original);
    const fixture = setup();
    const loop = fixture.make();
    loop.noteRequestIn(raw);
    loop.noteSent({ round: 1, sentCount: raw.length, loopCount: raw.length, body: projected })('gemini-fixture', sent, original);
    loop.noteUsage({ prompt_tokens: 16000, completion_tokens: 10 });
    loop.atBreakpoint({ kind: 'tool', gateBusy: false, messages: raw });
    await settle(fixture.rows, 'checkpoint');
    assert.deepEqual(fixture.calls[0].messages.slice(0, -1), JSON.parse(sent).messages);

    const next = { role: 'user', content: 'Continue' };
    const accepted = fixture.make();
    accepted.noteRequestIn([...raw, next]);
    assert.equal(accepted.carryInto([...raw, next]), true);
    const edited = [...raw.slice(0, -2), toMessage(await image('blue')), receipt, next];
    const rejected = fixture.make();
    rejected.noteRequestIn(edited);
    assert.equal(rejected.carryInto(edited), false);
});
