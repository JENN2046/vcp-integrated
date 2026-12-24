'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {backup}=require('node:sqlite');
const fs=require('node:fs/promises');
const {BOX,host,localProvider,coreFixture,wait}=require('./fixtures/coreSingleHarness.cjs');
const execution=require(BOX+'/modules/requestExecutionContext');

async function setup(t,{previous=false,recoveryAdvice=false,streamOutput=false}={}){
    const provider=await localProvider(t);
    const {chat,pluginManager}=host(provider);
    const f=await coreFixture(t,chat,{recoveryAdvice});
    const {key,route,descriptor}=await f.define({config:{name:'Studio',model:'synthetic',systemPrompt:'Synthetic.',streamOutput,
        executionPolicy:{enableVcpToolInjection:true}}});
    const token=await f.pair('desktop',['read','execute']);
    let phone=await f.mobile();
    const desk=async(path,body)=>{
        const response=await f.request('/core/api/personal/'+key+path,{headers:{
            authorization:'Bearer '+token.token,'x-vcp-core-storage-id':f.core.store.storageId},body});
        return {status:response.status,value:await response.json()};
    };
    if (previous) {
        // Simulate a Work admitted by the previous binary, before tagging.
        const admit=f.core.store.admit.bind(f.core.store);
        t.mock.method(f.core.store,'admit',(topic,principal,id,input,prepare)=>admit(topic,principal,id,input,()=>{
            const defined=prepare();
            const {replyRecovery,...config}=defined.config;
            return {...defined,config};
        }));
    }
    const body={text:'请用这个合成夹具写一次。',requestId:randomUUID()};
    const send=async()=> (await desk('/send',body)).value;
    const read=async id=>{
        const idReply='reply_'+id;
        const first=(await desk('/messages')).value.messages.filter(m=>m.sourceWorkId===id&&m.role==='assistant');
        const second=(await phone.call(route+'/messages')).messages.filter(m=>m.sourceWorkId===id&&m.role==='assistant');
        assert.equal(first.length,1);
        assert.deepEqual(second,first);
        assert.equal(first[0].id,idReply);
        return first[0];
    };
    const restart=async overrides=>{
        await f.restart(overrides);
        phone=await f.mobile();
    };
    return {f,key,route,descriptor,token,chat,pluginManager,provider,desk,send,read,restart,phone:()=>phone};
}

function nativeWrite(t,{f,pluginManager,provider},mode){
    const tool='ReceiptFixture';
    const file=f.root+'/once.txt';
    pluginManager.plugins.set(tool,{name:tool,pluginType:'hybridservice',communication:{protocol:'direct'}});
    let writes=0, blocked=false;
    pluginManager.serviceModules.set(tool,{module:{async processToolCall(){
        writes++;
        await fs.appendFile(file,'one effect\n');
        return {content:'PRIVATE_FIXTURE_PAYLOAD'};
    }}});
    t.after(()=>{pluginManager.plugins.delete(tool);pluginManager.serviceModules.delete(tool);});
    provider.setReply((_body,res)=>{
        if(provider.calls.length===1){
            const content='<<<[TOOL_REQUEST]>>>\ntool_name:「始」'+tool+'「末」,\ncommand:「始」Once「末」\n<<<[END_TOOL_REQUEST]>>>';
            return res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
        }
        if(mode==='waiting'){blocked=true;return;}
        if(typeof mode==='function')return mode(_body,res);
        // Header may have arrived; body never contains a usable final.
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:''},finish_reason:'stop'}]}));
    });
    return {file,writes:()=>writes,blocked:()=>blocked};
}

for(const mode of ['lost','waiting','startup'])test('missing final reply: real tool writes once across '+mode+' and reconnect',async t=>{
    const api=await setup(t);
    const {f,provider,send,desk,read,restart}=api;
    const effect=nativeWrite(t,api,mode==='startup'?'waiting':mode);
    const sent=await send(), id=sent.id;
    let overrides;
    if(mode!=='lost'){
        await wait(()=>effect.blocked(),'provider waiting on final body');
        assert.equal(f.core.store.work(id).status,'running');
        assert(!f.core.store.work(id).reply_message_id,'do not publish early while original response is outstanding');
        if(mode==='startup'){
            // Restore an actual in-flight DB image taken before the previous
            // process could settle shutdown. This exercises the startup path,
            // not just a second read of a notice already written before close.
            const directory=f.root+'/before-shutdown';
            await fs.mkdir(directory,{mode:0o700});
            await backup(f.core.store.db,directory+'/core.sqlite');
            overrides={directory};
        }
        await restart(overrides);
    }
    await wait(()=>f.core.store.work(id)?.status==='review_required'&&!f.core.runner.running.size,'reply reconciliation');
    const original=f.core.store.work(id);
    assert.equal(original.reply_message_id,'reply_'+id);
    assert.equal(original.pending_final_json,null);
    const reply=await read(id);
    assert.match(reply.content,/收到 1 条原工具回执/);
    assert.match(reply.content,/不能确认业务/);
    assert.doesNotMatch(reply.content,/PRIVATE_FIXTURE_PAYLOAD/);
    const history=(await desk('/messages')).value.messages;
    const receipts=f.core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').all(id);
    assert.deepEqual(receipts.map(x=>x.status),['returned']);
    assert.throws(()=>f.core.store.saveFinal(original,'Late original answer'),{code:'WORK_FINAL_FENCED'});
    const replay=await send();
    assert.equal(replay.id,id);
    await restart(overrides);
    assert.deepEqual(await read(id),reply);
    assert.deepEqual((await desk('/messages')).value.messages,history);
    assert.equal(effect.writes(),1);
    assert.equal(await fs.readFile(effect.file,'utf8'),'one effect\n');
    assert.equal(provider.calls.length,2);
});

test('missing final reply: revoke original authority while final pending; do not publish',async t=>{
    const api=await setup(t);
    const {f,token,provider,send,phone,route,restart}=api;
    const effect=nativeWrite(t,api,'waiting');
    const {id}=await send();
    await wait(()=>effect.blocked(),'original provider pending');
    const {administer}=require(BOX+'/core/pairDevice');
    const options={VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint};
    assert.equal(administer(options,['revoke',token.deviceId]).revoked,true);
    await restart();
    assert.equal(f.core.store.work(id).status,'review_required');
    assert.equal(f.core.store.work(id).reply_message_id,null);
    assert.equal((await phone().call(route+'/messages')).messages.length,1);
    assert.equal(effect.writes(),1);
    assert.equal(provider.calls.length,2);
});

test('missing final reply: actual write with unknown outcome keeps the existing manual review slot',async t=>{
    const {f,chat,provider,send,desk,restart}=await setup(t);
    const file=f.root+'/unknown.txt';
    chat.executeTurn=async()=>{
        execution.assertDispatch();
        const lost=Error('fixture lost native receipt');
        return execution.runToolInvocation({pluginName:'UnknownFixture',unconfirmedError:lost},async()=>{
            await fs.appendFile(file,'one effect\n');
            throw lost;
        });
    };
    const sent=await send(),id=sent.id;
    await wait(()=>f.core.store.work(id)?.status==='review_required'&&!f.core.runner.running.size,'unknown');
    assert.equal(f.core.store.work(id).reply_message_id,null);
    assert.equal((await desk('/messages')).value.messages.length,1);
    assert.equal(f.core.store.work(id).error_code,'TOOL_EXECUTION_UNCONFIRMED');
    assert.equal(f.core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(id).status,'unknown');
    assert.equal((await send()).id,id);
    await restart();
    assert.equal(f.core.store.work(id).reply_message_id,null);
    assert.equal((await desk('/messages')).value.messages.length,1);
    assert.equal(await fs.readFile(file,'utf8'),'one effect\n');
    assert.equal(provider.calls.length,0);
});

test('missing final reply: positively classified empty reply adds one notice without a tool receipt',async t=>{
    const {f,provider,send,read}=await setup(t);
    provider.setReply((_body,res)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:''},finish_reason:'stop'}]})));
    const {id}=await send();
    await wait(()=>f.core.store.work(id)?.status==='failed'&&!f.core.runner.running.size,'missing response');
    assert.match((await read(id)).content,/上游未返回可见正文.*没有可核实的执行结果/);
    assert.equal(provider.calls.length,1);
});

test('missing final reply: an original staged answer wins across a real SQLite restart',async t=>{
    const {f,provider,send,read,restart}=await setup(t);
    const finish=f.core.store.finish;
    f.core.store.finish=()=>{throw Object.assign(Error('isolated held writer'),{code:'SQLITE_LOCKED'});};
    const {id}=await send();
    await wait(()=>!!f.core.store.work(id)?.pending_final_json&&!f.core.runner.running.size,'staged');
    assert.equal(f.core.store.work(id).reply_message_id,null);
    f.core.store.finish=finish;
    await restart();
    assert.equal(f.core.store.work(id).status,'completed');
    assert.equal((await read(id)).content,'core reply');
    assert.equal(provider.calls.length,1);
});

test('missing final reply: an interrupted stream keeps the terminal slot free after a known tool receipt',async t=>{
    const {f,chat,send,desk,restart}=await setup(t,{streamOutput:true});
    let writes=0;
    chat.executeTurn=async({body})=>{
        assert.equal(body.stream,true);
        execution.assertDispatch();
        await execution.runToolInvocation({pluginName:'StreamFixture'},async()=>{writes++;return 'returned';});
        throw Object.assign(Error('interrupted synthetic stream'),{code:'FIXTURE_STREAM_INTERRUPTED'});
    };
    const {id}=await send();
    await wait(()=>f.core.store.work(id)?.status==='review_required'&&!f.core.runner.running.size,'stream interrupted');
    const check=async()=>{
        const row=f.core.store.work(id);
        assert.equal(row.reply_message_id,null);
        assert.equal(row.error_code,'FIXTURE_STREAM_INTERRUPTED');
        assert.equal(f.core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(id).status,'returned');
        assert.equal((await desk('/messages')).value.messages.length,1);
        assert.equal(writes,1);
    };
    await check();
    assert.equal((await send()).id,id);
    await restart();
    await check();
});

test('missing final reply: pre-feature unknown history is not backfilled at startup',async t=>{
    const {f,desk,provider,send,restart}=await setup(t,{previous:true});
    provider.setReply((_body,res)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:''},finish_reason:'stop'}]})));
    const {id}=await send();
    await wait(()=>f.core.store.work(id)?.status==='failed'&&!f.core.runner.running.size,'old unknown');
    assert.equal(f.core.store.work(id).reply_message_id,null);
    await restart();
    assert.equal(f.core.store.work(id).reply_message_id,null);
    assert.equal((await desk('/messages')).value.messages.length,1);
    assert.equal(provider.calls.length,1);
});

test('daily missing reply: an existing adviser keeps its old unknown-tool outcome path',async t=>{
    const {f,chat,send,desk}=await setup(t,{recoveryAdvice:true});
    let presents=0, starts=0;
    t.mock.method(f.core.runner.advice,'start',()=>starts++);
    chat.executeTurn=async()=>{
        execution.assertDispatch();
        const lost=Error('fixture loses the original tool receipt');
        return execution.runToolInvocation({pluginName:'OriginalFixture',unconfirmedError:lost},async()=>{
            presents++;
            throw lost;
        });
    };
    const {id}=await send();
    await wait(()=>f.core.store.work(id)?.status==='review_required'&&!f.core.runner.running.size,'legacy adviser path');
    const row=f.core.store.work(id);
    assert.equal(starts,1);
    assert.equal(presents,1);
    assert.equal(f.core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(id).status,'unknown');
    assert.equal(row.reply_message_id,null);
    // R1.1 owns the status notice; the original reply slot stays empty.
    const rows=(await desk('/messages')).value.messages;
    assert.equal(rows.length,2);
    assert.equal(rows[1].id,'notice_'+id);
    assert.match(rows[1].content,/工具执行回执未确认/);
});

test('daily missing reply: linked native task keeps the conversation slot',async t=>{
    const {f,chat,send,desk}=await setup(t);
    let effects=0;
    chat.executeTurn=async({body})=>{
        execution.assertDispatch();
        const lost=Error('synthetic continuation');
        return execution.runToolInvocation({pluginName:'LinkedTaskFixture',unconfirmedError:lost},({invocationId})=>{
            effects++;
            f.core.store.db.prepare("INSERT INTO core_aa_tasks (id,work_id,invocation_id,identity_json,state) VALUES(?,?,?,'{}','completed')")
                .run(randomUUID(),body.requestId,invocationId);
            throw lost;
        });
    };
    const {id}=await send();
    await wait(()=>f.core.store.work(id)?.status==='review_required'&&!f.core.runner.running.size,'native linked path');
    assert.equal(effects,1);
    assert.equal(f.core.store.db.prepare('SELECT count(*) AS n FROM core_aa_tasks WHERE work_id=?').get(id).n,1);
    assert.equal(f.core.store.work(id).reply_message_id,null);
    assert.equal((await desk('/messages')).value.messages.length,1);
});

test('daily missing reply: ordinary success keeps original response and chosen model, without status prose',async t=>{
    const {f,chat,provider,send,read,desk}=await setup(t);
    provider.setReply((body,res)=>{
        assert.equal(body.model,'synthetic');
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'普通原始回答。'},finish_reason:'stop'}]}));
    });
    const {id}=await send();
    await wait(()=>f.core.store.work(id)?.status==='completed','ordinary final');
    const result=await read(id);
    assert.equal(result.content,'普通原始回答。');
    assert.equal((await desk('/messages')).value.messages.length,2);
    assert.equal(provider.calls.length,1);
    assert.equal((await send()).id,id);
});
const unavailable = value => JSON.stringify({choices:[{message:{role:'assistant',content:'',...value},finish_reason:'stop'}]});
for (const [label,status,payload,want] of [
    ['empty body',200,'',/上游返回空响应体（HTTP 200）/],
    ['empty reply',200,unavailable({}),/上游未返回可见正文（HTTP 200）/],
    ['reasoning only',200,unavailable({reasoning_content:'SYNTHETIC_PRIVATE_REASONING'}),/上游只返回思考，没有可见正文（HTTP 200）/],
    ['malformed JSON',200,'{"choices":[',/无法解析的 JSON（HTTP 200）/],
    ['incorrect envelope',200,'null',/正文不符合回复格式（HTTP 200）/],
    ['explicit output limit',200,'{"choices":[{"message":{"content":"PRIVATE_PARTIAL"},"finish_reason":"length","native_finish_reason":"max_tokens"}]}',/上游明确报告输出达到上限（HTTP 200）/],
    ['bare HTTP 429',429,'{"error":{"message":"PRIVATE_UPSTREAM https://secret.invalid"}}',/未说明是限速还是额度不足（HTTP 429）/],
    ['categorical quota',429,'{"error":{"code":"insufficient_quota","message":"PRIVATE_UPSTREAM https://secret.invalid"}}',/上游明确报告额度不足（HTTP 429）/],
    ['unconfirmed upstream relay',504,'{"error":{"code":"UPSTREAM_UNCONFIRMED","message":"PRIVATE_UPSTREAM https://secret.invalid"}}',/上游说明该请求结果无法确认（HTTP 504）/]
]) test('daily response diagnostics: '+label+' is factual and safe, no additional model dispatch',async t=>{
    const api=await setup(t);
    const {f,provider,send,read,restart}=api;
    const terminal=(body,res)=>{
        assert.equal(body.model,'synthetic');
        res.writeHead(status,{'content-type':'application/json','x-request-id':'PRIVATE_REQUEST_ID'});
        res.end(payload);
    };
    const needsReceipt=status>=300 || label==='explicit output limit';
    const effect=needsReceipt?nativeWrite(t,api,terminal):null;
    if(!needsReceipt)provider.setReply(terminal);
    const {id}=await send();
    await wait(()=>['review_required','failed'].includes(f.core.store.work(id)?.status)&&!f.core.runner.running.size,'ordinary reply notice');
    const detail=await read(id), original=f.core.store.work(id);
    assert.equal(original.reply_message_id,'reply_'+id);
    assert.match(detail.content,want);
    assert.match(detail.content,/我不会自动重做/);
    assert.doesNotMatch(detail.content,/PRIVATE_|secret.invalid|choices/);
    assert.equal((await send()).id,id);
    await restart();
    assert.deepEqual(await read(id),detail);
    assert.equal(f.core.store.work(id).status,original.status);
    assert.equal(provider.calls.length,needsReceipt?2:1);
    if (effect) assert.equal(effect.writes(),1);
});

test('daily response diagnostics: existing semantic retry remains untouched and final prose wins',async t=>{
    const {f,chat,provider,send,read,desk}=await setup(t);
    chat.config.apiRetries=2;
    provider.setReply((body,res)=>{
        assert.equal(body.model,'synthetic');
        if (provider.calls.length===1) return res.end(unavailable({reasoning_content:'PRIVATE_INITIAL_REASONING'}));
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'保留日用正常回答。'},finish_reason:'stop'}]}));
    });
    const {id}=await send();
    await wait(()=>f.core.store.work(id)?.status==='completed','unmodified semantic retry');
    assert.equal((await read(id)).content,'保留日用正常回答。');
    assert.equal(provider.calls.length,2);
    assert.equal((await desk('/messages')).value.messages.length,2);
});

test('daily response diagnostics: an earlier reasoning-only frame does not explain a newer missing response',async t=>{
    const api=await setup(t);
    const {f,chat,provider,send,read}=api;
    chat.config.apiRetries=2;
    const effect=nativeWrite(t,api,(_body,res)=>{
        if (provider.calls.length===2) return res.end(unavailable({reasoning_content:'PRIVATE_INITIAL_REASONING'}));
        res.destroy();
    });
    const {id}=await send();
    await wait(()=>f.core.store.work(id)?.status==='review_required'&&!f.core.runner.running.size,'latest provider response unavailable');
    assert.equal(f.core.store.work(id).error_code,'CORE_PROVIDER_OUTCOME_UNKNOWN');
    assert.equal(provider.calls.length,3);
    assert.equal(effect.writes(),1);
    const detail=await read(id);
    assert.match(detail.content,/收到 1 条原工具回执/);
    assert.doesNotMatch(detail.content,/原因|思考|PRIVATE_INITIAL_REASONING/);
});

test('daily response diagnostics: an explicit visibility filter is not an untyped missing reply',async t=>{
    const {f,provider,send,desk}=await setup(t);
    provider.setReply((_body,res)=>res.end(JSON.stringify({choices:[{finish_reason:'content_filter',message:{role:'assistant',content:''}}]})));
    const {id}=await send();
    await wait(()=>['review_required','failed'].includes(f.core.store.work(id)?.status)&&!f.core.runner.running.size,'provider filter already recorded');
    assert.equal(f.core.store.work(id).reply_message_id,null);
    assert.equal((await desk('/messages')).value.messages.length,1);
    assert.equal(provider.calls.length,1);
});
