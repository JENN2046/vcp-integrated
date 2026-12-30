'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { coreFixture, wait, BOX, CHAT, localProvider, host } = require('./fixtures/coreSingleHarness.cjs');

const fixtureConfig = { name: 'Fixture Agent', model: 'synthetic', systemPrompt: 'Isolated fixture.' };

test('S7 selected child compaction does not change parent or sibling', async t => {
    const provider = await localProvider(t);
    const f = await coreFixture(t, host(provider).chat);
    const { core } = f;
    const parent=await f.define({config:fixtureConfig});
    const phone0=await f.mobile();
    const first=await phone0.call(parent.route+'/send',{requestId:'anchor-start',text:'parent anchor'},202);
    await wait(()=>core.store.work(first.id)?.status==='completed','parent anchor');
    const branch=()=>phone0.call('/core/personal/topic-creation',{requestId:require('node:crypto').randomUUID(),sourceKey:parent.key,
        name:'child',branchFrom:{messageId:first.messageId,revision:1}});
    const target=await branch(),sibling=await branch();
    const descriptor={...parent.descriptor,topicId:target.topicId},route='/core/personal/'+target.key;
    const before=[parent.key,sibling.key].map(key=>core.store.compactionHistory(key));
    const a = await f.desktop('A'), b = await f.desktop('B'), phone = await f.mobile();
    let pending;
    provider.setReply((body, res) => {
        if (body.model === 'floor-summary') { pending = res; return; }
        res.end(JSON.stringify({choices:[{message:{content:'tail-after-selected'},finish_reason:'stop'}]}));
    });
    const input = await phone.call(route + '/send', {requestId:'floor-source', text:'SELECTED-PREFIX'}, 202);
    await wait(() => core.store.work(input.id)?.status === 'completed', 'turn completed');
    const settings = {enableContextCompaction:true, contextCompactionModel:'floor-summary'};
    const client = a.runtime.coreSingle;
    const original = await client.history(descriptor);
    const last = original.history.at(-1);
    const {createContextCompactionService} = await import(CHAT+'/modules/chat/contextCompactionService.js');
    const ui = createContextCompactionService({
        historyMutationAuthority:{mutate(){assert.fail('must not publish locally');}},
        getExecutionAuthority:()=>({success:true,kind:'shared',core:true}),
        sharedCompaction:{coreCompact:args=>client.compact(args.descriptor,args.settings,args.requestId,args.throughMessageId)}
    });
    const value = ui.compact({scope:descriptor,history:original.history,settings,throughMessageId:input.messageId});
    await wait(()=>pending,'selected model input');
    const sent=JSON.stringify(provider.calls.at(-1).messages);
    assert.match(sent,/SELECTED-PREFIX/);
    assert.doesNotMatch(sent,/tail-after-selected/);
    await phone.call(route+'/messages/'+last.id,{requestId:'floor-tail-edit',revision:last.revision,text:'kept-tail'});
    pending.setHeader('Content-Type','text/event-stream');
    pending.end('data: '+JSON.stringify({choices:[{delta:{content:'PREFIX-CHECKPOINT'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n');
    const result=await value;
    const expected=[original.history[0].id,input.messageId,result.message.id,last.id];
    assert.deepEqual(result.history.map(m=>m.id),expected);
    const second=await b.runtime.coreSingle.history(descriptor);
    assert.deepEqual(second.history.map(m=>m.id),expected);
    assert.equal(second.history.at(-1).content,'kept-tail');
    assert.equal(second.history[2].contextCompaction.checkpoint,'PREFIX-CHECKPOINT');
    await assert.rejects(client.compact(descriptor,settings,'floor-missing','absent'), {code:'COMPACTION_FLOOR_MISSING'});
    assert.equal(provider.calls.filter(row=>row.model==='floor-summary').length,1);
    assert.deepEqual([parent.key,sibling.key].map(key=>core.store.compactionHistory(key)),before);
    assert.match(JSON.stringify(second.history),/PREFIX-CHECKPOINT/);
    assert.doesNotMatch(JSON.stringify(before),/PREFIX-CHECKPOINT|SELECTED-PREFIX/);
    await a.close();await b.close();await f.restart();
    assert.deepEqual([parent.key,sibling.key].map(key=>f.core.store.compactionHistory(key)),before);
    assert.match(JSON.stringify(f.core.store.compactionHistory(target.key)),/PREFIX-CHECKPOINT/);
});