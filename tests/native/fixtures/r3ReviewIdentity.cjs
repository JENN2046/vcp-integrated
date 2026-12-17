'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {BOX,wait}=require('./coreSingleHarness.cjs');
const {digest}=require(BOX+'/modules/approvalReceiptAuthority');

module.exports=({setup,scripted,forgeSpace})=>{
    for(const scenario of ['context only','identical redirected label','same backend','distinct verified','fallback to author','undisclosed']){
        test('R3 review identity: '+scenario,async t=>{
            const {provider,f,a,send,control,state}=await setup(t,true,'second');
            const {root,cmd}=await forgeSpace(t,f);
            const secret=randomUUID();
            const config=f.core.runner.chat.config;
            await send(a,secret);
            const messageId=await send(a,'请接手一次性检查，暂不执行。');
            const operationId=randomUUID();
            await fs.writeFile(root+'/sample.md','synthetic alpha');
            const strict=!['context only','identical redirected label'].includes(scenario);
            const native={access:'read',watch:false,until:Date.now()+90000,...(strict&&{distinctModel:true})};
            const same=scenario==='identical redirected label';
            config.modelRedirectHandler.redirectModelForBackend=model=>model==='second'&&!same?'route-b':'route-a';
            // Controlled provider evidence only. Even a valid 200 response
            // with a label is insufficient without this trusted adapter.
            if(scenario!=='undisclosed')config.verifiedProviderModel=key=>{
                const request=provider.calls.find(body=>digest(body)===key.request);
                if(!request || request.model!==key.model || key.endpoint!==provider.url+'/v1/chat/completions')return;
                const terminal=request.model==='route-b' && !['fallback to author','same backend','context only'].includes(scenario)?'engine-b':'engine-a';
                return {attemptDigest:digest(key),canonicalModel:terminal};
            };
            scripted(provider,[cmd('ReadCode',{path:'sample.md'}),'alpha [E1]',
                JSON.stringify({decision:'pass',reason:'已检查',basis:['E1']})]);
            const request={kind:'accept',operationId,expected:0,messageId,native};
            await control(a,request);
            const progress=()=>f.core.commitments.store.get('nobao',operationId).progress;
            await wait(()=>['invalidReview','delivered','blocked','unknown'].includes(progress().state),'review state');
            const p=progress();
            assert.equal(p.policy.review.independence,strict?'distinct-model':'context-and-label');
            assert.equal(p.policy.review.authorRoute,'route-a');
            assert.equal(p.policy.review.reviewRoute,same?'route-a':'route-b');
            const pass=scenario==='distinct verified'||!strict&&!same;
            assert.equal(p.state,pass?'delivered':'invalidReview',JSON.stringify([p.error,p.hold?.code]));
            const author=p.pending?.author||p.last.work;
            assert.equal(f.core.store.work(author).status,'completed');
            assert.equal(f.core.store.privateOutput(f.core.store.work(author)).content.trim(),'alpha [E1]');
            const review=provider.calls.filter(body=>body.messages[0].content.includes('你是独立验收人'));
            assert.equal(review.length,scenario==='undisclosed'||same?0:1);
            if(review.length){
                const messages=review[0].messages;
                assert.equal(messages.length,2);
                assert(!JSON.stringify(messages).includes(secret));
                assert.deepEqual(Object.keys(JSON.parse(messages[1].content)).sort(),['candidate','goal','previousDelivery','sources','version']);
            }
            assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM works WHERE principal=? AND reply_message_id IS NOT NULL").get('r3:'+operationId).n,pass?1:0);
            assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM work_invocations WHERE work_id=?").get(author).n,1);
            if(!pass){
                assert.equal(p.due,null);
                assert.equal(p.error,'R3_REVIEW_IDENTITY_UNVERIFIED');
                assert.match((await state(a)).items[0].progress.label,/保留初稿/);
            }
            if(strict){
                const {distinctModel,...weaker}=native;
                await assert.rejects(control(a,{...request,native:weaker}),{code:'COMMITMENT_COMMAND_CONFLICT'});
            }
        });
    }
};
