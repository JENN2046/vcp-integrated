'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const {generateKeyPairSync,randomBytes,randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {execFile,spawn}=require('node:child_process');
const {promisify}=require('node:util');
const {once}=require('node:events');
const {BOX}=require('./coreSingleHarness.cjs');
const {Progress}=require(BOX+'/modules/commitments/progress');
const {FinalSource,connectFinalSource}=require(BOX+'/modules/commitments/finalSource');
const ipc=require(BOX+'/modules/commitments/finalSourceIpc');
const sourceCli=BOX+'/scripts/r3-final-source-cli.cjs';
const sourceCommand=async(...args)=>JSON.parse((await promisify(execFile)(process.execPath,[sourceCli,...args],{timeout:8000})).stdout);

module.exports=({setup,forgeSpace,scripted,until,decision})=>{
    async function sample(t,mode) {
        const fixture=await setup(t,true,'review-model',false,true);
        const {provider,f,a,b,send,control,mount,ctx,state}=fixture;
        const {root,cmd}=await forgeSpace(t,f);
        Object.assign(ctx,{VCP_CORE_R3_NATIVE_SPACE:root,VCP_CORE_R3_NATIVE_OWNER:'nobao'});
        const file=root+'/facts.md';
        await fs.writeFile(file,'Alpha');
        const watch=mode==='D',id=randomUUID(),principal='r3:'+id;
        const messageId=await send(a,watch?'持续跟进资料变化，报告新版本。':'请只读核对这次资料并在此交付，不再跟进。');
        const revision=mode.startsWith('revise')?await send(b,'把委托改为只确认后续计划。'):null;
        const native={access:'read',watch,until:Date.now()+(mode==='expiry'?5500:90000)};
        const subprocess=mode==='choice-source-cli';
        const independent=mode.startsWith('choice-source')&&!subprocess;
        const token=randomBytes(32).toString('hex');
        const sourceRoot=independent?await fs.mkdtemp('/dev/shm/r3-independent-source-'):null;
        let active=true;
        const sourceOptions={file:sourceRoot+'/source.sqlite',
            key:generateKeyPairSync('ed25519').privateKey,resource:randomUUID(),version:1,writerToken:token,
            writerActive:()=>active};
        const producer=independent?new FinalSource({...sourceOptions,create:true}):null;
        if(producer)t.after(async()=>{producer.close();await fs.rm(sourceRoot,{recursive:true,force:true});});
        let gateway;
        if(subprocess){
            const dir=await fs.mkdtemp('/dev/shm/r3-ipc-');
            const binding=await sourceCommand('init',dir);
            await fs.writeFile(dir+'/receiver/binding.json',JSON.stringify(binding),{mode:0o600,flag:'wx'});
            Object.assign(ctx,{VCP_CORE_R3_FINAL_SOURCE_ISOLATED:'1',VCP_CORE_R3_FINAL_SOURCE_RECEIVER:dir+'/receiver',
                VCP_CORE_R3_FINAL_SOURCE_BINDING_REQUIRED:'1'});
            await f.restart();mount();
            await f.core.commitments.finalSourceOpening;
            assert(!f.core.commitments.finalSourceError);
            let proc;
            const stop=async()=>{
                if(!proc || proc.exitCode!==null || proc.signalCode!==null)return;
                const closed=once(proc,'exit');
                proc.kill('SIGTERM');
                await closed;
            };
            t.after(async()=>{await stop();await fs.rm(dir,{recursive:true,force:true});});
            const start=async()=>{
                proc=spawn(process.execPath,[sourceCli,'serve',dir+'/source'],{stdio:['ignore','pipe','pipe']});
                let status='',errors='';
                proc.stdout.on('data',text=>{status+=text;});
                proc.stderr.on('data',text=>{errors+=text;});
                await until(()=>status.includes('R3_SOURCE_READY'),()=>errors||status);
            };
            await start();
            const writer=JSON.parse(await fs.readFile(dir+'/writer/config.json','utf8'));
            gateway={binding,writer,dir,restart:async()=>{await stop();await start();}};
        }
        const request={...((producer||gateway)&&{sourceIssuer:(producer||gateway).binding}),kind:'accept',messageId,operationId:id,expected:0,native,...((mode==='deposit'||mode.startsWith('choice'))&&{evidenceSource:mode.startsWith('choice')?'original-topic-owner-document-choice-v1':'original-topic-owner-document-v1'}),...(['choice-extend','choice-short-extend','choice-over-limit','choice-deadline','choice-expiry-race','choice-cutoff','choice-extend-revoke'].includes(mode)&&{selfExtend:true}),...(mode==='choice-deadline'&&{hardDeliveryDeadline:native.until+3600000}),...(mode.startsWith('choice-clock')&&{selfRevisit:true})};
        const current=()=>f.core.commitments.store.get('nobao',id);
        const view=async()=>(await state(b)).items.find(row=>row.id===id);
        const change=(kind,expected=1,extra={})=>control(b,{id,kind,operationId:randomUUID(),expected,...extra});
        const rebuild=async()=>{await f.restart();mount();};
        const turns=label=>[cmd('ReadCode',{path:'facts.md'}),'版本 '+label+' [E1]',decision('pass','核对原件通过。','none',['E1'])];
        scripted(provider,[...turns('Alpha'),...turns('Beta')]);
        const counts=()=>{
            const db=f.core.store.db;
            const number=sql=>db.prepare('SELECT count(*) n FROM '+sql).get(principal).n;
            return {
                work:number('works WHERE principal=?'),
                model:provider.calls.length,
                read:number(`work_invocations i JOIN works w ON w.id=i.work_id WHERE w.principal=?
                    AND i.plugin_name='ProjectForge' AND i.status='returned' AND json_extract(i.result_json,'$.status')='success'`),
                replies:number("messages m JOIN works w ON w.id=m.source_work_id WHERE w.principal=? AND m.role='assistant'")
            };
        };
        const delta=before=>Object.fromEntries(Object.entries(counts()).map(([k,n])=>[k,n-before[k]]));
        const evidence=(scenario,start,before,ref)=>{
            const change=delta(before);
            t.diagnostic(JSON.stringify({scenario,elapsedMs:Date.now()-start,at:new Date().toISOString(),grant:id.slice(0,8),
                owner:'nobao',intent:1,watch,access:native.access,valid:native.until>Date.now(),
                author:ref?.workId?.slice(0,8),review:ref?.reviewId?.slice(0,8),delta:change}));
            return change;
        };
        return {...fixture,request,producer,gateway,token,sourceOptions,stopWriter:()=>{active=false;},revision,file,current,view,change,rebuild,turns,counts,evidence};
    }

    const none={work:0,model:0,read:0,replies:0},one={work:2,model:3,read:1,replies:1};
    for(const mode of ['A','B','C','D','E'])test('R3 delivery: post-publication '+mode,async t=>{
        const {a,b,request,control,current,counts,evidence,view,change,file,rebuild,mobile,f,provider}=await sample(t,mode);
        await control(a,request);
        await until(()=>current().progress.last,()=>current().progress.state);
        const first=current().progress;
        assert.equal(first.delivery.intent,1);
        const start=Date.now(),before=counts();
        assert.equal(before.work,2);assert.equal(before.replies,1);assert.equal(before.read,1);
        const watch=request.native.watch;
        const visible=(await view()).progress;
        assert.equal(!!visible.fulfilled,!watch);
        if(!watch){
            assert.equal(visible.renewableGrant,undefined);
            await assert.rejects(change('renew',1,{grant:request.operationId,from:request.native.until,
                native:{...request.native,until:request.native.until+60000}}),{code:'R3_DELIVERY_CLOSED'});
        }
        if(mode!=='C')await change('pause');
        if(mode!=='B')await fs.writeFile(file,'Beta');
        if(mode==='E')await rebuild();
        if(mode!=='C'){
            if(watch)await change('resume',2);
            else {
                await assert.rejects(change('resume',2),{code:'R3_DELIVERY_CLOSED'});
                await mobile.call(b.route+'/responsibility-request',
                    {id:request.operationId,action:'resume',operationId:randomUUID(),version:2},409);
            }
        }
        await delay(3850);
        assert.deepEqual(evidence(mode,start,before,first.delivery),watch?one:none);
        assert(request.native.until>Date.now());
        assert.equal(!!(await view()).progress.fulfilled,!watch);
        assert.equal(current().progress.last.reply===first.last.reply,!watch);
        if(!watch)assert.equal(current().progress.due,null);
        if(mode==='A'){
            const activityWorkCount=()=>f.core.store.db.prepare("SELECT count(*) AS n FROM works WHERE principal GLOB 'r3:activity:*'").get().n;
            const activity=()=>f.core.commitments.progress.activity.get('nobao');
            const baseline=counts();
            const finalReply=current().progress.last.reply;
            assert.equal(activityWorkCount(),0);
            assert.equal(activity(),undefined);
            await f.core.local.defineAgent('nobao',{config:{name:'Nobao',model:'synthetic',systemPrompt:'Synthetic isolated owner.'}},()=>{});
            scripted(provider,['{"choice":"quiet"}']);
            const req={kind:'activityGrant',operationId:randomUUID(),expected:0,until:Date.now()+60000,at:Date.now()+1100};
            await control(a,req);
            await until(()=>activity()?.outcome==='quiet',()=>JSON.stringify(activity()?.outcome));
            assert.notEqual(activity().id,request.operationId);
            assert.equal(activityWorkCount(),1);
            assert.equal(current().progress.last.reply,finalReply);
            assert.equal(counts().work,baseline.work);
            assert.equal(counts().replies,baseline.replies);
            assert.equal(counts().model,baseline.model+1);
            const privateWork=f.core.store.db.prepare("SELECT user_message_id,reply_message_id FROM works WHERE principal GLOB 'r3:activity:*'").get();
            assert.equal(privateWork.user_message_id,null);
            assert.equal(privateWork.reply_message_id,null);
            await rebuild();
            assert.equal(activity()?.outcome,'quiet');
            assert.equal(activityWorkCount(),1);
            assert.equal(current().progress.last.reply,finalReply);
            t.diagnostic('one closed original delivery; no activity before separate grant; quiet no synthetic user message or visible reply; restart did not repeat either');
        }
    });

    for(const scenario of ['category','unknown','malformed'])test('R3 one-off review WAIT: '+scenario,async t=>{
        const {a,b,request,control,current,counts,view,provider,change,file,rebuild,f,send,turns,call}=await sample(t,'wait');
        const privateMarker='PRIVATE_REVIEW_'+randomUUID();
        const [read,draft]=turns('Alpha');
        const issue=scenario==='category'?'coverage':privateMarker;
        scripted(provider,[read,draft,
            JSON.stringify({decision:'wait',reason:privateMarker,issue,basis:scenario==='malformed'?[]:['E1']})]);
        await control(a,request);
        await until(()=>['needsEvidence','invalidReview'].includes(current().progress.state),()=>current().progress.state);
        let progress=current().progress;
        let visible=(await view()).progress;
        assert.equal(visible.state,scenario==='malformed'?'invalidReview':'needsEvidence');
        assert.equal(visible.evidenceGap,scenario==='malformed'?undefined:scenario==='category'?'coverage':'unknown');
        assert.equal(progress.due,null);
        assert.equal(progress.pending,undefined);
        assert.equal(progress.policy.watch,false);
        assert.equal(progress.last,undefined);
        assert.doesNotMatch(JSON.stringify({hold:progress.hold,visible}),new RegExp(privateMarker));
        assert.equal(counts().replies,0);
        if(scenario==='malformed'){
            assert.equal(progress.hold.code,'R3_REVIEW_FORMAT');
            return;
        }
        assert.equal(progress.hold.code,'R3_MORE_EVIDENCE');
        assert.match(visible.decision,scenario==='category'?/没有足够依据覆盖/:/未给出可确认的缺项类别/);
        const review=f.core.store.work(progress.hold.checks.at(-1).review);
        assert.equal(review.status,'completed');
        assert.match(f.core.store.privateOutput(review).content,new RegExp(privateMarker));
        if(scenario==='category'){
            // B must finish on another topic before any material for A changes.
            const heldReview=progress.hold.checks.at(-1).review;
            const beforeB=counts();
            const reply='独立事项已完成 '+randomUUID();
            scripted(provider,[reply]);
            await send(b,'请完成一条无关的只读对话。');
            assert((await call(b,'messages')).messages.some(m=>m.role==='assistant'&&m.content===reply));
            const afterB=counts(), held=current().progress;
            assert.equal(afterB.model,beforeB.model+1);
            for(const key of ['work','read','replies'])assert.equal(afterB[key],beforeB[key]);
            assert.equal(held.state,'needsEvidence');
            assert.equal(held.hold.checks.at(-1).review,heldReview);
            assert.equal(held.due,null);
            assert.equal(held.pending,undefined);
        }
        const before=counts();
        if(scenario==='category'){
            // A workspace change or stale native hint is NOT a trusted new
            // evidence action for this signed watch=false scope.
            await fs.writeFile(file,'Genuinely changed fixture content');
            await rebuild();
            f.core.commitments.progress.hint(request.operationId);
            await delay(1300);
            assert.deepEqual(counts(),before);
            progress=current().progress;
            assert.equal(progress.state,'needsEvidence');
            assert.equal(progress.due,null);
            assert.equal(progress.policy.watch,false);
            assert.equal((await view()).progress.evidenceGap,'coverage');
            scripted(provider,['已完成普通对话。']);
            await send(b,'这条普通对话和原委托无关。');
            assert.equal(counts().work,before.work);
            assert.equal(counts().replies,0);
            assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages),new RegExp(privateMarker));
        }else{
            await change('revoke');
            f.core.commitments.progress.hint(request.operationId);
            await delay(100);
            assert.deepEqual(counts(),before);
            assert(!(await view()).progress);
        }
    });

    test('R3 same-topic independent signed B finishes while A awaits evidence',async t=>{
        const {a,request,control,current,counts,call,provider,send,turns,f,gateway,state}=await sample(t,'wait');
        const [read,draft]=turns('Alpha');
        if(gateway){
            assert.deepEqual((await state(a)).independentSource,gateway.binding);
            await assert.rejects(control(a,{...request,sourceIssuer:{...gateway.binding,version:2}}),{code:'R3_SOURCE_BINDING_MISMATCH'});
        }
        scripted(provider,[read,draft,JSON.stringify({decision:'wait',reason:'missing coverage',issue:'coverage',basis:['E1']})]);
        await control(a,request);
        await until(()=>current().progress.state==='needsEvidence',()=>current().progress.state);
        const held=current().progress.hold, before=counts();
        scripted(provider,['Recorded the distinct second request.']);
        const messageId=await send(a,'请独立核对本话题资料里的标题，只读，结果单独回复。');
        const second={...request,messageId,operationId:randomUUID()};
        scripted(provider,turns('独立 B'));
        await control(a,second);
        const getB=()=>f.core.commitments.store.get('nobao',second.operationId);
        await until(()=>getB()?.progress.last,()=>getB()?.progress.state);
        const reply=getB().progress.last.reply;
        assert((await call(a,'messages')).messages.some(m=>m.id===reply && m.role==='assistant'));
        assert.deepEqual(current().progress.hold,held);
        assert.equal(current().progress.due,null);
        assert.equal(current().progress.pending,undefined);
        for(const key of ['work','read','replies'])assert.equal(counts()[key],before[key]);
    });

    for(const mode of ['deposit','choice','choice-revoke','choice-extend','choice-short-extend','choice-over-limit','choice-deadline','choice-expiry-race','choice-cutoff','choice-extend-revoke','choice-legacy-extend','choice-clock','choice-clock-expired','choice-clock-owner','choice-clock-rest','choice-source','choice-source-revoked','choice-source-expired','choice-source-writer-revoked','choice-source-cli'])test('R3 signed deposit respects topic idle and explicit choice: '+mode,async t=>{
        const {a,b,request,control,current,counts,view,provider,rebuild,send,turns,f,call,change,producer,gateway,token,sourceOptions,stopWriter,state}=await sample(t,mode);
        const choosing=mode.startsWith('choice');
        const [read,draft]=turns('Alpha');
        if(gateway){
            assert.deepEqual((await state(a)).independentSource,gateway.binding);
            await assert.rejects(control(a,{...request,sourceIssuer:{...gateway.binding,version:2}}),{code:'R3_SOURCE_BINDING_MISMATCH'});
        }
        scripted(provider,[read,draft,JSON.stringify({decision:'wait',reason:'missing coverage',issue:'coverage',basis:['E1']})]);
        await control(a,request);
        await until(()=>current().progress.state==='needsEvidence',()=>current().progress.state);
        assert.equal((await view()).progress.evidenceReady,undefined);
        scripted(provider,['Document entered.']);
        const corroboration='Synthetic corroborating document B: verified 2 attendees.';
        assert.equal((await state(a)).independentSource,undefined);
        const messageId=producer||gateway?null:await send(a,corroboration);
        if(producer||gateway){
            const isolation=await f.request('/core/api/personal/'+a.key+'/messages',{
                headers:{authorization:'Bearer '+(gateway?.writer.token||token),'x-vcp-core-storage-id':f.core.store.storageId}});
            assert([401,403].includes(isolation.status));
            if(producer && mode!=='choice-source'){
                const {resource,version}=producer.binding;
                const draft=producer.draft(token,{resource,version,text:corroboration});
                producer.finalize(token,{resource,version,hash:draft.hash});
                const receive=()=>f.core.commitments.receiveFinalSource(producer);
                if(mode==='choice-source-revoked'){
                    await change('revoke');
                    await rebuild();
                    assert.throws(receive,{code:'R3_SOURCE_DUTY_NOT_AVAILABLE'});
                }else if(mode==='choice-source-expired'){
                    const now=Date.now;
                    Date.now=()=>request.native.until;
                    try{assert.throws(receive,{code:'R3_FENCED'});}finally{Date.now=now;}
                }else {
                    stopWriter();
                    assert.throws(receive,{code:'R3_SOURCE_FINAL_NOT_AVAILABLE'});
                }
                assert(!current().evidence);
                return;
            }
        }
        const deposit={kind:'depositEvidence',id:request.operationId,operationId:randomUUID(),expected:1,messageId};
        let finishB,bWork;
        if(choosing){
            const gate=new Promise(resolve=>{finishB=resolve;});
            t.after(finishB);
            let providerTurns=0;
            provider.setReply(async(_body,res)=>{
                const first=providerTurns++===0;
                if(first)await gate;
                res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',
                    content:first?'Independent B completed.':mode.startsWith('choice-clock')?'{"choice":"rest","revisitMinutes":1}':'{"choice":"rest"}'}}]}));
            });
            bWork=await call(a,'send',{requestId:randomUUID(),text:'A separate same-topic task B.'});
            await until(()=>providerTurns===1,()=>String(providerTurns));
        }
        const before=counts(), beforeHold=current().progress.hold;
        const receive=()=>f.core.commitments.receiveFinalSource(producer);
        let first,sourceHash;
        if(gateway){
            const {dir,writer}=gateway;
            await fs.writeFile(dir+'/fixture.txt',corroboration,{mode:0o600});
            const draft=await sourceCommand('draft',dir+'/writer',dir+'/fixture.txt');
            sourceHash=draft.hash;
            assert.equal(draft.state,'draft');
            assert.equal((await view()).progress.evidenceReady,undefined);
            const {withFixtureReceiver,restrictNodeNetwork}=require('../../integration/restrict-network.cjs');
            restrictNodeNetwork(); // Standalone host checks run without the native preload.
            await assert.rejects(ipc.request(dir+'/receiver/receive.sock',{}), /loopback TCP/);
            await assert.rejects(withFixtureReceiver(dir,file=>ipc.request(file,{token:writer.token,envelope:{}})),
                {code:'R3_SOURCE_TRANSPORT_FORBIDDEN'});
            assert.deepEqual(await sourceCommand('finalize',dir+'/writer',sourceHash),{state:'final',hash:sourceHash});
            assert.equal(current().evidence.finalized.record.hash,sourceHash);
            first={state:'recorded',receipt:current().evidence.operationId};
        }else if(producer){
            const {resource,version}=producer.binding;
            const draft=producer.draft(token,{resource,version,text:corroboration});
            assert.throws(receive,{code:'R3_SOURCE_FINAL_NOT_AVAILABLE'});
            assert.equal((await view()).progress.evidenceReady,undefined);
            const wrongProducer=new FinalSource({...sourceOptions,create:true,file:sourceOptions.file+'.wrong',
                key:generateKeyPairSync('ed25519').privateKey});
            try{
                const wrong=wrongProducer.draft(token,{resource,version,text:corroboration});
                wrongProducer.finalize(token,{resource,version,hash:wrong.hash});
                assert.throws(()=>f.core.commitments.receiveFinalSource(wrongProducer),{code:'R3_SOURCE_DUTY_NOT_AVAILABLE'});
            }finally{wrongProducer.close();}
            const transferErrors=[];
            const privateLane=connectFinalSource(producer,f.core.commitments,code=>transferErrors.push(code));
            assert.deepEqual(Object.keys(privateLane.writer).sort(),['draft','finalize']);
            assert.deepEqual(privateLane.writer.finalize(token,{resource,version,hash:draft.hash}),{state:'final',hash:draft.hash});
            assert.deepEqual(transferErrors,[]);
            assert.equal(current().evidence.finalized.record.hash,draft.hash);
            first={state:'recorded',receipt:current().evidence.operationId};
        }else{
            await assert.rejects(control(b,deposit),{code:'R3_EVIDENCE_SOURCE_INVALID'});
            first=await control(a,deposit);
            assert.equal(first.receipt.state,'recorded');
        }
        assert.equal((await view()).progress.evidenceReady,true);
        let firstDecision;
        if(choosing){
            assert.equal(f.core.store.work(bWork.id).status,'running');
            assert.deepEqual(counts(),before);
            finishB();
            await until(()=>current().evidence.choice?.choice==='rest',()=>current().progress.state);
            firstDecision={id:current().evidence.choice.work};
            const completedB=f.core.store.work(bWork.id);
            assert.equal(completedB.status,'completed');
            assert((await call(a,'messages')).messages.some(m=>m.id===completedB.reply_message_id && m.content==='Independent B completed.'));
        }
        await rebuild();
        if(gateway){
            await f.core.commitments.finalSourceOpening;
            await gateway.restart();
            assert.deepEqual(await sourceCommand('finalize',gateway.dir+'/writer',sourceHash),{state:'final',hash:sourceHash});
            assert.equal(current().evidence.operationId,first.receipt);
        }else if(producer)assert.deepEqual(receive(),first);
        else{
            assert.deepEqual(await control(a,deposit),first);
            await assert.rejects(control(a,{...deposit,operationId:randomUUID()}),{code:'R3_EVIDENCE_SCOPE_CHANGED'});
        }
        assert.equal((await view()).progress.evidenceReady,true);
        assert.deepEqual(current().progress.hold,beforeHold);
        assert.equal(current().progress.due,null);
        const rested=choosing?{...before,work:before.work+1,model:before.model+1}:before;
        assert.deepEqual(counts(),rested);
        const selection={owner:'nobao',id:request.operationId,version:1,grant:request.operationId,
            receipt:producer||gateway?first.receipt:deposit.operationId,review:beforeHold.checks.at(-1).review};
        const reserve=options=>f.core.commitments.reserveReadyEvidence(options);
        const bind=options=>f.core.commitments.bindReadyEvidenceChoice(options);
        if(choosing){
            assert.throws(()=>bind({...selection,review:randomUUID()}),{code:'R3_EVIDENCE_NOT_READY'});
            assert.throws(()=>reserve(selection),{code:'R3_EVIDENCE_CHOICE_REQUIRED'});
            const selected=bind(selection);
            assert.match(selected.key,/^[a-f0-9]{64}$/);
            assert.equal(current().progress.due,null);
            await rebuild();
            assert.deepEqual(bind(selection),selected);
            assert.equal((await view()).progress.evidenceReady,true);
            assert.deepEqual(counts(),rested);
            const choose=()=>f.core.commitments.beginReadyEvidenceChoice(selection);
            assert.throws(choose,{code:'R3_EVIDENCE_CHOICE_NO_OPPORTUNITY'});
            const extensionMinutes=mode==='choice-short-extend'?1:['choice-extend','choice-deadline','choice-expiry-race','choice-cutoff','choice-extend-revoke','choice-legacy-extend'].includes(mode)?120:mode==='choice-over-limit'?121:null;
            const laterReplies=['New interaction completed.',JSON.stringify({choice:'continue',...(extensionMinutes&&{extendMinutes:extensionMinutes})}),read,'源记录与补充资料一致，核实两人 [E1] [E0]',
                JSON.stringify({decision:'pass',reason:'已分别复核两份原件',issue:'none',basis:['E1','E0']})];
            let finishReview, reviewerStarted=false;
            const actualNow=Date.now;
            function clock(value){Date.now=()=>value;}
            t.after(()=>{Date.now=actualNow;});
            const controlled=['choice-revoke','choice-expiry-race','choice-cutoff','choice-extend-revoke','choice-extend'].includes(mode);
            if(controlled){
                const gate=new Promise(resolve=>{finishReview=resolve;});
                t.after(finishReview);
                provider.setReply(async(_body,res)=>{
                    const content=laterReplies.shift();
                    if(laterReplies.length===(mode==='choice-expiry-race'?3:0)){reviewerStarted=true;await gate;}
                    res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
                });
            }else scripted(provider,laterReplies);
            let laterWork;
            const clockPath=mode.startsWith('choice-clock') && mode!=='choice-clock-owner';
            const nextAt=current().evidence.choice.nextAt;
            if(mode.startsWith('choice-clock'))assert(Number.isSafeInteger(nextAt) && nextAt<request.native.until);
            if(clockPath){
                if(mode==='choice-clock-rest')scripted(provider,['{"choice":"rest"}']);
                else scripted(provider,laterReplies.slice(1));
                if(mode==='choice-clock-expired')clock(request.native.until);
                else {
                    const offset=nextAt-actualNow();
                    Date.now=()=>actualNow()+offset;
                }
                await rebuild();
                if(mode==='choice-clock-expired'){
                    await delay(250);
                    assert.deepEqual(counts(),rested);
                    assert.equal(current().evidence.choice.round,1);
                    assert.equal(current().progress.due,null);
                    return;
                }
                if(mode==='choice-clock-rest'){
                    await until(()=>current().evidence.choice.round===2,()=>current().progress.state);
                    assert.equal(current().evidence.choice.choice,'rest');
                    assert.equal(current().evidence.choice.nextAt,undefined);
                    assert.equal(current().progress.due,null);
                    await rebuild();
                    await delay(150);
                    assert.deepEqual(counts(),{...before,work:before.work+2,model:before.model+2});
                    return;
                }
            }else laterWork=await call(a,'send',{requestId:randomUUID(),text:'Another ordinary task after our break.'});
            if(['choice-over-limit','choice-deadline','choice-legacy-extend'].includes(mode)){
                await until(()=>current().evidence.choice?.choice==='invalid',()=>current().progress.state);
                assert.equal(current().progress.selfExtension,undefined);
                assert.equal(current().progress.due,null);
                assert.deepEqual(counts(),{...before,work:before.work+2,model:before.model+3});
                return;
            }
            if(mode==='choice-expiry-race'){
                await until(()=>reviewerStarted,()=>current().progress.state);
                const chooserId=current().progress.pending.work;
                assert.equal(f.core.store.work(chooserId).status,'running');
                clock(request.native.until);
                finishReview();
                await until(()=>!['running','queued'].includes(f.core.store.work(chooserId).status),()=>f.core.store.work(chooserId).status);
                await until(()=>current().progress.due===null,()=>current().progress.state);
                assert.equal(current().progress.selfExtension,undefined);
                assert.deepEqual(counts(),{...before,work:before.work+2,model:before.model+3});
                assert.throws(choose,{code:'R3_EVIDENCE_NOT_READY'});
                Date.now=actualNow;
                return;
            }
            await until(()=>current().evidence.choice?.choice==='continue',()=>current().progress.state);
            if(mode==='choice-extend'){
                assert.equal(current().progress.policy.until,request.native.until);
                assert.equal(current().progress.selfExtension.until,request.native.until+7200000);
                assert.equal((await view()).progress.selfExtended,true);
            }
            if(mode==='choice-short-extend'){
                const p=current().progress,extension=p.selfExtension;
                assert.equal(p.grant,request.operationId);
                assert.equal(p.policy.until,request.native.until);
                assert.equal(extension.from,request.native.until);
                assert.equal(extension.until,request.native.until+60000);
                assert.equal(extension.grant,request.operationId);
                assert.throws(choose,{code:'R3_EVIDENCE_NOT_READY'});
                assert.equal(current().progress.selfExtension.until,extension.until);
            }
            assert.notEqual(current().evidence.choice.work,firstDecision.id);
            if(laterWork)assert.equal(f.core.store.work(laterWork.id).status,'completed');
            if(controlled){
                await until(()=>reviewerStarted,()=>current().progress.state);
                const reviewId=current().progress.pending.work;
                assert.equal(f.core.store.work(reviewId).status,'running');
                if(mode==='choice-extend'){
                    clock(request.native.until+1);
                    finishReview();
                }else{
                    if(mode==='choice-cutoff')clock(request.native.until+7200000);
                    else await change('revoke');
                    finishReview();
                    await until(()=>!['running','queued'].includes(f.core.store.work(reviewId).status),
                        ()=>f.core.store.work(reviewId).status);
                    if(mode==='choice-cutoff')await until(()=>current().progress.due===null,()=>current().progress.state);
                    assert.throws(choose,{code:'R3_EVIDENCE_NOT_READY'});
                    assert.deepEqual(counts(),{...before,work:before.work+4,model:before.model+6,read:before.read+1});
                    Date.now=actualNow;
                    await rebuild();
                    if(mode!=='choice-cutoff')assert.equal((await view()).progress,undefined);
                    assert.throws(choose,{code:'R3_EVIDENCE_NOT_READY'});
                    assert.equal(counts().replies,before.replies);
                    return;
                }
            }
            await until(()=>current().progress.last?.reply,()=>current().progress.state);
            const reply=current().progress.last.reply;
            Date.now=actualNow;
            assert((await call(a,'messages')).messages.some(m=>m.id===reply && /核实两人/.test(m.content)));
            assert.deepEqual(current().progress.last.checks.at(-1).basis,['E0','E1']);
            assert((await view()).progress.fulfilled);
            const newCalls=provider.calls.slice(before.model);
            assert.equal(newCalls.length,clockPath?5:6);
            for(const packet of [newCalls[0],newCalls[clockPath?1:2]])
                assert.doesNotMatch(JSON.stringify(packet.messages),/Synthetic corroborating document B/);
            for(const packet of newCalls.slice(clockPath?3:4))
                assert.match(JSON.stringify(packet.messages),/Synthetic corroborating document B/);
            assert.equal(newCalls.at(-1).model,'review-model');
            assert.notEqual(newCalls.at(-2).model,newCalls.at(-1).model);
            if(mode==='choice-clock-owner')clock(nextAt);
            await rebuild();
            assert.throws(choose,{code:'R3_EVIDENCE_NOT_READY'});
            assert.equal(current().progress.due,null);
            if(mode==='choice-extend'){
                assert.equal(current().progress.selfExtension.until,request.native.until+7200000);
                assert((await view()).progress.fulfilled);
            }
            assert.deepEqual(counts(),{...before,work:before.work+4,model:before.model+(clockPath?5:6),
                read:before.read+1,replies:before.replies+1});
            return;
        }
        assert.throws(()=>bind(selection),{code:'R3_EVIDENCE_CHOICE_NOT_GRANTED'});
        assert.throws(()=>reserve({...selection,review:randomUUID()}),{code:'R3_EVIDENCE_NOT_READY'});
        assert.deepEqual(reserve(selection),{id:selection.id,version:1,grant:selection.grant,
            receipt:selection.receipt,review:selection.review});
        assert.equal((await view()).progress.evidenceReady,undefined);
        await rebuild();
        assert.throws(()=>reserve(selection),{code:'R3_EVIDENCE_NOT_READY'});
        assert.equal(current().progress.due,null);
        assert.deepEqual(current().progress.hold,beforeHold);
        assert.deepEqual(counts(),before);
    });

    for(const outcome of ['stale','revoked'])test('R3 early deposit stops being ready when '+outcome,async t=>{
        const {a,request,control,current,counts,view,provider,rebuild,send,turns,f,change}=await sample(t,'deposit');
        scripted(provider,['Stored a separate document.']);
        const messageId=await send(a,'Separate synthetic document confirms 3 attendees.');
        const [read,draft]=turns('Alpha');
        let release;
        const held=new Promise(resolve=>{release=resolve;});
        t.after(release);
        let n=0;
        provider.setReply(async (_body,res)=>{
            const next=n++;
            if(next===2)await held;
            const content=[read,draft,JSON.stringify({decision:'wait',reason:'missing coverage',issue:'coverage',basis:['E1']})][next];
            res.end(JSON.stringify({choices:[{finish_reason:'stop',message:{role:'assistant',content}}]}));
        });
        await control(a,request);
        await until(()=>n===3,()=>String(n));
        const deposit={kind:'depositEvidence',id:request.operationId,operationId:randomUUID(),expected:1,messageId};
        assert.equal((await control(a,deposit)).receipt.state,'recorded');
        assert.equal((await view()).progress.evidenceReady,undefined);
        release();
        await until(()=>current().progress.state==='needsEvidence',()=>current().progress.state);
        assert.equal((await view()).progress.evidenceReady,true);
        await rebuild();
        assert.equal((await view()).progress.evidenceReady,true);
        const selection={owner:'nobao',id:request.operationId,version:1,grant:request.operationId,
            receipt:deposit.operationId,review:current().progress.hold.checks.at(-1).review};
        const before=counts();
        if(outcome==='stale'){
            f.core.store.applyMessageMutation(a.key,messageId,{revision:1,delete:false,text:'Changed after deposit.'});
            assert.equal((await view()).progress.evidenceReady,undefined);
            assert.throws(()=>f.core.commitments.reserveReadyEvidence(selection),{code:'R3_EVIDENCE_SOURCE_INVALID'});
        }else{
            await change('revoke');
            assert.equal((await view()).progress,undefined);
            assert.throws(()=>f.core.commitments.reserveReadyEvidence(selection),{code:'R3_EVIDENCE_NOT_READY'});
        }
        assert.deepEqual(counts(),before);
    });

    test('R3 delivery: unfinished pause/resume, later hint and new intent on same project',async t=>{
        const {f,a,b,request,control,change,current,view,send,turns,provider}=await sample(t,'unfinished');
        await control(a,request);
        await change('pause');
        assert(!current().progress.last);
        assert(!(await view()).progress.fulfilled);
        await change('resume',2);
        await until(()=>current().progress.last,()=>current().progress.state);
        assert((await view()).progress.fulfilled);
        assert.equal(current().progress.delivery.intent,1);
        assert.equal(current().progress.delivery.version,3);
        const first=current().progress.last.work;
        const engine=f.core.commitments.progress;
        const legacy=current();
        delete legacy.progress.delivery;
        assert.equal(engine.fulfillment(legacy),'fulfilled');
        for(const key of ['pending','hold','unresolved']){
            const clone=current();
            clone.progress[key]={work:first};
            assert.equal(engine.fulfillment(clone),'pending');
        }
        const noFacts=current();
        delete noFacts.progress.last;
        delete noFacts.progress.delivery;
        assert.equal(engine.fulfillment(noFacts),undefined);
        f.core.commitments.progress.hint(request.operationId);
        scripted(provider,['已读状态。','收到新提议。',...turns('Alpha')]);
        await send(b,'你还在负责哪些事？');
        const context=JSON.stringify(provider.calls.at(-1).messages);
        assert.match(context,/共 0 条，已履行 1 条/);
        assert.match(context,/本版一次性委托已履行/);
        const messageId=await send(a,'对这份资料另作一次只读复查，交回这里。');
        await control(a,{kind:'revise',operationId:randomUUID(),id:request.operationId,expected:3,messageId,native:request.native});
        assert(!(await view()).progress.fulfilled);
        await until(()=>current().progress.last,()=>current().progress.state);
        assert((await view()).progress.fulfilled);
        assert.notEqual(current().progress.last.work,first);
        assert.equal(current().progress.delivery.intent,4);
        assert.equal(current().priorDeliveries[0].ref.workId,first);
    });

    test('R3 delivery: interruption before publish requires live authority, never a second reviewer',async t=>{
        const {f,a,request,control,current,rebuild,counts,evidence}=await sample(t,'before');
        t.mock.method(f.core.store,'publishResult',()=>{throw Object.assign(Error('before commit'),{code:'BEFORE'});});
        await control(a,request);
        await until(()=>current().progress.error==='BEFORE',()=>current().progress.state);
        const start=Date.now(),before=counts(),ref=current().progress.pending.delivery;
        assert.equal(before.replies,0);
        await rebuild();
        await until(()=>current().progress.last,()=>current().progress.state);
        assert.deepEqual(evidence('before',start,before,ref),{...none,replies:1});
        assert.equal(current().progress.last.checks.length,1);
        assert.equal(f.core.commitments.progress.fulfillment(current()),'fulfilled');
    });

    for(const mode of ['none','pause','revoke','revise','expiry','source','reply','material','body','foreign','digest','reviseMismatch'])
        test('R3 delivery: committed Core, lost ACK and '+mode,async t=>{
            const {f,a,revision,file,request,control,change,current,rebuild,counts,evidence,view,call,mount:fixtureMount}=await sample(t,mode);
            const core=f.core.store,publish=core.publishResult.bind(core);
            let committed;
            t.mock.method(core,'publishResult',(...args)=>{
                committed=publish(...args);
                throw Object.assign(Error('dropped after commit'),{code:'LOST_ACK'});
            });
            await control(a,request);
            await until(()=>current().progress.error==='LOST_ACK',()=>current().progress.state);
            const start=Date.now(),before=counts();
            assert.equal(before.replies,1);
            assert.equal(current().progress.pending.delivery.workId,committed.workId);
            if(mode==='pause'||mode==='revoke')await change(mode);
            if(mode==='revise')await change('revise',1,{messageId:revision});
            if(mode==='material')await fs.writeFile(file,'Beta');
            if(mode==='reply'||mode==='source'){
                const id=mode==='reply'?committed.replyId:request.messageId;
                core.mutateMessage(a.key,'desktop:'+randomUUID(),randomUUID(),id,{delete:true,revision:1});
                assert(!(await call(a,'messages')).messages.some(m=>m.id===id));
            }
            if(mode==='expiry'){
                await f.stopCore();
                await delay(Math.max(1,request.native.until-Date.now()+15));
            }
            const altered=['digest','foreign','reviseMismatch'].includes(mode);
            if(altered){
                const original=core.commandReceipt.bind(core);
                // Contradict the lookup only; never rewrite the original receipt.
                const mock=mode==='foreign'?t.mock.method(f.core.commitments.store,'prior',
                    ((prior)=>id=>id===request.operationId?{...prior(id),storageId:'wrong-store'}:prior(id))(f.core.commitments.store.prior.bind(f.core.commitments.store))):
                    t.mock.method(core,'commandReceipt',(principal,key)=>{
                        const entry=original(principal,key);
                        return key.startsWith('deliver_')?{...entry,request_hash:'wrong'}:entry;
                    });
                if(mode==='reviseMismatch')await change('revise',1,{messageId:revision});
                else await change('pause');
                const held=current();
                assert(mode==='reviseMismatch' ? held.priorDeliveryPending && !held.priorDeliveries[0].reply :
                    held.progress.deliveryPending && held.progress.pending && !held.progress.last);
                mock.mock.restore();
            }
            if(mode==='body'){
                await f.restart();
                const missing=t.mock.method(f.core.store,'privateOutput',()=>{throw Error('body unavailable');});
                fixtureMount();
                assert.equal(missing.mock.callCount(),0);
            }else await rebuild();
            await delay(1800);
            const item=current(),revised=mode.startsWith('revise');
            assert.equal(item.state,mode==='revoke'?'revoked':mode==='pause'||mode==='foreign'||mode==='digest'?'paused':'accepted');
            const last=revised?item.priorDeliveries[0]:item.progress.last;
            assert.equal(last.reply,committed.replyId);
            assert.equal(last.at,committed.at);
            if(revised){
                assert.equal(last.ref.intent,1);
                assert(!item.progress);
                assert.equal((await view()).intentVersion,2);
            }else {
                assert(!item.progress.pending);
                assert.equal(f.core.commitments.progress.fulfillment(item),'fulfilled');
                if(mode==='reply')assert(!(await view()).progress.last);
                if(mode==='source'||mode==='revoke')assert(!(await view()).progress);
            }
            assert.deepEqual(evidence('lost-'+mode,start,before,committed),none);
        });
};

for(const days of [1,24,25,30])test('R3 timer: '+days+' days, segment and recovery',t=>{
    const day=86400000,max=2147483647;
    let now=Date.now(),due=now+days*day,dispatched=0;
    t.mock.method(Date,'now',()=>now);
    const engine=new Progress({core:{runner:{}},store:{db:{prepare:sql=>({
        get:()=>({t:due}),all:time=>sql.includes('due<=')&&time>=due?[{body:'{}'}]:[]
    })}}});
    engine.advance=()=>{dispatched++;due=null;};
    engine.schedule();
    const first=engine.timer._idleTimeout;
    clearTimeout(engine.timer);
    assert.equal(first,Math.min(max,days*day));
    if(days>=25){
        now+=max;
        engine.tick();
        assert.equal(dispatched,0);
        assert.equal(engine.timer._idleTimeout,days*day-max);
        clearTimeout(engine.timer);
        engine.schedule();
        assert.equal(engine.timer._idleTimeout,due-now);
        clearTimeout(engine.timer);
    }
    now=due;engine.tick();
    assert.equal(dispatched,1);
    engine.drain();
    t.diagnostic(JSON.stringify({days,first,clock:'controlled'}));
});
