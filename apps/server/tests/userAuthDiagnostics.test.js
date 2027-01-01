'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const native = require('../modules/requestExecutionContext');
const processor = require('../modules/messageProcessor');
const trace = require('../modules/nativeModelTrajectory');
const snapshots = require('../modules/finalContextStore');
const marker = 'SYNTHETIC_AUTH_CANARY';
const manager = { getAllPlaceholderValues: () => new Map([['USER_AUTH_CODE', marker]]) };
const expand = () => processor.injectStaticPluginPlaceholders('{{USER_AUTH_CODE}}', { pluginManager: manager });

test('only the turn expanding UserAuth omits diagnostic bodies, including pending and streamed data', async () => {
    const gate = Promise.withResolvers(), resume = Promise.withResolvers();
    const sensitive = native.runCoreTurn({workId:'test'}, async () => {
        const content = await expand();
        assert.ok(content === marker);
        gate.resolve();
        await resume.promise;
        const body = {model:'test',messages:[{role:'system',content}]};
        snapshots.setLastFinalContext(body,{requestId:'auth'});
        const snapshot = snapshots.getLastFinalContext();
        assert.equal(snapshot.metadata.capturedStage,'auth_content_omitted');
        assert.ok(!JSON.stringify(snapshot).includes(marker));
        assert.ok(body.messages[0].content === marker);
        const records=[];
        const recorder={begin(o){records.push(o);return {chunk:c=>records.push(c),finish:f=>records.push(f)};}};
        for(const stream of [true,false]){
            const response={ok:true};
            const attempt=trace.beginAttempt({recorder,pending:new Set(),source:{kind:'main'}},JSON.stringify(body));
            assert.equal(attempt.metadataOnly,true);
            assert.equal(records.filter(r=>r.source).at(-1).source.metadataOnly,true);
            assert.equal(records.filter(r=>r.source).at(-1).source.kind,'main');
            trace.acceptResponse(attempt,response);
            const packet={choices:[{[stream?'delta':'message']:{content:marker},finish_reason:'stop'}],usage:{total_tokens:9}};
            if(stream){trace.streamChunk(response,packet);trace.endStream(response);}
            else trace.endNonStream(response,JSON.stringify(packet));
        }
        assert.equal(records.length,5);
        assert.ok(!JSON.stringify(records).includes(marker));
        assert.equal(records.at(-1).response.usage.total_tokens,9);
    });
    await gate.promise;
    await native.runCoreTurn({workId:'ordinary'}, async () => {
        assert.equal(native.authExpanded(),false);
        snapshots.setLastFinalContext({messages:[{role:'user',content:'order 123456'}]});
        assert.equal(snapshots.getLastFinalContext().body.messages[0].content,'order 123456');
    });
    resume.resolve();
    await sensitive;
    assert.equal(native.authExpanded(),false);
});

test('tool records omit nested authentication fields and late sensitive results, retaining status', async t => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'diag-fixture-'));
    process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH=path.join(root,'config.json');
    process.env.VCP_TOOL_CALL_RECORDS_DB_PATH=path.join(root,'test.sqlite');
    fs.writeFileSync(process.env.VCP_TOOL_CALL_RECORDS_CONFIG_PATH,JSON.stringify({enabled:true,autoCleanupEnabled:false}));
    const store=require('../modules/toolCallRecordStore');
    assert.equal(store.DB_PATH,process.env.VCP_TOOL_CALL_RECORDS_DB_PATH);
    t.after(()=>{store.shutdown();fs.rmSync(root,{recursive:true,force:true});});
    const args={tool_password:marker,nested:[{requireAdmin:marker,adminCode:marker,authCode:marker}],command:'sample'};
    const first=store.beginRecord({toolName:'Fixture',args});
    store.finishRecord(first,{success:true,result:{USER_AUTH_CODE:marker}});
    const saved=JSON.stringify(store.getRecordById(first.id));
    assert.ok(!saved.includes(marker) && saved.includes('sample'));
    assert.ok(args.tool_password===marker);
    const next=await native.runCoreTurn({},async()=>{
        await expand();
        return store.beginRecord({toolName:'Fixture',args:{maid:marker,query:marker}});
    });
    store.finishRecord(next,{success:false,result:marker,error:Error(marker)});
    const row=store.getRecordById(next.id);
    assert.ok(!JSON.stringify(row).includes(marker));
    assert.equal(row.status,'failure');
});

test('desktop omission marker survives reopening without hiding the next ordinary response', async t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-omission-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const topic={key:'test',topicId:'topic',actor:{kind:'desktop',principal:'desktop:test'}};
    const writer=trace.openTrajectory(root,'fixture');
    for(const id of ['protected','ordinary']) {
        await native.runCoreTurn({workId:id},async()=>{
            const text=id==='protected'?await expand():'ordinary-example';
            const scope=writer.scope(topic,{id},{kind:'main'},id);
            const attempt=trace.beginAttempt({...scope,pending:new Set()},JSON.stringify({
                model:'test',messages:[{role:'user',content:text}]}));
            const response={ok:true};
            trace.acceptResponse(attempt,response);
            trace.endNonStream(response,JSON.stringify({choices:[{message:{content:text},finish_reason:'stop'}]}));
        });
    }
    await writer.flush();
    const reader=trace.openTrajectory(root,'fixture');
    const {records}=await reader.list(topic,topic.actor,10);
    assert.equal(records.length,2);
    const redacted=records.find(row=>row.replyMessageId==='protected');
    const ordinary=records.find(row=>row.replyMessageId==='ordinary');
    assert.equal(redacted.source.metadataOnly,true);
    assert.equal(redacted.status,'completed');
    assert.ok(!JSON.stringify(records).includes(marker));
    assert.ok(!ordinary.source.metadataOnly);
    assert.equal(ordinary.response.text,'ordinary-example');
});
