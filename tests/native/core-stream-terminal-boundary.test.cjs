'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {CHAT,host,localProvider,coreFixture,wait}=require('./fixtures/coreSingleHarness.cjs');

const toolName='StreamBoundaryFixture';
const toolText=command=>[
    '<<<[TOOL_REQUEST]>>>', 'tool_name:「始」'+toolName+'「末」,',
    'command:「始」'+command+'「末」','<<<[END_TOOL_REQUEST]>>>'
].join('\n');
const chunk=(content, finish_reason=null, extra={})=>'data: '+JSON.stringify({
    choices:[{index:0,delta:content===undefined?{}:{content},finish_reason,...extra}]
})+'\n\n';
const native='data: '+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{
    id:'fixture-forbidden-tail',index:0,type:'function',
    function:{name:'vcptools',arguments:JSON.stringify({tool_name:toolName,command:'Again'})}
}]},finish_reason:'tool_calls'}]})+'\n\n';
const done='data: [DONE]\n\n';
const finalText='原操作已核对，只写入一次。';
const prefix='这是暂未核实的预览。';

async function scenario(t, { limit=1, budget=limit }={}){
    const subscriptions=[];
    t.after(()=>Promise.all(subscriptions.map(disconnect=>disconnect())));
    const provider=await localProvider(t);
    const {chat,pluginManager}=host(provider);
    chat.config.maxVCPLoopStream=budget;
    const f=await coreFixture(t,chat);
    const topic=await f.define({config:{name:'Capture',model:'synthetic',systemPrompt:'Synthetic boundary test.',
        streamOutput:true,executionPolicy:{enableVcpToolInjection:true}}});
    const desktop=await f.pair('desktop',['read','execute']);
    const phone=await f.mobile();
    const desktopHeaders={authorization:'Bearer '+desktop.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const desktopPath='/core/api/personal/'+topic.key;
    const {consumeSharedEvents}=await import(CHAT+'/modules/services/nativeSync/sharedEventClient.mjs');
    const observe=async observeFn=>{
        const controller=new AbortController(), events=[];
        const response=await observeFn(controller.signal);
        assert.equal(response.status,200);
        const active=consumeSharedEvents(response,(payload,type)=>events.push({payload,type}),{signal:controller.signal,envelope:true})
            .catch(error=>{if(!controller.signal.aborted)throw error;});
        const disconnect=async()=>{controller.abort();await active;};
        subscriptions.push(disconnect);
        return {disconnect,events};
    };
    const monitor=()=>observe(signal=>f.request(desktopPath+'/observe',{headers:desktopHeaders,signal}));
    const reconnect=()=>observe(signal=>phone.observe(topic.route+'/observe',signal));
    const body={text:'隔离用例：执行一批合成写入，然后给原会话正式回复。',requestId:randomUUID()};
    const send=async()=>{
        const r=await f.request(desktopPath+'/send',{headers:desktopHeaders,body});
        assert.equal(r.status,202);
        return r.json();
    };
    const file=f.root+'/effects.txt';
    const effects=[];
    pluginManager.plugins.set(toolName,{name:toolName,pluginType:'hybridservice',communication:{protocol:'direct'}});
    pluginManager.serviceModules.set(toolName,{module:{async processToolCall(args){
        effects.push(args.command);
        await fs.appendFile(file,args.command+'\n');
        return {content:'fixture receipt; this is not a final reply'};
    }}});
    t.after(()=>{pluginManager.plugins.delete(toolName);pluginManager.serviceModules.delete(toolName);});
    let terminal;
    provider.setReply((body,res)=>{
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        if(body.stream!==true)return res.end('not a stream');
        if(provider.calls.length<=limit){
            return res.end(chunk(toolText('Write'+provider.calls.length),'stop')+done);
        }
        if(provider.calls.length===limit+1){
            terminal=res;res.flushHeaders();return;
        }
        res.end(chunk('不应有任何额外模型请求。','stop')+done);
    });
    const read=async id=>{
        const r=await f.request(desktopPath+'/messages',{headers:desktopHeaders});
        const desktopMessages=(await r.json()).messages;
        const phoneMessages=(await phone.call(topic.route+'/messages')).messages;
        assert.deepEqual(phoneMessages,desktopMessages);
        return desktopMessages.filter(m=>m.role==='assistant'&&m.sourceWorkId===id);
    };
    const release=async frames=>{
        await wait(()=>terminal,'already-issued post-tool response');
        terminal.end(frames);
    };
    const delta=async str=>{
        await wait(()=>terminal,'provider response headers');
        // Send a real split UTF-8 character before closing the Model stream.
        const bytes=Buffer.from(chunk(str));
        const split=bytes.findIndex(x=>x>=0x80)+1;
        assert(split>0);
        terminal.write(bytes.subarray(0,split));
        await new Promise(resolve=>setImmediate(resolve));
        terminal.write(bytes.subarray(split));
    };
    const settled=id=>wait(()=>['review_required','completed','failed','cancelled'].includes(f.core.store.work(id)?.status)&&
        !f.core.runner.running.size,'post-tool Work terminal');
    const once=async id=>{
        assert.deepEqual(effects,Array.from({length:limit},(_,i)=>'Write'+(i+1)));
        assert.equal(await fs.readFile(file,'utf8'),effects.join('\n')+'\n');
        assert.equal(provider.calls.length,limit+1);
        assert(provider.calls.every(call=>call.stream===true));
        assert.deepEqual(f.core.store.db.prepare("SELECT status FROM work_invocations WHERE work_id=? ORDER BY rowid").all(id).map(x=>x.status),
            Array(limit).fill('returned'));
    };
    return {f,monitor,reconnect,send,read,release,delta,settled,once,tailWaiting:()=>!!terminal};
}

for(const variant of [
    {name:'explicit stop and DONE, reconnect before terminal',limit:1,disconnect:true,tail:chunk(undefined,'stop')+done},
    {name:'four completed batches with one unused opportunity',limit:4,budget:5,disconnect:true,tail:chunk(undefined,'stop')+done},
    {name:'explicit stop and clean EOF at the normal five-batch boundary',limit:5,disconnect:false,tail:chunk(undefined,'stop')},
    {name:'explicit stop plus usage-only tail reconnects without losing the reply',limit:1,disconnect:true,
        tail:chunk(undefined,'stop')+'data: {"choices":[],"usage":{"prompt_tokens":8,"completion_tokens":9,"total_tokens":17}}\n\n'+done},
    {name:'quoted code is not an additional tool request',limit:1,disconnect:true,
        text:'原操作已核对。示例只是字面量：`<function name="sample">`。',tail:chunk(undefined,'stop')+done}
])test('stream boundary: '+variant.name,async t=>{
    const c=await scenario(t,variant);
    const stream=await c.monitor();
    const sent=await c.send(),id=sent.id;
    await wait(()=>c.tailWaiting()&&stream.events.some(e=>e.type==='tool'&&e.payload.status==='returned'),'last receipt before final');
    const expected=variant.text||finalText;
    await c.delta(expected);
    await wait(()=>stream.events.some(e=>e.type==='delta'&&e.payload.textDelta===expected),'split UTF-8 preview in original Work');
    assert.equal(c.f.core.store.work(id).status,'running');
    assert.deepEqual(await c.read(id),[],'streaming preview is not a committed message');
    if(variant.disconnect){
        await stream.disconnect();
        await wait(()=>!c.f.core.observers.size,'TCP observer dropped without canceling Work');
    }
    const resumed=await c.reconnect();
    await c.release(variant.tail);
    await c.settled(id);
    const row=c.f.core.store.work(id);
    console.log('STREAM_BOUNDARY',JSON.stringify({name:variant.name,id,status:row.status,code:row.error_code,reply:row.reply_message_id}));
    assert.equal(row.status,'completed');
    const [answer]=await c.read(id);
    assert.equal(answer.id,'reply_'+id);
    assert.equal(answer.content,expected);
    await wait(()=>resumed.events.some(e=>e.type==='work_state'&&e.payload.workId===id&&e.payload.replyId===answer.id),'official answer event');
    assert.equal(resumed.events.filter(e=>e.type==='work_state'&&e.payload.workId===id&&e.payload.replyId===answer.id).length,1);
    assert.equal((await c.send()).id,id,'duplicate submission resolves original Work');
    await resumed.disconnect();
    await stream.disconnect();
    await c.f.restart();
    assert.deepEqual(await c.read(id),[answer]);
    await c.once(id);
});

for(const [name,frames,limit=1] of [
    ['a sixth tool batch after five successful writes',chunk(prefix+'\n'+toolText('Again'),'stop')+done,5],
    ['missing terminal (EOF after deltas)',chunk(prefix)],
    ['transport DONE alone',chunk(prefix)+done],
    ['explicit output truncation',chunk(prefix,'length')+done],
    ['native truncation masked by gateway stop',chunk(prefix,'stop',{native_finish_reason:'length'})+done],
    ['provider error following visible preview',chunk(prefix)+'data: {"error":{"message":"fixture interrupted"}}\n\n'+done],
    ['malformed JSON after preceding text',chunk(prefix)+'data: {"choices":\n\n'+chunk(undefined,'stop')+done],
    ['non-text content',chunk(prefix)+chunk({untrusted:'invalid content'},'stop')+done],
    ['no visible answer',chunk('   ','stop')+done],
    ['an additional complete textual tool batch',chunk(prefix+'\n'+toolText('Again'),'stop')+done],
    ['an additional incomplete textual tool marker',chunk(prefix+'\n<<<[TOOL_REQUEST]','stop')+done],
    ['an additional native function batch',chunk(prefix)+native+done],
    ['a malformed legacy function marker',chunk(prefix)+
        'data: {"choices":[{"index":0,"delta":{"function_call":false},"finish_reason":"stop"}]}\n\n'+done],
    ['a standalone partial native tool tag at EOF',chunk(prefix+'\n<function','stop')+done],
    ['a malformed terminal delta after a prior preview',chunk(prefix)+
        'data: {"choices":[{"index":0,"delta":"not an object","finish_reason":"stop"}]}\n\n'+done]
])test('stream boundary rejects '+name+' without repeating the side effect',async t=>{
    const c=await scenario(t,{limit});
    const stream=await c.monitor();
    const {id}=await c.send();
    await c.release(frames);
    await c.settled(id);
    const row=c.f.core.store.work(id);
    assert.equal(row.status,'review_required');
    assert.equal(row.reply_message_id,null);
    assert.deepEqual(await c.read(id),[]);
    assert(!stream.events.some(e=>e.type==='work_state'&&e.payload.workId===id&&e.payload.status==='completed'));
    assert.equal((await c.send()).id,id);
    await c.once(id);
});
