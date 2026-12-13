'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { BOX, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');
const listen = async server => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return 'http://127.0.0.1:' + server.address().port;
};
const close = server => new Promise(r => { server.closeAllConnections();server.close(r); });

test('JSO intake enters only the fixed native Kaka Work; receipt, reauthorization and isolated Board UX', {skip:!process.env.JSO_TEST_ROOT}, async t => {
    const jsoRoot = process.env.JSO_TEST_ROOT;
    assert.ok(jsoRoot, 'JSO_TEST_ROOT must point at the JSO branch under test');
    const file = name => pathToFileURL(join(jsoRoot, name)).href;
    const { publicFixture } = await import(file('tests/support/public-board-fixture.mjs'));
    const { createStudioCoordinationRuntime, createStudioCoordinationCoreClient } = await import(file('src/studio-coordination-submit.mjs'));
    const { createHttpApp } = await import(file('src/http-app.mjs'));
    const { createSchedulingV2Application } = await import(file('src/server.mjs'));
    const { createTrustedPrincipal } = await import(file('src/authorization-v2.mjs'));
    const fixture = await publicFixture();
    t.after(() => fixture.close());
    const store = fixture.server.store;
    const revisions = () => store.db.prepare('SELECT * FROM revision_counters').get();
    const baseline = revisions();
    let app;
    const board = createServer((req,res)=>app(req,res));
    const origin = await listen(board);
    t.after(()=>close(board));
    const provider = await localProvider(t);
    const { chat, events } = host(provider);
    const dir = await mkdtemp(join(tmpdir(),'studio-b-test-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const manager = require(BOX + '/modules/agentManager');
    await writeFile(join(dir,'Kaka.txt'),'Synthetic Kaka for coordination acceptance.');
    manager.setAgentDir(dir);
    manager.agentMap.set('Kaka','Kaka.txt');
    const { localTopicKey } = require(BOX + '/core/localWorkspace');
    const owner = 'test-kaka', topicId = localTopicKey('agent',owner,'studio-coordination');
    const key = 'X'.repeat(43), callbackKey = 'Y'.repeat(43);
    const f = await coreFixture(t, chat, { agentManager:manager, studioCoordination:{
        topicId, owner, key, callbackKey, callback:origin+'/internal/studio-coordination/authorize'
    } });
    const config = { name:'Kaka', model:'synthetic', systemPrompt:'{{agent:Kaka}}' };
    await f.core.local.defineAgent(owner,{version:0,config},()=>{});
    await f.define({ownerId:owner,topicId:'studio-coordination',name:'JSO 事务协调',config});
    const privateTopic=await f.define({ownerId:owner,topicId:'private',name:'private',config});
    const express = require(BOX+'/node_modules/express');
    const router=express().use('/internal/core/studio-coordination',f.core.studioCoordination.router());
    const server=createServer(router);
    const coreOrigin=await listen(server);
    t.after(()=>close(server));
    const core=createStudioCoordinationCoreClient({origin:coreOrigin,credential:key,storageId:f.core.store.storageId});
    const now=Date.parse('2026-10-12T07:00:00+08:00');
    const orderId=store.db.prepare("SELECT id FROM requests_v2 WHERE request_lifecycle='open' LIMIT 1").get().id;
    let submits=0,loseResponse=false,mapped=true;
    let dbName=join(dir,'studio.sqlite'),enableDecisions=false;
    const ownerUser=createTrustedPrincipal({subjectId:'Jenn',role:'administrator',resourceIds:['Jenn']}).principal;
    const scheduling=createSchedulingV2Application({store,authenticate:req=>req.headers.authorization==='Bearer fixture-owner'?ownerUser:null,
        clock:()=>new Date(now)});
    const buildRuntime=()=>createStudioCoordinationRuntime({filename:dbName,origin,orderDb:store.db,authorityKey:callbackKey,
        core:{submit:async id=>{submits++;const r=await core.submit(id);if(loseResponse)throw Error('lost response');return r;},receipt:id=>core.receipt(id),review:id=>core.review(id)},
        allowLoopback:true,clock:()=>now,enableDecisions,mayUseOrder:(subject,id)=>subject==='c-colleague'||mapped&&subject==='alice'&&id===orderId});
    let runtime=buildRuntime();
    t.after(()=>runtime.close());
    const updateApp=()=>{app=createHttpApp({store,scheduling,publicBoardEnabled:true,studioCoordinationEnabled:true,studioCoordinationRuntime:runtime,studioClock:()=>now});};
    updateApp();
    const url='/api/v3/studio-coordination/';
    const call=async(path,body,cookie,from=origin)=>{
        const res=await fetch(origin+url+path,{headers:{...(cookie&&{cookie}),...(body&&{origin:from,'content-type':'application/json'})},
            ...(body&&{method:'POST',body:JSON.stringify(body)})});
        return {status:res.status,body:await res.json(),cookie:res.headers.get('set-cookie')?.split(';')[0]};
    };
    const applicant=(subject,label)=>runtime.issueVerifiedInvite({subject,label});
    const a=applicant('alice','同事甲'),b=applicant('bob','同事乙');
    const alice=(await call('redeem',{code:a})).cookie;
    const bob=(await call('redeem',{code:b})).cookie;
    assert.ok(alice&&bob);
    assert.equal((await call('redeem',{code:a})).status,401);
    assert.equal((await call('colleague')).body.verified,false);
    assert.equal((await call('colleague',null,alice)).body.label,'同事甲');
    const request=(extra={})=>({requestId:randomUUID(),confirmed:true,kind:'insert',orderId:null,date:'2026-10-12',
        startsAt:'2026-10-12T02:00:00.000Z',duration:30,urgency:'normal',reason:'合成拍摄协调用例',...extra});
    const first=request();
    assert.equal((await call('matter',first)).status,401);
    assert.equal((await call('matter',first,alice,'https://unrelated.test')).status,403);
    assert.equal((await call('matter',{...first,confirmed:false},alice)).status,400);
    assert.equal((await call('matter',request({orderId}),bob)).status,404);
    assert.equal(submits,0);
    const direct=(action,body,headers={})=>fetch(coreOrigin+'/internal/core/studio-coordination/'+action,{
        method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json','x-vcp-core-storage-id':f.core.store.storageId,...headers},
        body:JSON.stringify(body)
    });
    assert.equal((await direct('submit',{requestId:first.requestId,topicId:privateTopic.key})).status,400);
    assert.equal((await direct('receipt',{requestId:first.requestId},{origin})).status,404);
    assert.equal((await direct('receipt',{requestId:first.requestId},{authorization:'Bearer wrong'})).status,404);
    assert.equal((await direct('receipt',{requestId:first.requestId},{'x-vcp-core-storage-id':'wrong'})).status,409);

    let held;
    provider.setReply((_body,res)=>{
        const reply=()=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'PRIVATE_KAKA_ADVICE'},finish_reason:'stop'}]}));
        if(provider.calls.length===1)held=reply;else reply();
    });
    loseResponse=true;
    const [r1,r2]=await Promise.all([call('matter',first,alice),call('matter',first,alice)]);
    assert.equal(r1.status,202);assert.equal(r2.status,202);
    assert.equal(submits,1);
    await wait(()=>held,'native Provider reached');
    assert.equal((await call('matter?id='+first.requestId,null,bob)).status,404);
    assert.equal((await call('matter',{...first,reason:'changed after consent'},alice)).status,409);
    const denied=request({kind:'move',orderId});
    assert.equal((await call('matter',denied,alice)).status,202);
    mapped=false; // valid at admission but no longer valid by the time execution starts
    held();held=null;
    const row=rid=>f.core.store.db.prepare('SELECT * FROM works WHERE request_id=?').get(rid);
    await wait(()=>row(first.requestId)?.status==='completed','formal Kaka completion');
    await wait(()=>row(denied.requestId)?.status==='failed','execution-time scope revoked');
    assert.equal(provider.calls.length,1);
    assert.equal(row(first.requestId).conversation_id,topicId);
    assert.equal(f.core.store.db.prepare('SELECT count(*) AS n FROM works WHERE request_id=?').get(first.requestId).n,1);
    assert.doesNotMatch(JSON.stringify(events),/PRIVATE_KAKA_ADVICE/);
    const packet=provider.calls[0];
    assert.match(JSON.stringify(packet),/Synthetic Kaka|合成拍摄协调用例/);
    assert.match(JSON.stringify(packet),/latestAuthorizedStudioFacts/);
    assert.equal(packet.tools,undefined);
    assert.equal(f.core.store.db.prepare('SELECT count(*) AS n FROM works WHERE conversation_id=?').get(privateTopic.key).n,0);
    const original=await call('matter?id='+first.requestId,null,alice);
    assert.deepEqual(original.body,{ok:true,id:first.requestId,state:'analyzed'});
    assert.doesNotMatch(JSON.stringify(original.body),/PRIVATE_KAKA_ADVICE|Kaka|topic/i);
    assert.deepEqual(await core.review(first.requestId),{state:'completed',advice:'PRIVATE_KAKA_ADVICE'});
    assert.deepEqual(await core.receipt(first.requestId),{state:'completed'});
    // Restart the intake service using the same JSO ledger; no retry, receipt survives.
    runtime.close();runtime=buildRuntime();updateApp();
    assert.equal((await call('matter',first,alice)).body.state,'analyzed');
    assert.equal(submits,2);
    assert.ok(runtime.revoke('alice'));
    assert.equal((await call('matter?id='+first.requestId,null,alice)).status,401);
    assert.deepEqual(revisions(),baseline);

    if(process.env.JSO_PLAYWRIGHT_MODULE){
        const { chromium } = await import(pathToFileURL(process.env.JSO_PLAYWRIGHT_MODULE).href);
        const browser=await chromium.launch({headless:true,executablePath:process.env.CHROME_BIN||'/usr/bin/google-chrome',args:['--no-sandbox']});
        try{
            for(const [name,viewport] of Object.entries({mobile:{width:394,height:734},desktop:{width:1920,height:1080}})){
                const ctx=await browser.newContext({viewport});
                const page=await ctx.newPage(), errors=[];
                page.on('pageerror',error=>errors.push(error.message));
                const invite=applicant(name,'同事'+name);
                await page.goto(origin+'/board');
                if(name==='desktop'){
                    await page.getByRole('textbox',{name:'问看板娘'}).fill('2026-10-12 下午能插 35 分钟吗？');
                    await page.getByRole('button',{name:'查询',exact:true}).click();
                    await page.locator('.studio-options button').first().click();
                    await page.getByRole('button',{name:'用这个时段申请'}).click();
                    assert.match(await page.getByLabel('希望开始（北京时间）').inputValue(),/^2026-10-12T/);
                    assert.equal(await page.getByLabel('需要几分钟').inputValue(),'35');
                }else{
                    await page.getByRole('button',{name:'申请插单或改期'}).click();
                    await page.getByLabel('希望开始（北京时间）').fill('2026-10-12T12:00');
                    await page.getByLabel('需要几分钟').fill('35');
                }
                await page.getByLabel('优先程度').selectOption('urgent');
                await page.getByLabel('为什么需要调整').fill('补拍主图');
                const before=submits;
                await page.getByRole('button',{name:'核对申请'}).click();
                await page.getByLabel('同事验证码').fill(invite);
                await page.getByRole('button',{name:'验证身份'}).click();
                assert.equal(submits,before);
                assert.match(await page.locator('.studio-summary').textContent(),/紧急.*补拍主图/);
                await page.getByRole('button',{name:'确认提交协调'}).click();
                await page.locator('.studio-handoff-status').filter({hasText:/排期未变更/}).waitFor();
                assert.equal(submits,before+1);
                await page.reload();
                await page.getByRole('button',{name:'查这笔申请的回执'}).click();
                await page.locator('.studio-handoff-status').filter({hasText:/排期未变更/}).waitFor();
                assert.equal(submits,before+1);
                await page.getByRole('button',{name:'申请插单或改期'}).click();
                await page.getByLabel('希望开始（北京时间）').fill('2026-10-12T14:00');
                await page.getByLabel('需要几分钟').fill('20');
                await page.getByLabel('为什么需要调整').fill('同一个人第二次申请，不重验身份');
                await page.getByRole('button',{name:'核对申请'}).click();
                await page.getByRole('button',{name:'确认提交协调'}).waitFor();
                assert.equal(await page.getByLabel('同事验证码').isVisible(),false);
                assert.equal(submits,before+1);
                assert.deepEqual(errors,[]);
                assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
                await ctx.close();
            }
        }finally{await browser.close();}
        assert.deepEqual(revisions(),baseline);
    }

    // Same real provider->Core Work path feeds the owner review; JSO remains the only writer.
    enableDecisions=true;runtime.close();runtime=buildRuntime();updateApp();
    const cc=(await call('redeem',{code:applicant('c-colleague','同事 C')})).cookie;
    const {task_id:taskId,id:scheduleId} = store.db.prepare(`SELECT t.task_id,s.id FROM schedule_items s
        JOIN schedule_item_tasks t ON t.schedule_item_id=s.id WHERE s.schedule_status='confirmed' LIMIT 1`).get();
    const requestC=request({kind:'move',orderId:taskId,date:'2026-10-13',startsAt:'2026-10-13T02:30:00.000Z'});
    assert.equal((await call('matter',requestC,cc)).status,202);
    await wait(()=>row(requestC.requestId)?.status==='completed','native C advice');
    async function ownerCall(action,payload) {
        const res=await fetch(origin+'/api/v3/business/studio-coordination/'+action+'/'+requestC.requestId,{
            headers:{authorization:'Bearer fixture-owner',...(payload&&{origin,'content-type':'application/json'})},
            ...(payload&&{method:'POST',body:JSON.stringify(payload)})});
        return {status:res.status,data:await res.json()};
    }
    assert.equal((await ownerCall('review')).data.advice,'PRIVATE_KAKA_ADVICE');
    const candidate=await ownerCall('preview',{orderId:taskId,startsAt:requestC.startsAt});
    assert.equal(candidate.status,200,JSON.stringify(candidate));
    assert.deepEqual(revisions(),baseline);
    const finalized=await ownerCall('confirm',{version:candidate.data.preview.version,confirmed:true});
    assert.equal(finalized.data.state,'applied',JSON.stringify(finalized));
    assert.equal(revisions().schedule_revision,baseline.schedule_revision+1);
    assert.equal(store.db.prepare('SELECT planned_start FROM schedule_items WHERE id=?').get(scheduleId).planned_start,requestC.startsAt);
    const result=await call('matter?id='+requestC.requestId,null,cc);
    assert.equal(result.body.decision.start,requestC.startsAt);
    assert.doesNotMatch(JSON.stringify(result.body),/PRIVATE_KAKA_ADVICE/);
});

test('closed coordination classifies one non-stream response and archives only complete advice', async t => {
    const stop = content => ({ finish_reason:'stop',message:{ role:'assistant',content } });
    const cases = [
        { name:'complete text', choice:stop('Available until 14:50.'), advice:'Available until 14:50.' },
        { name:'compatible text parts', prior:'UPSTREAM_INCOMPLETE', choice:stop([{type:'text',text:'Available '},{type:'text',text:'until 14:50.'}]), advice:'Available until 14:50.' },
        { name:'reasoning only', choice:{ ...stop(null), message:{role:'assistant',content:null,reasoning_content:'Private fixture reasoning'} }, error:'UPSTREAM_NONSTREAM_REASONING_ONLY' },
        { name:'truncated', choice:{ ...stop('partial advice'), finish_reason:'length' }, error:'UPSTREAM_NONSTREAM_TRUNCATED' },
        { name:'native truncation despite gateway stop', choice:{ ...stop('partial advice'), native_finish_reason:'length' }, error:'UPSTREAM_NONSTREAM_TRUNCATED' },
        { name:'empty text', choice:stop(' \n '), error:'UPSTREAM_NONSTREAM_EMPTY_CONTENT' },
        { name:'unrecognized finish reason', choice:{ ...stop('partial advice'), finish_reason:null }, error:'UPSTREAM_NONSTREAM_NOT_STOPPED' },
        { name:'tool-only reply', choice:{finish_reason:'tool_calls',message:{role:'assistant',content:null,tool_calls:[
            {id:'synthetic-call',type:'function',function:{name:'FileOperator',arguments:'{}'}}
        ]}}, error:'UPSTREAM_NONSTREAM_INVALID_MESSAGE' },
        { name:'invalid JSON', raw:'{"choices": [', error:'UPSTREAM_NONSTREAM_INVALID_JSON' },
        { name:'body read interrupted', raw:'{"choices": [', truncate:true, error:'UPSTREAM_NONSTREAM_BODY_READ_FAILED' },
        { name:'unreconciled archive remains fenced', prior:'CORE_FINAL_ARCHIVE_FAILED', denied:true },
        { name:'archive staging failed', choice:stop('Complete advice.'), failArchive:'saveFinal', error:'CORE_FINAL_ARCHIVE_FAILED' },
        { name:'archive commit failed after staging', choice:stop('Complete advice.'), failArchive:'finish', error:'CORE_FINAL_ARCHIVE_FAILED', staged:true }
    ];
    for (const scenario of cases) await t.test(scenario.name, async sub => {
        const requestId=randomUUID(), owner='synthetic-kaka', key='X'.repeat(43), callbackKey='Y'.repeat(43);
        const dir=await mkdtemp(join(tmpdir(),'studio-response-'));
        sub.after(()=>rm(dir,{recursive:true,force:true}));
        const manager=require(BOX+'/modules/agentManager');
        manager.setAgentDir(dir);
        manager.agentMap.set('Kaka','Kaka.txt');
        await writeFile(join(dir,'Kaka.txt'),'Synthetic Kaka for response validation.');
        const {localTopicKey}=require(BOX+'/core/localWorkspace');
        const topicId=localTopicKey('agent',owner,'studio-coordination');
        const approvedFacts={matterId:requestId,orderId:null,planning:{requestedSlot:{feasibility:'feasible'}}};
        const callbacks=[];
        const authority=createServer(async(req,res)=>{
            const chunks=[];
            for await(const chunk of req)chunks.push(chunk);
            const original=JSON.parse(Buffer.concat(chunks)).requestId;
            callbacks.push({ requestId:original, authorization:req.headers.authorization });
            res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({allowed:true,facts:approvedFacts}));
        });
        const origin=await listen(authority);
        sub.after(()=>close(authority));
        const provider=await localProvider(sub);
        provider.setReply((_body,res)=>{
            const body=scenario.raw??JSON.stringify({choices:[scenario.choice]});
            if (scenario.truncate) {
                res.writeHead(200,{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)+64});
                res.write(body,()=>res.socket.destroy());
                return;
            }
            res.writeHead(200,{'Content-Type':'application/json'}).end(body);
        });
        const {chat,events}=host(provider);
        const {core}=await coreFixture(sub,chat,{agentManager:manager,studioCoordination:{
            topicId,owner,key,callbackKey,callback:origin+'/internal/studio-coordination/authorize'
        }});
        const config={name:'Kaka',model:'synthetic-provider',systemPrompt:'{{agent:Kaka}}',maxOutputTokens:80_000};
        await core.local.defineAgent(owner,{version:0,config},()=>{});
        await core.local.define(topicId,{ownerType:'agent',ownerId:owner,topicId:'studio-coordination',name:'Studio',config},()=>true);
        let previous;
        if(scenario.prior){
            const topic=core.studioCoordination.topic();
            const frozen=await core.prepareAdmissionConfiguration(topic);
            const {workId}=core.store.admit(topic,topic.actor.principal,randomUUID(),{text:'Earlier synthetic matter'},
                ()=>({config:frozen.config}));
            core.store.db.prepare('UPDATE works SET dispatched=1 WHERE id=?').run(workId);
            core.store.review(workId,scenario.prior);
            previous=core.store.work(workId);
            const { describeRecovery } = require(BOX+'/core/workRecovery');
            const studio = describeRecovery(core,previous,topic.actor);
            const ordinary = describeRecovery(core,previous,core.local.actor);
            assert.equal(studio.blocksSubmission, Boolean(scenario.denied));
            assert.equal(studio.requiresHuman, Boolean(scenario.denied));
            assert.equal(ordinary.blocksSubmission,true);
            assert.equal(ordinary.canRelease,false);
            assert.equal(ordinary.source,'studio');
        }
        if (scenario.failArchive) core.store[scenario.failArchive]=()=>{throw new Error('Synthetic persistence fault');};
        const observed=[];
        const unsubscribe=core.runner.observe(topicId,(event,data)=>observed.push({event,data}));
        sub.after(unsubscribe);
        const express=require(BOX+'/node_modules/express');
        const server=createServer(express().use(core.studioCoordination.router()));
        const endpoint=await listen(server);
        sub.after(()=>close(server));
        const request=async (action,includeRecovery=false)=>{
            const res=await fetch(endpoint+'/'+action,{method:'POST',
                headers:{authorization:'Bearer '+key,'content-type':'application/json','x-vcp-core-storage-id':core.store.storageId},
                body:JSON.stringify({requestId,...(includeRecovery&&{includeRecovery:true})})});
            assert.equal(res.status,action==='submit'?(scenario.denied?409:202):200);
            return res.json();
        };
        const submitted=await request('submit');
        if(scenario.denied){
            assert.equal(submitted.code,'WORK_REVIEW_REQUIRED');
            assert.equal(provider.calls.length,0);
            assert.deepEqual(core.store.work(previous.id),previous);
            return;
        }
        assert.equal(submitted.receipt.state,'queued');
        const row=()=>core.store.db.prepare('SELECT * FROM works WHERE request_id=?').get(requestId);
        await wait(()=>scenario.staged
            ? observed.some(({event})=>event==='persistence_error')
            : ['completed','review_required','failed'].includes(row()?.status),scenario.name);
        const work=row();
        assert.equal(provider.calls.length,1);
        assert.deepEqual(callbacks,[{requestId,authorization:'Bearer '+callbackKey},{requestId,authorization:'Bearer '+callbackKey}]);
        assert.equal(provider.calls[0].max_tokens,1000);
        assert.deepEqual(JSON.parse(provider.calls[0].messages[1].content),{latestAuthorizedStudioFacts:approvedFacts});
        assert.equal(provider.calls[0].messages.length,3);
        assert.equal(provider.calls[0].tools,undefined);
        assert.deepEqual(events,[]);
        assert.equal(core.store.db.prepare('SELECT count(*) n FROM works').get().n,previous?2:1);
        if(previous)assert.deepEqual(core.store.work(previous.id),previous);
        assert.equal(core.store.db.prepare('SELECT count(*) n FROM work_invocations').get().n,0);
        if (scenario.advice) {
            assert.equal(work.status,'completed');
            assert.equal(core.store.db.prepare("SELECT content FROM messages WHERE id=? AND role='assistant'").get(work.reply_message_id).content,scenario.advice);
            assert.deepEqual((await request('review')).review,{state:'completed',advice:scenario.advice});
        } else if (scenario.staged) {
            assert.equal(work.status,'running');
            assert.equal(JSON.parse(work.pending_final_json).content,'Complete advice.');
            assert.equal(observed.find(({event})=>event==='persistence_error').data.errorCode,scenario.error);
            assert.equal(work.reply_message_id,null);
        } else {
            assert.equal(work.status,'review_required');
            assert.equal(work.error_code,scenario.error);
            assert.equal(work.reply_message_id,null);
            assert.equal(work.pending_final_json,null);
            assert.deepEqual((await request('review')).review,{state:'review_required'});
            const impact = (await request('review',true)).review.recovery;
            assert.equal(impact.source,'studio');
            assert.equal(impact.blocksSubmission,scenario.error==='CORE_FINAL_ARCHIVE_FAILED');
        }
        assert.equal(provider.calls.length,1);
    });
});
