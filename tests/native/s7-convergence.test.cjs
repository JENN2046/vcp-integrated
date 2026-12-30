'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {BOX,coreFixture,host,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');

test('S7 two identical anchors, distinct forks, same effective history on phone and desktop after loss of parent',async t=>{
 const provider=await localProvider(t);
 const f=await coreFixture(t,host(provider).chat,{jevService:null});
 const p=await f.define({config:{name:'Fixture',model:'synthetic',systemPrompt:'TEST',streamOutput:false}});
 const phone=await f.mobile();
 const scope='/core/'+f.workspace+'/';
 const store=f.core.store;
 store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,p.key,'execute'));
 for(const [id,content] of [['old','BEFORE'],['cp','CP_BOUNDS'],['at','ANCHOR'],['later','EXCLUDED']]){
   store.insertMessage({key:p.key,id,content,role:'user',...(id==='cp'?{checkpoint:{kind:'vchat-context-checkpoint',version:1,checkpoint:content,diaries:[]}}:{})});
 }
 const fork={name:'equal',sourceKey:p.key,branchFrom:{messageId:'at',revision:1},requestId:randomUUID()};
 const create=payload=>phone.call(scope+'topic-creation',payload);
 const [x,retry,y]=await Promise.all([create(fork),create(fork),create({...fork,requestId:randomUUID()})]);
 assert.equal(x.key,retry.key);assert.notEqual(x.key,y.key);
 assert.deepEqual(x.branch,y.branch);
 f.core.local.remove('agent',p.descriptor.itemId,p.key,f.core.local.actor,randomUUID(),()=>{});
 await f.restart();
 const a=await f.desktop('A');
 const desc=t=>({...p.descriptor,topicId:t.topicId});
 const post=(c,t,id,text)=>c.runtime.prepareSharedSend({descriptor:desc(t),serverSession:true,message:{id,content:text,role:'user'}});
 const message='SAME_SYNTHETIC_TEXT';
 const first=await post(a,x,randomUUID(),message);
 const done=id=>wait(()=>f.core.store.work(id)?.status==='completed','completion');
 await done(first.serverSession.executionId);
 const second=await phone.call(scope+y.key+'/send',{requestId:randomUUID(),text:message},202);
 await done(second.id);
 assert.equal(provider.calls.length,2);
 const facts=req=>req.messages.filter(m=>m.role!=='system').map(m=>[m.role,m.content]);
 t.diagnostic(JSON.stringify(provider.calls.map(facts)));
 assert.deepEqual(facts(provider.calls[0]),facts(provider.calls[1]));
 for(const req of provider.calls){
  assert.match(JSON.stringify(req.messages),/CP_BOUNDS/);
  assert.match(JSON.stringify(req.messages),/ANCHOR/);
  assert.doesNotMatch(JSON.stringify(req.messages),/BEFORE|EXCLUDED/);
 }
 const b=await f.desktop('B');
 const text=t=>t.runtime.coreSingle.history(desc(x)).then(r=>r.history.map(m=>m.content));
 const [wa,wb]=await Promise.all([post(a,x,randomUUID(),'from-A'),post(b,x,randomUUID(),'from-B')]);
 await Promise.all([wa,wb].map(w=>done(w.serverSession.executionId)));
 const expected=(await phone.call(scope+x.key+'/messages')).messages.map(m=>m.content);
 assert.deepEqual(await text(a),expected);assert.deepEqual(await text(b),expected);
 for(const marker of ['from-A','from-B'])assert.equal(expected.filter(x=>x===marker).length,1);
 assert.equal(provider.calls.length,4);
 assert.doesNotMatch(JSON.stringify(await phone.call(scope+y.key+'/messages')),/from-A|from-B/);
 await a.close();await b.close();await f.restart();
 const fresh=await f.desktop('fresh');
 assert.deepEqual(await text(fresh),expected);
 assert.equal(provider.calls.length,4);
 t.diagnostic(JSON.stringify({order:expected,dispatched:provider.calls.length}));
});
test('S7 separate a quotation, an explicit ban, a lookup now and a deferred proposal',()=>{
 const {isProposal,readOnlyNow}=require(BOX+'/modules/commitments');
 for(const quote of ['「请持续跟进这个工程」','“每天请检查一次”','`委托你每天检查`'])
   assert.equal(isProposal('分析这句话的意思'+quote),false);
 assert.equal(isProposal('现在查一下。不要执行工具。'),true);
 const now='现在查现状。签署后再执行。';
 assert.equal(isProposal(now),false);
 assert.equal(readOnlyNow(now),true);
 assert.equal(isProposal('签署后再核对这个项目'),true);
});
