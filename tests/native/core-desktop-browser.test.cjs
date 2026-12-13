'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {setup,until,delay}=require('./fixtures/desktopBrowser.cjs');
test('desktop shares exactly one read with its own Work and resumes from the original result',{timeout:35000},async t=>{
 const c=await setup(t);
 const {f,grant,bridge}=c;
 let ws,online,offline;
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
  for(const variant of ['click','extra','chain']){
   const rejected=await c.done(await c.send(runtime,'bad-input',variant));
   assert.equal(rejected.status,'completed');
   assert.deepEqual(rejected.calls,['error']);
   assert.equal(inbox.length,0);
  }
  // Exercise the real notification and replay transports, not a stub.
  const watcher=async id=>{
   const {runtime}=await f.desktop(id,await f.pair('desktop',['read','notifications']));
   const observer=runtime.getNativeWsAccess();
   assert.equal(observer.browserRead,false);
   assert.notEqual(observer.deviceId,access.deviceId);
   return observer;
  };
  const listener=await watcher('listener'),sleeper=await watcher('sleeper');
  const frames=[];
  async function listen(user,label){
    const link=await user.openSocket('vcplog');
    link.on('message',raw=>frames.push({label,frame:JSON.parse(raw)}));
    await until(()=>link.readyState===1,'notification link');
    return link;
  }
  online=await listen(listener,'online');
  offline=await listen(sleeper,'before');
  offline.close();await until(()=>offline.readyState===3,'sleep');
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
  // A click racing with resume can deliver a second approval for this same id.
  send({type:'approved',id:msg.id});
  send({type:'result',id:msg.id,text:'SHARED_FIXTURE_TEXT'});
  const summary=await c.done(first);
  assert.deepEqual(summary,{status:'completed',calls:['returned'],observations:[{kind:'page_read',receipt:'returned',recovered:true}],reply:true});
  assert.equal(inbox.shift().type,'end');
  offline=await listen(sleeper,'after');
  for(const label of ['online','after']){
   const status=()=>frames.find(x=>x.label===label&&x.frame.type==='vcp_log'&&x.frame.data.tool_name==='ChromeBridge'&&x.frame.data.status==='success');
   await until(status,'received '+label+' status');
   assert.equal(status().frame.data.content,undefined);
   if(label==='after')assert.equal(status().frame._vcpReplay,true);
  }
  assert.doesNotMatch(JSON.stringify(frames),/SHARED_FIXTURE_TEXT/);
  const read=await other.runtime.coreSingle.history(c.topics.get('approved').descriptor);
  assert.ok(read.history.some(r=>r.id===f.core.store.work(first).reply_message_id&&r.content.includes('Received the approved excerpt.')));
  console.log('BROWSER_DELIVERY',{authorizedHistory:true,onlineStatus:true,replayedStatus:true,pageInNotification:false});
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
  const retired=await c.send(runtime,'off-on');
  await until(()=>inbox.length,'request before off/on');
  const prior=inbox.shift();
  send({type:'approved',id:prior.id});
  await until(()=>inbox.length,'confirmation before off/on');
  assert.equal(inbox.shift().type,'read');
  ws.terminate();await until(()=>ws.readyState===3,'drop');
  c.change('off');c.change('on');
  await connect();await delay(100);
  assert.equal(inbox.some(m=>m.type==='resume'),false);
  send({type:'result',id:prior.id,text:'RETIRED_GRANT_TEXT'});
  await until(()=>inbox.length,'fresh consent for same Work');
  const after=inbox.shift();
  assert.equal(after.type,'request');assert.notEqual(after.id,prior.id);
  assert.equal(after.work,prior.work);
  send({type:'approved',id:after.id});
  await until(()=>inbox.length,'renewed read');
  assert.deepEqual(inbox.shift(),{type:'read',id:after.id});
  send({type:'result',id:after.id,text:'SHARED_FIXTURE_TEXT_NEW_GRANT'});
  const outcome=await c.done(retired);
  assert.deepEqual(outcome.calls,['returned']);
  assert.equal(outcome.status,'completed');
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/RETIRED_GRANT_TEXT/);
  assert.match(JSON.stringify(c.provider.calls),/SHARED_FIXTURE_TEXT_NEW_GRANT/);
  assert.equal(inbox.shift().type,'end');
  const next=await c.send(runtime,'revoked');
  await until(()=>inbox.length,'second request');
  const two=inbox.shift();
  send({type:'approved',id:two.id});
  await until(()=>inbox.length,'second read');inbox.shift();
  c.change('off');c.change('on');
  send({type:'result',id:two.id,text:'REVOKED_PRIVATE_TEXT'});
  await until(()=>ws.readyState===3,'revoked');
  assert.doesNotMatch(JSON.stringify(c.provider.calls),/REVOKED_PRIVATE_TEXT/);
  assert.equal(f.core.runner.continuity.observations(next)[0]?.recovered??false,false);
 }finally{ws?.terminate();online?.terminate();offline?.terminate();await c.close();}
});
