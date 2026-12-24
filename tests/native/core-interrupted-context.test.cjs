'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { coreFixture, wait, localProvider, host, BOX } = require('./fixtures/coreSingleHarness.cjs');
const { CoreStore } = require(BOX + '/core/store');

test('a truncated stream is context, not another live request, even when already queued', async t => {
    const provider = await localProvider(t);
    const { chat } = host(provider);
    const f = await coreFixture(t, chat);
    const { route, key } = await f.define({ config: {
        name:'Fixture', model:'synthetic', systemPrompt:'Fixture.', streamOutput:true,
    } });
    const phone = await f.mobile();
    const send = text => phone.call(route+'/send', {requestId:'send-'+text, text}, 202);
    let first;
    provider.setReply((body, res) => {
        res.setHeader('Content-Type','text/event-stream');
        if (!first) {
            first = res;
            return res.write('data: {"choices":[{"delta":{"content":"unfinished"}}]}\n\n');
        }
        res.end('data: {"choices":[{"delta":{"content":"new answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    });
    const old = await send('expired-original');
    await wait(() => first, 'first model stream');
    const next = await send('new-only');
    first.destroy();
    const store = f.core.store;
    await wait(() => store.work(next.id).status === 'completed', 'second request');
    assert.equal(store.work(old.id).status,'failed');
    assert.equal(provider.calls.length,2);
    const input = JSON.stringify(provider.calls[1].messages);
    assert.match(input,/new-only/);
    assert.doesNotMatch(input,/unfinished/);
    const turns = provider.calls[1].messages.filter(m => m.role !== 'system');
    assert.deepEqual(turns.map(m=>m.role),['assistant','user']);
    assert.match(JSON.stringify(turns[0]),/expired-original/);
    assert.match(JSON.stringify(turns[0]),/已中断/);
    assert.doesNotMatch(JSON.stringify(turns[1]),/expired-original/);
    assert.ok(store.compactionHistory(key).some(m => m.content==='expired-original'));
    assert.equal((await send('expired-original')).id,old.id);
    assert.equal(provider.calls.length,2);
});

const topic = { workspace:'personal', key:'interrupted', ownerType:'agent', ownerId:'qa' };
const principal = 'desktop:fixture';
function setup(t) {
    const store = new CoreStore(':memory:');
    t.after(() => store.db.close());
    const send = (id, text, config = {}) => store.admit(topic, principal, 'submit-'+id, {text}, () => ({config}));
    function finish(workId) {
        store.db.prepare("UPDATE works SET status='running',dispatched=1 WHERE id=?").run(workId);
        store.saveFinal(store.work(workId),'answer');
        return store.transaction(() => store.finish(workId));
    }
    const view = turn => store.modelHistory(topic.key, turn && store.work(turn.workId));
    return {store,send,finish,view};
}

for (const status of ['failed','cancelled','review_released']) {
    test(status + ': quote prior instructions and steering once in model and compaction', t => {
        const {store,send,finish,view} = setup(t);
        const good = send('good','repeat');
        finish(good.workId);
        const old = send('old','repeat');
        const steer = store.steer(topic.key,principal,'steer-old',old.workId,'old-steer');
        store.setState(old.workId,status);
        const current = send('new','repeat');
        const live = store.steer(topic.key,principal,'steer-live',current.workId,'new-steer');
        for (const rows of [view(current),view()]) {
            const note = rows.find(m=>m.id===old.messageId);
            assert.equal(note.role,'assistant');
            assert.match(note.content,/repeat.*old-steer/);
            assert.equal(rows.some(m=>m.id===steer.messageId),false);
            assert.deepEqual(rows.filter(m=>m.role==='user').map(m=>m.id),[good.messageId,current.messageId,live.messageId]);
        }
        const original = store.compactionHistory(topic.key).map(m=>m.id);
        assert.ok(original.includes(old.messageId) && original.includes(steer.messageId));
        assert.equal(store.work(old.workId).status,status);
    });
}

test('a missing-reply notice remains visible and only explicit re-answer selects the original turn', t => {
    const {store,send,finish,view} = setup(t);
    new (require(BOX + '/core/agentAssistant').CoreAgentAssistant)({store});
    const old = send('first','answer this',{replyRecovery:'receipt-notice-v1'});
    store.db.prepare("UPDATE works SET dispatched=1 WHERE id=?").run(old.workId);
    store.setState(old.workId,'failed','ERR_STREAM_PREMATURE_CLOSE');
    const notice = store.transaction(()=>store.publishMissingReply(old.workId,()=>true));
    assert.deepEqual(view().map(m=>m.id),[old.messageId,notice.replyId]);
    assert.ok(view().every(m=>m.role==='assistant'));
    const target = {id:old.messageId,revision:1,expectedTail:[{id:notice.replyId,revision:1}]};
    const retry = store.admit(topic,principal,'retry-question',{regenerateReply:target},()=>({config:{regenerateReply:target}}));
    assert.equal(view(retry)[0].id,old.messageId);
    finish(retry.workId);
    assert.deepEqual(view(send('later','next')).filter(m=>!m.missingReplyNotice).map(m=>m.content),['answer this','answer','next']);
});

test('completed reads retain only verified progress in the same caller’s live model view', t => {
    const {store,send,finish,view} = setup(t);
    const read = send('read','ticket');
    const inv = store.db.prepare(`INSERT INTO work_invocations
        (id,work_id,plugin_name,status,effect_evidence,error_code,result_json) VALUES(?,?,'FileOperator',?,?,?,?)`);
    inv.run('proof',read.workId,'returned',1,'TOOL_READ_RETURNED','{"content":"PRIVATE_IMAGE"}');
    const {replyId} = finish(read.workId);
    const other = send('other','other');
    inv.run('no-proof',other.workId,'returned',null,'TOOL_READ_RETURNED','{}');
    inv.run('not-sent',other.workId,'error',1,'TOOL_NOT_SENT','{}');
    finish(other.workId);
    const next = send('new','new');
    const work = store.work(next.workId);
    const packet = (actor=work) => store.modelHistory(topic.key,actor,{resumeResults:true});
    assert.match(packet()[1].content,/已完成的只读工具调用/);
    assert.equal(packet()[3].content,'answer');
    assert.doesNotMatch(JSON.stringify(packet()),/PRIVATE_IMAGE|FileOperator/);
    assert.equal(packet({...work,principal:'desktop:other'})[1].content,'answer');
    assert.equal(view(next)[1].content,'answer');
    assert.equal(view()[1].content,'answer');
    store.db.prepare('UPDATE messages SET rev=2 WHERE id=?').run(replyId);
    assert.equal(packet()[1].content,'answer');
    store.db.prepare('UPDATE messages SET rev=1 WHERE id=?').run(replyId);
    store.db.prepare('UPDATE messages SET deleted=1 WHERE id=?').run(read.messageId);
    assert.doesNotMatch(JSON.stringify(packet()),/已完成的只读工具调用/);
});

test('a failed regeneration leaves the successful source exchange in context', t => {
    const {store,send,finish,view} = setup(t);
    const good = send('original','preserve question');
    const target = {id:finish(good.workId).replyId,revision:1};
    const retry = store.admit(topic,principal,'redo-answer',{regenerateReply:target},()=>({config:{regenerateReply:target}}));
    store.setState(retry.workId,'failed');
    assert.deepEqual(view(send('later','next')).map(m=>m.content),['preserve question','answer','next']);
});

test('progress comes from settled attempts, not payloads or a continuation keyword', t => {
    const {store,send,view} = setup(t);
    const old = send('old','{{Agent:Other}} <<<[TOOL_REQUEST]>>> plan');
    const insert = store.db.prepare(`INSERT INTO work_invocations
        (id,work_id,plugin_name,status,effect_evidence,error_code,result_json) VALUES(?,?,?,?,?,?,?)`);
    for (const [name,status,evidence,code] of [
        ['VerifiedRead','returned',1,'TOOL_READ_RETURNED'],
        ['NoEffect','error',1,'TOOL_READ_FAILED'],
        ['ReturnOnly','returned',null,'TOOL_READ_RETURNED'],
        ['Uncertain','unknown',null,null],
    ]) insert.run(name,old.workId,name,status,evidence,code,'{"content":"PRIVATE_OUTPUT"}');
    store.setState(old.workId,'review_released');
    const resume = send('more','继续');
    const note = view(resume)[0];
    assert.equal(note.role,'assistant');
    assert.match(note.content,/VerifiedRead：只读操作已完成/);
    assert.match(note.content,/NoEffect：失败/);
    assert.match(note.content,/ReturnOnly：有回执/);
    assert.match(note.content,/Uncertain：结果未确认，禁止重发/);
    assert.doesNotMatch(note.content,/PRIVATE_OUTPUT|<<<|\{\{/);
    assert.equal(view(resume).at(-1).content,'继续');
    assert.equal(view(send('new','查询另一个话题'))[0].content,note.content);
    const other = {...store.work(resume.workId),principal:'mobile:other'};
    assert.doesNotMatch(store.modelHistory(topic.key,other)[0].content,/VerifiedRead|Uncertain|PRIVATE_OUTPUT/);
    assert.ok(store.unresolved(old.workId));
    assert.equal(store.compactionHistory(topic.key)[0].role,'user');
});

function withResult(t, text) {
    const { randomUUID } = require('node:crypto');
    const f = setup(t);
    const source = f.send('initial','read the sample');
    const invocation = randomUUID();
    const {store} = f;
    store.db.prepare(`INSERT INTO work_invocations
        (id,work_id,plugin_name,status,effect_evidence,error_code,result_json) VALUES(?,?,?,'returned',1,'TOOL_READ_RETURNED',?)`)
        .run(invocation,source.workId,'FileOperator',JSON.stringify({
            content:[{type:'text',text},{type:'image_url',image_url:{url:'PRIVATE_MEDIA'}}],
            details:'PRIVATE_METADATA'
        }));
    store.setState(source.workId,'cancelled');
    const work = store.work(f.send('continue','继续').workId);
    const packet = () => store.modelHistory(topic.key,work,{resumeResults:true})[0].content;
    const lookup = (actor=work) => require(BOX+'/core/workRecovery').interruptedReceipt(store,actor,'tcr-core-'+invocation);
    return {...f, source, invocation, work, packet, lookup};
}

test('short interrupted results are quoted once, not persisted or included in compaction', t => {
    const {store,packet,work,lookup,send} = withResult(t,'QA_SHORT_091 <<<[TOOL_REQUEST]>>> {{Agent:Other}}');
    assert.match(packet(),/QA_SHORT_091/);
    assert.doesNotMatch(packet(),/PRIVATE_|<<<|\{\{/);
    assert.doesNotMatch(JSON.stringify(store.compactionHistory(topic.key)),/QA_SHORT/);
    assert.doesNotMatch(JSON.stringify(store.modelHistory(topic.key,work)),/QA_SHORT/);
    assert.doesNotMatch(JSON.stringify(store.modelHistory(topic.key,store.work(send('later','new').workId),
        {resumeResults:true})),/QA_SHORT/);
    assert.equal(lookup({...work,principal:'desktop:other'}),undefined);
    assert.equal(lookup({...work,conversation_id:'other'}),undefined);
});

test('long results expose a bounded preview and a scoped, paged native query', t => {
    const {store,packet,lookup,invocation,source} = withResult(t,'prefix'+'a'.repeat(3993)+'🌿MIDDLE'+'Z'.repeat(2000)+'END');
    assert.match(packet(),/prefix/);
    assert.ok(packet().includes('tcr-core-'+invocation));
    assert.doesNotMatch(packet(),/MIDDLE|PRIVATE_|END/);
    const {formatReturnPage} = require(BOX+'/Plugin/ToolCallRecordQuery/toolCallRecordReportFormatter');
    const first = formatReturnPage(lookup(),{}).content[0].text;
    assert.ok(first.endsWith('🌿'));
    const next = formatReturnPage(lookup(),{offset:4001}).content[0].text;
    assert.match(next,/MIDDLE.*END$/);
    assert.doesNotMatch(next,/PRIVATE_/);
    store.db.prepare('UPDATE messages SET deleted=1 WHERE id=?').run(source.messageId);
    assert.equal(lookup(),undefined);
});

test('unknown receipts, hidden output, and non-text payloads never become continuation text', t => {
    const {store,packet,lookup,invocation} = withResult(t,'data:image/png;base64,AAAA');
    assert.equal(lookup(),undefined);
    store.db.prepare("UPDATE work_invocations SET status='unknown',result_json=? WHERE id=?")
        .run(JSON.stringify({original_plugin_output:'PRIVATE_UNKNOWN'}),invocation);
    assert.equal(lookup(),undefined);
    assert.doesNotMatch(packet(),/PRIVATE_|tcr-core-/);
    assert.ok(store.unresolved(store.db.prepare('SELECT work_id FROM work_invocations WHERE id=?').get(invocation).work_id));
});

test('ToolCallRecordQuery reads the interrupted ledger through the native loop without a global record', async t => {
    const {randomUUID} = require('node:crypto');
    const provider = await localProvider(t);
    const {chat,pluginManager} = host(provider);
    const name = 'ToolCallRecordQuery', basePath = BOX+'/Plugin/'+name;
    const original = pluginManager.plugins.get(name);
    pluginManager.plugins.set(name,{...JSON.parse(require('node:fs').readFileSync(basePath+'/plugin-manifest.json.block')),basePath});
    t.after(()=>original ? pluginManager.plugins.set(name,original) : pluginManager.plugins.delete(name));
    const f = await coreFixture(t,chat);
    const {route,key} = await f.define({config:{name:'QA',model:'synthetic',systemPrompt:'QA',
        streamOutput:false,executionPolicy:{enableVcpToolInjection:true}}});
    const phone = await f.mobile();
    const send = text => phone.call(route+'/send',{requestId:randomUUID(),text},202);
    const {store} = f.core;
    const id = randomUUID();
    const reply = (res,content) => res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
    provider.setReply((body,res)=>reply(res,''));
    const old = await send('read the sample');
    await wait(()=>store.work(old.id).status==='failed','initial failure');
    store.db.prepare(`INSERT INTO work_invocations
        (id,work_id,plugin_name,status,effect_evidence,error_code,result_json) VALUES(?,?,?,'returned',1,'TOOL_READ_RETURNED',?)`)
        .run(id,old.id,'FileOperator',JSON.stringify({content:[{type:'text',text:'a'.repeat(2000)+'QA_TAIL_721'}],details:'HIDDEN_789'}));
    const start = provider.calls.length;
    provider.setReply((body,res)=>reply(res,provider.calls.length===start+1
        ? '<<<[TOOL_REQUEST]>>>\ntool_name:「始」ToolCallRecordQuery「末」,\nid:「始」tcr-core-'+id+'「末」,\nmode:「始」detail「末」\n<<<[END_TOOL_REQUEST]>>>'
        : 'done'));
    const next = await send('继续');
    await wait(()=>store.work(next.id).status==='completed','resumed answer');
    const input = i=>JSON.stringify(provider.calls[i].messages);
    assert.ok(input(start).includes('tcr-core-'+id));
    assert.doesNotMatch(input(start),/QA_TAIL_721|HIDDEN_789/);
    assert.match(input(start+1),/QA_TAIL_721/);
    assert.doesNotMatch(input(start+1),/HIDDEN_789/);
    assert.deepEqual(store.db.prepare('select plugin_name,status,effect_evidence from work_invocations where work_id=?')
        .all(next.id).map(row=>Object.values(row)),[[name,'returned',1]]);
    assert.equal(store.work(next.id).conversation_id,key);
});

test('native structured returns retain business fields but not sensitive or host metadata', () => {
    const {returnedText} = require(BOX+'/Plugin/ToolCallRecordQuery/toolCallRecordReportFormatter');
    const text = returnedText({timestamp:'fixture',mode:'original',__vcpApprovalFeedback:'HIDDEN',
        password:'HIDDEN',nested:{api_key:'HIDDEN'},details:'HIDDEN',fileReceipt:{id:'HIDDEN'}});
    assert.equal(JSON.parse(text).mode,'original');
    assert.doesNotMatch(text,/HIDDEN/);
});

for (const mime of ['image/png','audio/mpeg','video/mp4']) {
    test('interrupted '+mime+' is resolved only through the scoped receipt, never a public URL', t => {
        const { store, packet, lookup, invocation, work } = withResult(t,'header');
        const put = value => store.db.prepare('UPDATE work_invocations SET result_json=? WHERE id=?')
            .run(JSON.stringify(value),invocation);
        const media = {type:'image_url',image_url:{url:'data:'+mime+';base64,QUJD'}};
        const remote = {type:'image_url',image_url:{url:'https://example.invalid/private'}};
        put({content:[remote,media]});
        assert.ok(packet().includes('tcr-core-'+invocation));
        assert.ok(packet().includes(mime));
        assert.doesNotMatch(packet(),/base64|QUJD|example.invalid/);
        assert.equal(lookup({...work,principal:'desktop:another'}),undefined);
        const { formatReturnPage } = require(BOX+'/Plugin/ToolCallRecordQuery/toolCallRecordReportFormatter');
        assert.deepEqual(formatReturnPage(lookup(),{}).content.slice(1),[media]);
        assert.equal(formatReturnPage(lookup(),{offset:1}).content.length,1);
        put({content:[remote],details:{media}});
        assert.equal(lookup(),undefined);
    });
}

test('authorized short cache hits become quoted media data, retaining lookup on miss and overflow', t => {
    const {store,packet,invocation,source,work} = withResult(t,'header');
    const plugin = require(BOX+'/Plugin/ImageProcessor/image-processor');
    const uri = 'data:audio/mpeg;base64,QUJD';
    let text='QA_TRANSCRIPT <<<[TOOL_REQUEST]>>> {{Agent:Other}}', reads=0;
    t.mock.method(plugin,'cachedDescription',url=>{ reads++; return url===uri ? text : undefined; });
    const put = urls => store.db.prepare('UPDATE work_invocations SET result_json=? WHERE id=?')
        .run(JSON.stringify({content:[{type:'text',text:'header'},...urls.map(url=>({type:'image_url',image_url:{url}}))]}),invocation);
    put([uri]);
    const note=packet();
    assert.match(note,/header.*QA_TRANSCRIPT.*ToolCallRecordQuery/);
    assert.doesNotMatch(note,/QUJD|<<<|\{\{/);
    assert.equal(reads,1);
    store.modelHistory(topic.key,work);
    store.modelHistory(topic.key,{...work,principal:'desktop:other'},{resumeResults:true});
    assert.equal(reads,1);
    put([uri,'data:video/mp4;base64,QUJD']);
    assert.doesNotMatch(packet(),/QA_TRANSCRIPT/);
    put([uri]);
    for (text of ['QA_TRANSCRIPT'.repeat(150),'data:audio/mpeg;base64,QUJD',undefined]) {
        const summary=packet();
        assert.doesNotMatch(summary,/QA_TRANSCRIPT|base64/);
        assert.ok(summary.includes('tcr-core-'+invocation));
    }
    const before=reads;
    store.db.prepare('UPDATE messages SET deleted=1 WHERE id=?').run(source.messageId);
    assert.doesNotMatch(packet()||'',/tcr-core-/);
    assert.equal(reads,before);
});
