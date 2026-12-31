'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { host, coreFixture, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

const answer = '第 5 批已结束，成功和失败分别保留。';
const name = 'TerminalReceiptFixture';
const part = (command, index) => ({
    index, id: 'sample-' + index, type: 'function',
    function: { name: 'vcptools', arguments: JSON.stringify({ tool_name:name, command }) }
});
const prose = content => ({finish_reason:'stop', message:{role:'assistant', content}});

async function run(t, {stream=false, batches=1, limit=batches, desktop=false, tail=prose(answer), fault}={}) {
    const provider = await localProvider(t);
    const {chat,pluginManager} = host(provider);
    chat.config[stream ? 'maxVCPLoopStream' : 'maxVCPLoopNonStream'] = limit;
    const f = await coreFixture(t, chat);
    const topic = await f.define({config:{name:'Synthetic', model:'synthetic', systemPrompt:'Synthetic',
        streamOutput:stream, executionPolicy:{enableVcpToolInjection:true}}});
    const phone = desktop ? null : await f.mobile();
    const effects = [];
    pluginManager.plugins.set(name,{name,pluginType:'hybridservice',communication:{protocol:'direct'}});
    pluginManager.serviceModules.set(name,{module:{processToolCall({command}) {
        effects.push(command);
        if (command==='Rejected') return {status:'error',error:'fixture rejected'};
        return {content:'synthetic receipt'};
    }}});
    t.after(()=>{pluginManager.plugins.delete(name);pluginManager.serviceModules.delete(name);});
    provider.setReply((_,res)=>{
        const i=provider.calls.length;
        const choice=i<=batches ? {finish_reason:'tool_calls',message:{role:'assistant',content:null,
            tool_calls:[part('Read'+i,0),part(i===1?'Rejected':'Other'+i,1)]}} : tail;
        if (!stream) return res.end(JSON.stringify({choices:[choice]}));
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        res.end('data: '+JSON.stringify({choices:[{index:0,delta:choice.message,finish_reason:choice.finish_reason}]})+'\n\ndata: [DONE]\n\n');
    });
    const store=f.core.store;
    let injected=false;
    if (fault) {
        const method=fault==='committed'?'transaction':'saveFinal';
        const original=store[method].bind(store);
        store[method]=(...args)=>{
            const receipt=original(...args);
            if (!injected && (method==='saveFinal' || receipt?.status==='completed' && !store.db.isTransaction)) {
                injected=true;
                throw Object.assign(Error('lost acknowledgement'),{code:'SQLITE_IOERR'});
            }
            return receipt;
        };
    }
    const request={requestId:randomUUID(),text:'native mixed batch'};
    let id, headers;
    if (desktop) {
        const grant = await f.pair('desktop',['read','execute']);
        headers = {Authorization:'Bearer '+grant.token};
        const response=await f.request('/core/api/personal/'+topic.key+'/send',{body:request,headers});
        assert.equal(response.status,202);
        id=(await response.json()).id;
    } else ({id}=await phone.call(topic.route+'/send',request,202));
    await wait(()=>!f.core.runner.running.size && (injected || store.work(id).status!=='queued'),'settled');
    if(fault) assert(injected);
    const snapshot=()=>f.core.store.db.prepare("SELECT id,ordinal,content,json_extract(history_metadata_json,'$.missingReplyNotice') AS notice FROM messages WHERE source_work_id=? AND role=?").all(id,'assistant');
    const first=snapshot();
    const invocations=()=>f.core.store.db.prepare('SELECT id,status FROM work_invocations WHERE work_id=? ORDER BY id').all(id);
    const invocationRows=invocations();
    assert.equal(invocationRows.length,batches*2);
    assert.equal(invocationRows.filter(r=>r.status==='error').length,1);
    assert.equal(effects.length,batches*2);
    await f.restart();
    assert.equal(provider.calls.length,batches+1);
    assert(provider.calls.slice(0,batches).every(body=>body.tool_choice==='auto'));
    assert.equal(provider.calls.at(-1).tool_choice,batches===limit?'none':'auto');
    assert.equal(provider.calls.at(-1).messages.at(-1).role,'tool');
    assert(!JSON.stringify(provider.calls.at(-1).messages).includes('本轮工具调用已结束'));
    assert.equal(effects.length,batches*2);
    assert.deepEqual(invocations(),invocationRows);
    const saved=snapshot();
    if (first.length) assert.deepEqual(saved,first);
    if (desktop) {
        const page=await f.request('/core/api/personal/'+topic.key+'/model-trajectory?limit=80',{headers});
        assert.equal(page.status,200);
        const records=(await page.json()).records;
        assert.equal(records.length,batches+1);
        assert.ok(records.slice(0,-1).every(x=>!x.response.hostFinishReason));
        assert.equal(records.at(-1).response.finishReason,tail.finish_reason);
        assert.equal(records.at(-1).response.hostFinishReason,batches===limit?'tool-limit':undefined);
    }
    return {saved,work:f.core.store.work(id)};
}
for(const stream of [false,true]) for(const fault of [undefined,'staged','committed']) {
    test('native mixed batch five, restart after '+(fault||'normal settlement')+' / stream='+stream,async t=>{
        const {saved,work}=await run(t,{stream,batches:5,fault});
        assert.equal(work.status,'completed');
        assert.equal(work.pending_final_json,null);
        assert.equal(saved.length,1);
        assert.equal(saved[0].id,work.reply_message_id);
        assert.equal(saved[0].content,answer);
    });
}
for (const [label,tail] of Object.entries({
    tool:{...prose('not final'),message:{tool_calls:[part('Again',0)]}},
    malformed:{...prose('not final'),message:{content:'not final',tool_calls:'invalid'}},
    partial:prose('not final\n<function'), wrapper:prose('未完 <<<[TOOL_REQUEST]'),
    truncated:{...prose('not final'),finish_reason:'length'},
    masked:{...prose('not final'),native_finish_reason:'length'},
    structured:prose([{type:'text',text:'not final'},{type:'tool_use'}]),
    reasoning:prose('<think>draft</think>'),blank:prose(' '),
    reasoningOnly:{finish_reason:'stop',message:{content:'',reasoning_content:'draft'}}
})) test('JSON terminal rejects '+label+' without additional requests',async t=>{
    const {saved,work}=await run(t,{tail});
    // No model answer is accepted. The current daily host emits one receipt-only notice.
    assert.equal(saved.filter(row => !row.notice).length, 0);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].notice, 1);
    assert.equal(saved[0].id, work.reply_message_id);
    assert.match(saved[0].content, /没有收到可确认的最终答复.*收到 1 条原工具回执.*不会自动重做/);
    assert.doesNotMatch(saved[0].content, /not final|STALE|<think>|synthetic receipt|sample-|fixture rejected/);
    assert.notEqual(work.status,'completed');
});

for(const stream of [false,true]) for(const batches of [7,30]){
    test('native loop at configured 30 batches: stream='+stream+', done after '+batches,async t=>{
        const {saved,work}=await run(t,{stream,batches,limit:30,desktop:true,tail:prose('verified')});
        assert.equal(work.status,'completed');
        assert.equal(saved.length,1);
        assert.equal(saved[0].content.trim(),'verified');
    });
}

for (const stream of [false,true]) for(const readOnly of [true,false]){
    test('malformed next FC batch after a settled call: stream='+stream+', readOnly='+readOnly,async t=>{
        const {setup}=require('./fixtures/commitmentSession.cjs');
        const {f,provider,call}=await setup(t);
        const topic=await f.define({ownerId:'nobao',topicId:'probe',config:{name:'Nobao',model:'synthetic',
            systemPrompt:'Synthetic',streamOutput:stream,executionPolicy:{enableVcpToolInjection:true}}});
        const pm=f.core.runner.chat.config.pluginManager;
        const effects=[];
        const service={
            assertCoreAuthority:()=>({access:readOnly?'read':'edit'}),
            processToolCall({command}){effects.push(command);return {content:'fixture-'+command};}
        };
        const manifest={name,pluginType:'hybridservice',communication:{protocol:'direct'}};
        pm.plugins.set(name,manifest);
        pm.serviceModules.set(name,{manifest,module:service});
        t.after(()=>{pm.plugins.delete(name);pm.serviceModules.delete(name);});
        provider.setReply((body,res)=>{
            const n=provider.calls.length;
            const next=part(n===1?'First':'Next',0);
            if(n===2) next.function.arguments='{"command":"Next"}';
            const choice=n<=3 ? {finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[next]}}:prose('finished');
            if (!stream) return res.end(JSON.stringify({choices:[choice]}));
            res.writeHead(200,{'Content-Type':'text/event-stream'});
            res.end('data: '+JSON.stringify({choices:[{index:0,delta:choice.message,finish_reason:choice.finish_reason}]})+'\n\ndata: [DONE]\n\n');
        });
        const {id}=await call(topic,'send',{requestId:randomUUID(),text:readOnly?'只读审查两个资料':'操作两次'});
        await wait(()=>!f.core.runner.running.size && f.core.store.work(id).status!=='queued','end of correction');
        const w=f.core.store.work(id);
        assert.equal(!!JSON.parse(w.frozen_config_json).readOnlyNow,readOnly);
        assert.deepEqual(effects,readOnly?['First','Next']:['First']);
        assert.equal(provider.calls.length,readOnly?4:2);
        if(readOnly){
            assert.equal(w.status,'completed');
            assert.match(JSON.stringify(provider.calls[2].messages),/系统纠错提示/);
        }
    });
}

for (const stream of [false,true]) test('INT007 exhausted tool budget preserves receipts without another dispatch / stream='+stream,async t=>{
    const {saved,work}=await run(t,{stream,desktop:true,tail:{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[part('Again',0)]}}});
    assert.notEqual(work.status,'completed');
    if(stream){
        assert.equal(work.status,'review_required');
        assert.equal(saved.length,0); // Stream has no daily notice. The trajectory carries both reasons.
        return;
    }
    assert.equal(saved.length,1);
    assert.equal(saved[0].notice,1);
    assert.match(saved[0].content,/工具轮数已达上限/);
    assert.match(saved[0].content,/收到 1 条原工具回执.*不会自动重做/);
    assert.doesNotMatch(saved[0].content,/synthetic receipt|fixture rejected|Again/);
});
