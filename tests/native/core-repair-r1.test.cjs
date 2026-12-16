'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { wait, BOX, host, localProvider, coreFixture } = require('./fixtures/coreSingleHarness.cjs');
const { recoveryFixture } = require('./fixtures/workRecovery.cjs');

test('desktop and phone keep multiple literal turns under a hold without sharing private context', async t => {
    const { f, owner, key, workId, provider, send, descriptor, attempts } = await recoveryFixture(t);
    const route = '/core/personal/'+key;
    const phone = await f.mobile();
    const original = (await owner.runtime.getExecutionStatus(descriptor)).executions[0];
    assert.equal(original.recovery.canDiscuss,true);
    const ask = async text => {
        const id = (await send(owner,text)).serverSession.executionId;
        await wait(()=>!f.core.runner.running.size && f.core.store.work(id).status!=='queued','desktop settles');
        assert.equal(f.core.store.work(id).status,'completed',f.core.store.work(id).error_code);
    };
    await ask('why did this stop?');
    await ask('desktop follow-up');
    assert.match(JSON.stringify(provider.calls[1]),/why did this stop/);
    for (const text of ['mobile question','mobile follow-up']) {
        const {id} = await phone.call(route+'/send',{requestId:randomUUID(),text},202);
        await wait(()=>f.core.store.work(id).status==='completed','mobile settles');
    }
    assert.equal(provider.calls.length,4);
    assert.match(JSON.stringify(provider.calls[3]),/mobile question/);
    assert.doesNotMatch(JSON.stringify(provider.calls[3]),/desktop follow-up/);
    for (const body of provider.calls) {
        assert.equal(body.tools,undefined);
        assert.equal(body.stream,false);
        assert.doesNotMatch(JSON.stringify(body),/one isolated command|FixturePlanner|FixtureBrowser|Isolated fixture/);
    }
    assert.equal(attempts(),1);
    assert.equal(f.core.store.work(workId).status,'review_required');
    assert.equal((await phone.call(route+'/messages')).messages.filter(m=>m.role==='assistant').length,4);
    assert.equal((await phone.call(route+'/send',{requestId:randomUUID(),text:'file',attachments:['file']},409)).error.code,'WORK_REVIEW_REQUIRED');
    assert.equal((await phone.call(route+'/flowlock',{requestId:randomUUID(),action:'start'},409)).error.code,'WORK_REVIEW_REQUIRED');
});

const rejectRate = res=>res.writeHead(429,{'content-type':'application/json'}).end('{"error":{"code":"rate_limit_exceeded"}}');
const accept = res=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'resumed'},finish_reason:'stop'}]}));
test('a real 30s refusal window survives restart and permits one continuation only', {timeout:50000}, async t=>{
    const provider=await localProvider(t);
    const {chat}=host(provider);
    chat.config.apiRetries=4;
    const f=await coreFixture(t,chat);
    const phone=await f.mobile();
    const hits={};
    provider.setReply((body,res)=>{
        const name=JSON.stringify(body.messages.at(-1)).match(/resume|twice|cancel|revoke|changed|change/)[0];
        (hits[name]??=[]).push(Date.now());
        if (hits[name].length===1 || name==='twice') rejectRate(res);
        else accept(res);
    });
    const rows={};
    for (const name of ['resume','twice','cancel','revoke','change']) {
        const topic=await f.define({topicId:name});
        const client=name==='revoke'?await f.mobile():phone;
        const {id}=await client.call(topic.route+'/send',{requestId:randomUUID(),text:name},202);
        rows[name]=id;
        await wait(()=>f.core.store.work(id).error_code==='UPSTREAM_RATE_WAIT','rate wait '+name);
        if (name==='cancel') await client.call(topic.route+'/works/'+id+'/cancel',{requestId:randomUUID()});
        if (name==='revoke') f.core.store.db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(f.core.store.work(id).principal.slice(7));
        if (name==='change') await client.call(topic.route+'/send',{requestId:randomUUID(),text:'changed'},202);
    }
    await f.restart();
    await new Promise(resolve=>setTimeout(resolve,30500));
    const get=name=>f.core.store.work(rows[name]);
    console.log('RATE',JSON.stringify({hits,status:Object.fromEntries(Object.keys(rows).map(name=>[name,[get(name).status,get(name).error_code]]))}));
    assert.equal(get('resume').status,'completed');
    assert.equal(get('twice').status,'failed');
    assert.equal(hits.resume.length,2);
    assert.ok(hits.resume[1]-hits.resume[0]>=30000);
    assert.equal(hits.twice.length,2);
    for (const name of ['revoke','change','cancel']) assert.equal(hits[name].length,1);
    assert.equal(get('cancel').status,'cancelled');
    await f.restart();
    assert.equal(hits.twice.length,2);
});
