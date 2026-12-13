'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {setup,until,delay}=require('./fixtures/desktopBrowser.cjs');
test('desktop shares exactly one read with its own Work and resumes from the original result',{timeout:35000},async t=>{
 const c=await setup(t);
 const {f,grant,bridge}=c;
 let ws;
 try{
  const {runtime}=await f.desktop('owner',grant);
  const initial=runtime.getNativeWsAccess();
  assert.equal(initial.browserRead,false);
  await assert.rejects(initial.openSocket('browser'));
  assert.equal(typeof grant.deviceId,'string');
  c.change('on');
  await runtime.getSessionStatus();
  const access=runtime.getNativeWsAccess();
  assert.equal(access.deviceId,initial.deviceId);
  assert.equal(access.browserRead,true);
  const peer=randomUUID(), inbox=[];
  const send=data=>ws.send(JSON.stringify(data));
  const connect=async()=>{
   ws=await access.openSocket('browser');
   ws.on('message',raw=>inbox.push(JSON.parse(raw)));
   await until(()=>ws.readyState===1,'ws open');
   send({type:'hello',peer});
   await until(()=>inbox.some(m=>m.type==='ready'),'hello');
   inbox.splice(inbox.findIndex(m=>m.type==='ready'),1);
  };
  await connect();
  await delay(600);
  assert.equal(ws.readyState,1,'browser must survive repeated heartbeat checks');
  for(const command of ['click','type','query_js','open_url','get_cookies'])
   await assert.rejects(bridge.processToolCall({command,browserTarget:'desktop'}),/READ_ONLY/);
  await assert.rejects(bridge.processToolCall({command:'get_page_info',browserTarget:'desktop'}),/ORIGIN_REQUIRED/);
  const other=await f.desktop('other');
  const wrong=await c.send(other.runtime,'different-device');
  assert.deepEqual((await c.done(wrong)).calls,['error']);
  assert.equal(inbox.length,0);
  const first=await c.send(runtime,'approved');
  await until(()=>inbox.length,'request');
  const msg=inbox.shift();
  assert.equal(msg.type,'request');assert.equal(msg.work,first.slice(0,12));
  send({type:'approved',id:msg.id});
  await until(()=>inbox.length,'read consent');
  assert.equal(inbox.shift().type,'read');
  ws.terminate();await connect();
  await until(()=>inbox.length,'resume');
  assert.deepEqual(inbox.shift(),{type:'resume',id:msg.id,permitted:true});
  send({type:'result',id:msg.id,text:'SHARED_FIXTURE_TEXT'});
  const summary=await c.done(first);
  assert.deepEqual(summary,{status:'completed',calls:['returned'],observations:[{kind:'page_read',receipt:'returned',recovered:true}],reply:true});
  assert.equal(inbox.shift().type,'end');
  // An unsolicited reply, a delayed result for the previous request and
  // an answer before local approval must never enter the model packet.
  send({type:'result',id:msg.id,text:'STALE_PRIVATE_TEXT'});
  const premature=await c.send(runtime,'unapproved');
  await until(()=>inbox.length,'request with no approval');
  const refused=inbox.shift();
  send({type:'result',id:refused.id,text:'UNAPPROVED_PRIVATE_TEXT'});
  assert.deepEqual((await c.done(premature)).calls,['error']);
  assert.equal(inbox.shift().type,'end');
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/STALE_PRIVATE_TEXT|UNAPPROVED_PRIVATE_TEXT/);
  const next=await c.send(runtime,'revoked');
  await until(()=>inbox.length,'second request');
  const two=inbox.shift();
  send({type:'approved',id:two.id});
  await until(()=>inbox.length,'second read');inbox.shift();
  c.change('off');
  send({type:'result',id:two.id,text:'REVOKED_PRIVATE_TEXT'});
  await until(()=>ws.readyState===3,'revoked');
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/REVOKED_PRIVATE_TEXT/);
  assert.equal(f.core.runner.continuity.observations(next)[0]?.recovered??false,false);
 }finally{ws?.terminate();await c.close();}
});
