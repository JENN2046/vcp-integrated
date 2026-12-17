'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {BOX,host,localProvider,coreFixture,wait}=require('./fixtures/coreSingleHarness.cjs');
const {administer}=require(BOX+'/core/pairDevice');

async function staged(t,kind){
    const provider=await localProvider(t);
    const {chat}=host(provider);
    const f=await coreFixture(t,chat);
    const {key,route}=await f.define({});
    const token=await f.pair(kind,['read','execute']);
    const headers=kind==='desktop'?{authorization:'Bearer '+token.token,'x-vcp-core-storage-id':f.core.store.storageId}:
        {cookie:token.cookie,'x-nativesync-entry-id':token.identity.entryId,'x-nativesync-session-marker':token.identity.sessionMarker};
    const path=kind==='desktop'?'/core/api/personal/'+key:'/mobile/api'+route;
    provider.setReply((_body,res)=>res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',
        content:provider.calls.length===1?'PRIVATE_STAGED_TEXT':'Discussion only'}}]})));
    const store=f.core.store;
    t.mock.method(store,'finish',()=>{throw Object.assign(Error('simulated archive outage'),{code:'SQLITE_IOERR'});});
    const sent=await f.request(path+'/send',{headers,body:{requestId:randomUUID(),text:'Synthetic request'}});
    assert.equal(sent.status,202);
    const {id}=await sent.json();
    await wait(()=>store.pendingRecovery.has(key),'archive held');
    const original=store.work(id);
    assert.match(original.pending_final_json,/PRIVATE_STAGED_TEXT/);
    const device=original.principal.slice(kind.length+1);
    const revoke=()=>assert.equal(administer({VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint},
        ['revoke',device]).revoked,true);
    const receipt=()=>f.core.store.commandReceipt(original.principal,'fenced_draft_'+id);
    return {f,provider,original,route,device,revoke,receipt};
}

for(const kind of ['desktop','mobile'])test('revoked '+kind+' draft stays private across recovery and permits only discussion',async t=>{
    const {f,provider,original,route,device,revoke,receipt}=await staged(t,kind);
    const {id}=original;
    if(kind==='mobile'){
        // A recoverable expired session still exists. Reproduce the older
        // review_required + pending_final_json row before explicit revocation.
        f.core.store.db.prepare('UPDATE mobile_sessions SET expires=? WHERE id=?').run(Date.now()-1000,device);
        await f.restart();
        assert.equal(f.core.store.work(id).status,'review_required');
        assert.equal(f.core.store.work(id).pending_final_json,original.pending_final_json);
        assert(!receipt());
    }
    revoke();
    await f.restart();
    const held=f.core.store.work(id);
    assert.equal(held.status,'review_required');
    assert.equal(held.reply_message_id,null);
    assert.equal(held.pending_final_json,null);
    const sealed=receipt();
    assert.equal(JSON.parse(sealed.result_json).staged,original.pending_final_json);
    const phone=await f.mobile();
    const status=(await phone.call(route+'/works')).works.find(w=>w.id===id);
    assert.equal(status.recovery.canRelease,false);
    assert.equal(status.recovery.canDiscuss,true);
    assert.equal(provider.calls.length,1);
    const {id:discussion}=await phone.call(route+'/send',{requestId:randomUUID(),text:'请解释现在的状态。'},202);
    await wait(()=>f.core.store.work(discussion).status==='completed','restricted discussion');
    assert.equal(JSON.parse(f.core.store.work(discussion).frozen_config_json).reviewDiscussion,1);
    assert.doesNotMatch(JSON.stringify([status,provider.calls[1],await phone.call(route+'/messages')]),/PRIVATE_STAGED_TEXT/);
    await f.restart();
    assert.deepEqual(receipt(),sealed);
    assert.equal(f.core.store.work(id).status,'review_required');
    assert.equal(provider.calls.length,2);
});

test('a live device and an unrelated authority check failure cannot retire a staged draft',async t=>{
    const {f,original,receipt}=await staged(t,'desktop');
    const store=f.core.store;
    store.recover(()=>undefined);
    assert.equal(store.work(original.id).status,'running');
    store.recover(()=>false);
    assert.equal(store.work(original.id).status,'review_required');
    assert.equal(store.work(original.id).pending_final_json,original.pending_final_json);
    assert(!receipt());
});

test('failed preservation is atomic and a mismatched draft is never retired',async t=>{
    const {f,original,revoke,receipt}=await staged(t,'desktop');
    const store=f.core.store;
    revoke();
    const draft=JSON.parse(original.pending_final_json);
    store.transaction(()=>store.preserveFencedDraft({...original,
        pending_final_json:JSON.stringify({...draft,requestId:randomUUID()})}));
    assert.equal(store.work(original.id).pending_final_json,original.pending_final_json);
    assert(!receipt());
    store.db.exec(`CREATE TEMP TRIGGER reject_preservation BEFORE INSERT ON idempotency_receipts
        WHEN NEW.op_id GLOB 'fenced_draft_*' BEGIN SELECT RAISE(ABORT,'synthetic refusal'); END`);
    assert.throws(()=>store.recover(()=>false),/synthetic refusal/);
    assert.equal(store.work(original.id).pending_final_json,original.pending_final_json);
    assert(!receipt());
    await f.restart();
    assert.equal(JSON.parse(receipt().result_json).staged,original.pending_final_json);
    assert.equal(f.core.store.work(original.id).status,'review_required');
});
