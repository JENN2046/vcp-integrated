'use strict';
const fs=require('node:fs'),assert=require('node:assert/strict'),{join}=require('node:path');
const load=name=>JSON.parse(fs.readFileSync(join(__dirname,name+'.json'),'utf8'));
const [old,loss,after,before,boot,delivered,reopened,last]=['write-in-flight','after-loss','after-write-cold','stopped','boot-checked','delivered','repeated','last'].map(load);
const known=(m,id)=>m.items.find(t=>t.id.startsWith(id));
assert.notEqual(old.boot,after.boot);assert.notEqual(before.boot,boot.boot);
assert.equal(old.clients.length,1);
assert.equal(old.tools[0].status,'dispatched');
assert.equal(loss.tools[0].status,'dispatched');
assert.equal(old.effects.length,1);
for(const x of [after,before,boot,delivered,reopened,last]){
    assert.deepEqual(x.integrity,['ok','ok']);
    for(const k of ['clients','authority','profile','binding','effects'])assert.deepEqual(x[k],old[k],k);
    assert.equal(x.clients[0].signer,x.profile);
    assert.equal(x.tools.length,1);assert.equal(x.tools[0].id,old.tools[0].id);
    assert.equal(x.tools[0].status,'unknown');
    assert.equal(x.pending.length,1);assert.equal(x.pending[0].id,old.tools[0].work_id);
    assert.equal(x.pending[0].status,'review_required');
    assert.equal(x.notices.length,1);assert.equal(x.notices[0].id,'notice_'+x.pending[0].id);
}
for(const x of [boot,delivered,reopened,last]){
    assert.equal(x.items.length,before.items.length);
    for(const item of before.items){
        const y=known(x,item.id);
        for(const k of ['owner','v','topic','source','original','grant','until','state','receipt'])assert.deepEqual(y[k],item[k],k);
        if(!item.id.startsWith('706eae')){assert.equal(y.works.length,0);assert.equal(y.deliveries.length,0)}
    }
}
const wake=known(boot,'706eae');
assert.equal(wake.count,1);assert.equal(wake.works.length,0);
assert.equal(wake.progress,'waiting');assert.ok(wake.until>Date.parse(boot.time));
assert.equal(known(boot,'e92b5a').state,'paused');assert.equal(known(boot,'6d39a5').state,'revoked');
assert.notEqual(known(boot,'7060e5').source,known(boot,'7060e5').original);
const deadline=known(boot,'f5eb1a').until;
assert.ok(Date.parse(before.time)<deadline && deadline<Date.parse(boot.time));
assert.equal(known(boot,'f5eb1a').progress,'expired');
const output=known(delivered,'706eae');
assert.equal(output.deliveries.length,1);
assert.equal(output.deliveries[0].conversation_id,wake.topic);
assert.equal(output.deliveries[0].deleted,0);assert.equal(output.works.length,2);
assert.ok(output.works.every(t=>t.status==='completed' && t.dispatched===1));
assert.deepEqual(output.review,['pass']);
for(const x of [reopened,last]){
    const item=known(x,'706eae');
    assert.deepEqual(item.works,output.works);assert.deepEqual(item.deliveries,output.deliveries);
}
console.log(JSON.stringify({bootBefore:before.boot,bootAfter:boot.boot,identityUnchanged:true,receiptUnchanged:true,deadline:new Date(deadline).toISOString(),resumed:output.id,works:output.works.map(t=>t.id),deliveries:output.deliveries.length,unconfirmed:after.pending[0].id,effects:1,notices:1,otherBackgroundWork:0},null,2));
for(const name of ['original-returned','reinstall-3','reinstall-4']){
    const r=load(name);
    const compare=load('original-returned');
    for(const key of ['profile','clients','binding','epoch','authority','tools','pending','notices','effects','totals'])assert.deepEqual(r[key],compare[key]);
    assert.deepEqual(known(r,'706eae').deliveries,output.deliveries);
}
const late=load('late-accepted'),held=load('late-blocked'),back=load('late-resumed');
assert.deepEqual(held.items,late.items);
assert.deepEqual(held.totals,late.totals);
assert.deepEqual(held.clients,back.clients);
const resumed=known(back,'3f4053');
assert.equal(known(held,'3f4053').works.length,0);
assert.equal(known(held,'3f4053').receipt,resumed.receipt);
assert.equal(resumed.works.length,2);
assert.equal(resumed.deliveries.length,1);
assert.equal(resumed.deliveries[0].conversation_id,resumed.topic);
assert.deepEqual(resumed.review,['pass']);
assert.deepEqual(back.effects,old.effects);
assert.deepEqual(back.notices,last.notices);
assert.deepEqual(back.tools,last.tools);
const requests=fs.readFileSync(join(__dirname,'channel.log'),'utf8').trim().split('\n').map(JSON.parse);
const activity=(x,y)=>requests.filter(e=>e.status==='sent' && e.at>=Date.parse(x.time) && e.at<=Date.parse(y.time)).map(e=>e.model);
assert.deepEqual(activity(before,boot),[]);
const models=['doubao-seed-2.1-pro','doubao-seed-evolving'];
assert.deepEqual(activity(boot,delivered),models);
assert.deepEqual(activity(delivered,reopened),[]);
assert.deepEqual(activity(late,held),[]);
assert.deepEqual(activity(held,back),models);
console.log('Verified provider attempts, compatible rollback, fresh install and original-volume return.');
