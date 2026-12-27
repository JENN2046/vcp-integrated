'use strict';
const test=require('node:test'), assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {BOX,CHAT,coreFixture,host,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');
const {key}=require('./fixtures/commitmentSession.cjs');
const {provisionDaily}=require(BOX+'/modules/commitments/daily');
const {attach}=require(BOX+'/modules/commitments/host');
const {createCommitmentReview}=require(CHAT+'/modules/services/trustedConversation/commitments.cjs');
const {createHumanClientTransport}=require(CHAT+'/modules/services/trustedConversation/humanClientTransport.cjs');

test.after(async()=>{
    await require(BOX+'/Plugin').toolApprovalManager.shutdown();
    require(BOX+'/modules/toolCallRecordStore').shutdown();
});

test('daily R3: two independent device keys, one version, ordinary approvals stay separate',
    {skip:process.platform!=='linux'}, async t=>{
    const provider=await localProvider(t,{assent:true});
    const {chat}=host(provider);
    const f=await coreFixture(t,chat);
    const origin=f.endpoint, workspace=f.workspace, ownerId='nobao', storageId=f.core.store.storageId;
    const topic=await f.define({ownerId,topicId:'daily'});
    const root='/run/user/'+process.getuid()+'/r3-daily-'+randomUUID(),anchor='/dev/shm/r3-daily-'+randomUUID();
    t.after(async()=>{for(const d of [root,anchor])await fs.rm(d,{recursive:true,force:true});});
    const devices=await Promise.all([0,1,2].map(()=>f.pair('desktop',['read','execute','config'])));
    const keys=devices.map(()=>key());
    const slots=devices.slice(0,2).map(({deviceId},i)=>({deviceId,origin,storageId,workspace,ownerId,fingerprint:keys[i].fingerprint}));
    const env={VCP_CORE_PUBLIC_ORIGIN:origin,VCP_CORE_R3_HOME:root,VCP_CORE_R3_ANCHOR:anchor,
        VCP_CORE_R3_PERSISTENT:'1',VCP_CORE_R3_NATIVE_OWNER:ownerId,VCP_CORE_R3_NATIVE_SPACE:root,
        VCP_CORE_R3_REVIEW_MODEL:'review',VCP_CORE_R3_DAILY_SIGNERS:JSON.stringify(slots)};
    function mount(first=false){
        const core=f.core,remote=core.remote;
        // The HTTPS fixture is the public listener. Keep the original C2 router separate.
        remote.url=new URL('https://primary.invalid');
        remote.origins.set(remote.url.host,remote.url);
        const c2=remote.trustedHuman={mountPath:'/human-client',router(){throw Error('wrong audience')}};
        if(first){
            assert.throws(()=>provisionDaily(core,{...env,VCP_CORE_R3_DAILY_SIGNERS:JSON.stringify([slots[0],slots[0]])}));
            provisionDaily(core,env);
        }
        attach(core,remote.url.origin,env);
        assert.equal(remote.trustedHuman,c2);
        core.remoteDesktopRouter=remote.router('desktop');
    }
    mount(true);
    const headers=i=>({authorization:'Bearer '+devices[i].token,'x-vcp-core-storage-id':storageId});
    const transport=(i,k=keys[i])=>createHumanClientTransport(origin,k,
        (url,init)=>fetch(url,{...init,headers:{...init.headers,...headers(i)}}));
    const call=async(i,suffix,body)=>{
        const res=await f.request('/core/api/'+workspace+'/'+topic.key+'/'+suffix,{headers:headers(i),body});
        const v=await res.json();
        if(!res.ok)throw Object.assign(Error(v.error?.code),v.error);
        return v;
    };
    const clients=slots.map((slot,i)=>{
        const review=createCommitmentReview({cloud:{...slot,daily:true},identityFor:()=>keys[i],confirm:async()=>true,
            transportFor:()=>transport(i)});
        return request=>review({...slot,owner:ownerId,topic:topic.key,current:()=>true,
            send:body=>call(i,'responsibilities',body)},request);
    });
    const [mac,win]=clients;
    await assert.rejects(transport(0,keys[1]).enroll());
    await assert.rejects(transport(2).enroll());
    for(const i of [0,1]){
        const result=await transport(i).enroll();
        assert.equal(result.client.r3DeviceId,devices[i].deviceId);
        assert.equal(result.client.productionAdmission,'DENIED');
        assert.equal((await (await f.request('/core/api/session',{headers:headers(i)})).json()).responsibilitySigner.ownerId,ownerId);
        await assert.rejects(transport(i).enroll());
    }
    await assert.rejects(transport(0,keys[1]).authenticate());
    assert.equal((await call(2,'works')).responsibilities.observerOnly,true);
    const health=()=>require(BOX+'/modules/commitments/health').readHealth(f.core).signers;
    assert.deepEqual(health(),{configured:2,active:2});
    for(const [text,expected] of [['请别帮我盯着这个项目',false],['请你接手这一次排版，做完就结束',false],
        ['每天早上八点检查部署结果，发现失败就告诉我',true],['先不要执行，等我确认',false],['继续',false]]){
        const work=await call(0,'send',{text,requestId:randomUUID()});
        await wait(()=>f.core.store.work(work.id)?.status==='completed','intent');
        assert.equal((await call(0,'works')).responsibilities.suggested,expected,text);
    }
    const job=await call(0,'send',{text:'请持续跟进资料整理。',requestId:randomUUID()});
    await wait(()=>f.core.store.work(job.id)?.status==='completed','original turn');
    const id=randomUUID(),control=(kind,expected)=>({kind,id,expected,operationId:randomUUID()});
    const accept={kind:'accept',expected:0,operationId:id,messageId:job.messageId};
    assert.equal((await mac(accept)).receipt.version,1);
    await assert.rejects(win({...accept,operationId:randomUUID()}),{code:'RESPONSIBILITY_ALREADY_USED'});
    const both=await Promise.allSettled([mac(control('pause',1)),win(control('pause',1))]);
    assert.equal(both.filter(r=>r.status==='fulfilled' && r.value.receipt?.version===2).length,1);
    await f.restart();mount();
    assert.equal((await win(control('resume',2))).receipt.version,3);
    assert.equal((await mac(control('revoke',3))).receipt.version,4);
    await f.core.local.defineAgent(ownerId,{config:{name:'Nobao',model:'synthetic',systemPrompt:'Personal.'}},()=>{});
    const source=await call(1,'send',{text:'请等两份资料到齐后再核对。',requestId:randomUUID()});
    await wait(()=>f.core.store.work(source.id)?.status==='completed','new source');
    const other=randomUUID(),deadline=Date.now()+120000;
    await win({kind:'accept',expected:0,operationId:other,messageId:source.messageId,wait:{count:2,until:deadline}});
    const waiting=()=>f.core.commitments.store.get(ownerId,other);
    await wait(()=>waiting()?.progress?.checked,'initial inbox check');
    const activity=randomUUID();
    await win({kind:'activityGrant',expected:0,operationId:activity,nativeOwner:true,until:Date.now()+90000,at:null});
    const action=(kind,expected)=>({...control(kind,expected),id:activity});
    await mac(action('activityPause',1));
    await win(action('activityResume',2));
    await mac({...action('activityRenew',3),until:Date.now()+180000});
    const engine=f.core.commitments.progress.activity;
    engine.check(engine.get(ownerId));
    const originWeb='https://api.anysearch.com';
    const offer=t.mock.method(engine,'webOffer',()=>originWeb);
    await win({...action('activityWeb',4),publicWeb:originWeb});
    assert.equal(engine.get(ownerId).policy.publicWeb,originWeb);
    engine.check(engine.get(ownerId));
    const share={...action('activityShare',5),share:true};
    await mac(share);
    assert.equal(engine.get(ownerId).policy.recipient,topic.key);
    assert.equal(engine.get(ownerId).policy.shareGrant,share.operationId);
    await assert.rejects(win({...action('activityShare',5),share:false}));
    await win({...action('activityWeb',6),publicWeb:false});
    engine.check(engine.get(ownerId));
    assert.equal(engine.get(ownerId).policy.shareGrant,share.operationId);
    // A Windows web change must not invalidate the Mac's independently signed
    // contact. Exercise delivery through the real daily grant resolver.
    let asked=false;
    provider.setReply((_body,res)=>{
        const content=asked?'{"choice":"quiet"}':'<<<[TOOL_REQUEST]>>>\ntool_name:「始」TopicSponsor「末」,\ncommand:「始」ReplyToTopic「末」,\nmessage:「始」daily contact fixture「末」\n<<<[END_TOOL_REQUEST]>>>';
        asked=true;
        res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
    });
    await win({...action('activityWindow',7),at:Date.now()+850});
    await wait(()=>engine.get(ownerId).outcome,'daily note');
    assert.equal(engine.get(ownerId).outcome,'quiet');
    assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM messages WHERE conversation_id=? AND content=?").get(topic.key,'daily contact fixture').n,1);
    await win({...action('activityShare',8),share:false});
    await win({...action('activityShare',9),share:true});
    await mac({...action('activityShare',10),share:false});
    assert.equal(engine.get(ownerId).policy.contact,false);
    assert.equal(engine.get(ownerId).policy.shareGrant,undefined);
    assert.equal(engine.get(ownerId).policy.publicWeb,undefined);
    offer.mock.restore();
    const session=await transport(1).authenticate();
    await transport(1).revoke(session.session.sessionId);
    assert.deepEqual(health(),{configured:2,active:1});
    await assert.rejects(transport(1).enroll());
    engine.check(engine.get(ownerId));
    const progress=f.core.commitments.progress;
    assert.throws(()=>progress.check(waiting()));
    const extend={kind:'renew',id:other,expected:1,operationId:randomUUID(),grant:other,
        from:deadline,wait:{count:2,until:deadline+120000}};
    assert.equal((await mac(extend)).receipt.version,2);
    progress.check(waiting());
    assert.equal((await mac({...control('revoke',2),id:other})).receipt.state,'revoked');
    await mac(action('activityRevoke',11));
    assert.equal(engine.get(ownerId).state,'revoked');
    await f.restart();
    await fs.rename(root+'/responsibilities.sqlite',root+'/held.sqlite');
    assert.throws(()=>mount(),{code:'COMMITMENT_STORE_MISSING'});
    f.core.remoteDesktopRouter=f.core.remote.router('desktop');
    const projected=await (await f.request('/core/api/session',{headers:headers(0)})).json();
    assert.equal(projected.responsibilitySigner.revokeOnly,true);
    assert.ok(!f.core.commitments);
    await assert.rejects(transport(0).enroll());
    const remaining=await transport(0).authenticate();
    await transport(0).revoke(remaining.session.sessionId);
    await assert.rejects(transport(0).authenticate());
    await assert.rejects(fs.stat(root+'/responsibilities.sqlite'),{code:'ENOENT'});
});

test('ordinary one-offs do not inherit a tool ban from responsibility suggestions',()=>{
    const {isProposal}=require(BOX+'/modules/commitments');
    for (const s of ['请别帮我盯着这个项目','请你接手这一次排版，做完就结束','继续','帮我看一下今天的天气'])
        assert.equal(isProposal(s),false,s);
    for (const s of ['请你接手这一次排版，签署后再执行','先不要执行，等我确认','请持续跟进月灯项目'])
        assert.equal(isProposal(s),true,s);
});
