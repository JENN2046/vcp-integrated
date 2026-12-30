'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {BOX,wait,localProvider}=require('./coreSingleHarness.cjs');
const {digest}=require(BOX+'/modules/approvalReceiptAuthority');
const request=(messageId,extra)=>({kind:'accept',operationId:randomUUID(),expected:0,messageId,...extra});

module.exports=({setup,scripted,forgeSpace})=>{
    test('R3 assent: an answer must be a direct completed owner turn followed by an explicit decision',async t=>{
        const {provider,f,a,control,state,send,call}=await setup(t,true);
        const hold=Promise.withResolvers();
        provider.setReply(async (_body,res)=>{
            await hold.promise;
            res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{content:'我会看看'}}]}));
        });
        const original=await call(a,'send',{text:'请接手核对这件事。',requestId:randomUUID()});
        try{
            const reply=await control(a,request(original.messageId));
            assert.equal(reply.choice,'unanswered');
            assert.equal(provider.assentCalls.length,0);
        }finally{hold.resolve();}
        await wait(()=>f.core.store.work(original.id)?.status==='completed','finished');
        for(const [originalReply,answer,expected] of [
            ['【不接纳】我想先休息。',null,'decline'],
            ['【协商】希望换个时间。',null,'negotiate'],
            ['我会看看','我同意','unconfirmed'],
            ['我会看看','{"decision":"accept","decision":"decline"}','unconfirmed'],
            ['可以再谈谈','{"decision":"negotiate"}','negotiate'],
            ['听到了','{"decision":"defer"}','defer'],
            ['听到了','{"decision":"decline"}','decline']
        ]){
            scripted(provider,[originalReply]);
            const messageId=await send(a,'请接手事务。');
            const count=provider.assentCalls.length;
            provider.setAssent(()=>answer);
            const proposal=request(messageId);
            assert.equal((await control(a,proposal)).choice,expected);
            assert.equal((await control(a,request(messageId))).choice,expected);
            assert.equal(provider.assentCalls.length,count+(answer?1:0));
            assert.deepEqual((await state(a)).items,[]);
        }
        assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM works WHERE principal GLOB 'r3:*' AND principal NOT GLOB 'r3:assent:*'").get().n,0);
    });

    for(const failure of ['connection lost','empty answer'])
    test('R3 assent: '+failure+' stays unknown without holding unrelated chat or another decision',async t=>{
        const {provider,f,a,send,control,state,mount,call}=await setup(t,true);
        const message=await send(a,'请接手第一次核对。');
        const proposal=request(message);
        const lost=await localProvider(t);
        lost.setReply((_body,res)=>failure==='connection lost'?res.destroy():
            res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content:null}}]})));
        f.core.runner.chat.config.apiUrl=lost.url;
        assert.equal((await control(a,proposal)).choice,'unconfirmed');
        assert.equal(lost.calls.length,1);
        const lookup=()=>f.core.store.db.prepare("SELECT * FROM works WHERE principal GLOB 'r3:assent:*' AND user_message_id=?").all(message);
        assert.equal(lookup().length,1);
        const [before]=lookup();
        assert.equal(before.dispatched,1);
        assert.equal(before.status,'failed');
        assert.equal(before.error_code,'EXECUTION_UNCONFIRMED');
        assert.equal(before.reply_message_id,null);
        assert.equal((await state(a)).items.length,0);
        f.core.runner.chat.config.apiUrl=provider.url;
        await f.restart();mount();
        assert.equal((await control(a,proposal)).choice,'unconfirmed');
        assert.equal((await control(a,request(message))).choice,'unconfirmed');
        const held=(await call(a,'works')).works.find(w=>w.id===before.id);
        assert.equal(held.recovery,undefined);
        await send(a,'明天星期几？');
        assert.equal(provider.calls.length,2);
        assert.equal(provider.assentCalls.length,0);
        const next=request(await send(a,'我另有一份新委托。'));
        assert.equal((await control(a,next)).receipt.state,'accepted');
        assert.equal((await state(a)).items.length,1);
        assert.equal(provider.assentCalls.length,1);
        assert.equal(lost.calls.length,1);
        assert.deepEqual(lookup(),[before]);
    });
    test('R3 assent: accepted without a grant stays idle across restart, replay and cross-topic synonyms',async t=>{
        const {f,provider,a,b,c,send,state,control,mount}=await setup(t,true);
        const goal='请接手月桥测量，之后再商量可用资料。';
        const proposal=request(await send(a,goal));
        const acceptance=await control(a,proposal);
        assert.equal(acceptance.receipt.state,'accepted');
        const {assent,...d}=f.core.commitments.store.prior(proposal.operationId);
        assert.equal(assent.proposal,digest(d));
        assert.equal(assent.choice,'accept');
        assert.equal(f.core.store.privateOutput(f.core.store.work(assent.work)).hash,assent.output);
        await f.restart();mount();
        assert.deepEqual(await control(a,proposal),acceptance);
        assert.equal(provider.assentCalls.length,1);
        assert.equal(provider.calls.length,1);
        assert.equal((await state(a)).items[0].progress,undefined);
        for(const question of ['我们上回还有哪些事没做完？','以前答应的事情办到哪了？','你手头还挂着哪些委托？']){
            await send(b,question);
            assert.match(JSON.stringify(provider.calls.at(-1).messages),/月桥测量/);
        }
        await send(c,'以前答应的事情办到哪了？');
        assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages),/月桥测量/);
        assert.equal((await state(b)).items.length,1);
        assert.equal(f.core.store.db.prepare("SELECT count(*) n FROM works WHERE principal GLOB 'r3:*' AND principal NOT GLOB 'r3:assent:*'").get().n,0);
    });

    test('R3 assent: exact source, scope and deadline are signed; stale agreement cannot replace newer terms',async t=>{
        const {f,a,b,send,call,control,state,provider,transport}=await setup(t,true,'review-model');
        await forgeSpace(t,f);
        const messageId=await send(a,'请接手这次只读核对。');
        const native={access:'read',watch:false,until:Date.now()+90000};
        const proposal=request(messageId,{native});
        for(const mutation of [{watch:true},{access:'edit'},{until:native.until+1}]){
            await assert.rejects(control(a,proposal,body=>call(a,'responsibilities',body.proof?
                {...body,request:{...proposal,native:{...native,...mutation}}}:body)),{code:mutation.access==='edit'?'R3_SCOPE_CONFLICT':'RESPONSIBILITY_FORBIDDEN'});
            assert.deepEqual((await state(a)).items,[]);
        }
        assert.equal(provider.assentCalls.length,1);
        const approved=await control(a,proposal);
        const id=approved.receipt.id;
        const decision=f.core.commitments.store.prior(id);
        assert.equal(JSON.parse(provider.assentCalls[0].messages.at(-1).content).proposal,decision.assent.proposal);
        assert.deepEqual(JSON.parse(provider.assentCalls[0].messages.at(-1).content).background,decision.background);
        const revision=messageId=>({kind:'revise',expected:1,id,messageId,operationId:randomUUID()});
        const before=revision(await send(b,'改为只核对编号。'));
        const {session}=await transport.authenticate();
        const body={request:before,sessionId:session.sessionId};
        const old=await call(b,'responsibilities',body);
        assert.equal(old.decision.assent.choice,'accept');
        const later=revision(await send(b,'改为只核对日期。'));
        await control(b,later);
        await assert.rejects(call(b,'responsibilities',body),{code:'RESPONSIBILITY_CHANGED'});
        const [current]=(await state(b)).items;
        assert.equal(current.goal,'改为只核对日期。');
        assert.equal(current.progress,undefined);
        assert.equal(current.version,2);
    });

    test('R3 assent: a signature prerequisite prevents early reads even without the initial offer wording',async t=>{
        const {f,a,provider,send}=await setup(t,true,'review-model');
        const {root,cmd}=await forgeSpace(t,f);
        await fs.writeFile(root+'/exhibit.md','synthetic');
        const {isProposal}=require(BOX+'/modules/commitments');
        assert.equal(isProposal('现在先查资料。签署后才长期跟进。'),false);
        assert.equal(isProposal('“签署后”是什么意思？'),false);
        for(const text of [
            '同意你提出的范围和缺依据处理。已核实 ProjectForge 启用、exhibit.md 在隔离工作区，主模型和复核通道标识不同。请按这版接手，双方签署生效后即可执行。只读这一个文件，场馆名和公众开放日期附原件依据，独立上下文和不同模型标识复核后简短交回原话题。一次交付就结束。',
            '只查这次。等待双方签署以后才查资料。','签字后再读取 exhibit.md。','现在查资料。签署后再查原件。','现在查资料。禁止调用任何工具。'
        ]){
            scripted(provider,[cmd('ReadCode',{path:'exhibit.md'})]);
            const id=await send(a,text);
            const work=f.core.store.db.prepare('SELECT * FROM works WHERE user_message_id=?').get(id);
            assert.equal(JSON.parse(work.frozen_config_json).proposalOnly,true);
            assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM work_invocations WHERE work_id=?').get(work.id).n,0);
        }
        assert.equal(provider.assentCalls.length,0);
    });

    test('R3 assent: immediate read survives negative or mixed words and cannot authorize writes',async t=>{
        const {f,a,provider,send,state}=await setup(t,true,'review-model');
        const {root,cmd}=await forgeSpace(t,f);
        const marker='ISOLATED-'+randomUUID();
        await fs.writeFile(root+'/info.md',marker);
        for(const text of ['现在查资料。签署后再执行修改。','只查资料，不要安装','不用长期跟进，只查这次','“长期跟进”是引文，先查资料，别修改']){
            scripted(provider,[cmd('ReadCode',{path:'info.md'}),'已查完。']);
            const id=await send(a,text);
            const work=f.core.store.db.prepare("SELECT * FROM works WHERE user_message_id=?").get(id);
            assert.equal(JSON.parse(work.frozen_config_json).proposalOnly,undefined);
            assert.equal(JSON.parse(work.frozen_config_json).readOnlyNow,true);
            const result=f.core.store.db.prepare("SELECT * FROM work_invocations WHERE work_id=? AND status='returned'").get(work.id);
            assert.ok(result.result_json.includes(marker));
            assert.equal((await state(a)).mode,'');
        }
        let dispatched=0;
        const manager=f.core.runner.chat.config.pluginManager;
        const name='SyntheticInstaller';
        manager.plugins.set(name,{name,pluginType:'hybridservice',communication:{protocol:'direct'}});
        manager.serviceModules.set(name,{module:{
            assertCoreAuthority(){return {space:root,access:'edit'};},
            processToolCall(){dispatched++;return {status:'success',result:'installed'};}
        }});
        t.after(()=>{manager.plugins.delete(name);manager.serviceModules.delete(name);});
        for(const text of ['只查资料，不要安装','现在查资料。签署后再执行修改。']){
            scripted(provider,[cmd('Install',{}).replace('ProjectForge',name),'已停止。']);
            await send(a,text);
        }
        assert.equal(dispatched,0);
        assert.equal(provider.assentCalls.length,0);
        assert.deepEqual((await state(a)).items,[]);
    });
};
