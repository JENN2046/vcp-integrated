'use strict';
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { pathToFileURL } = require('node:url');
const { BOX, coreFixture, host, localProvider } = require('./coreSingleHarness.cjs');
const listen = async server => {
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    return 'http://127.0.0.1:' + server.address().port;
};
const close = server => new Promise(r => { server.closeAllConnections();server.close(r); });

async function studioContinuity(t,options={}) {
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
    const ready=store.db.prepare("SELECT id FROM requests_v2 WHERE sku='HIDDEN-PENDING'").get().id;
    if(options.insert){
        const r=revisions();
        await fixture.ok('/api/v3/business/requests/'+ready+'/duration',{operationId:'SYNTHETIC-READY-R2',
            requestId:ready,expectedScheduleRevision:r.schedule_revision,expectedProjectionRevision:r.projection_revision,durationMinutes:25});
    }
    const baseline = revisions();
    let app;
    const board = createServer((req,res)=>{
        if (options.loseHTTP && req.url.includes('/confirm/')) {
            res.end=()=>{
                if(options.disconnect)options.disconnect().finally(()=>res.destroy());
                else res.destroy();
                return res;
            };
        }
        return app(req,res);
    });
    const origin = await listen(board);
    t.after(()=>close(board));
    const provider = await localProvider(t);
    const { chat, events, pluginManager } = host(provider);
    provider.setReply((body,res)=>{
        const checking=body.messages.some(m=>m.content.includes('recoveryEvidence'));
        const resolving=body.messages[0].content.includes('Review two independent checks');
        const resolution=body.messages[1]?.content.includes('verified')&&body.messages[1].content.includes('matches')?'REPORT':'TRACE';
        if (options.provide) return options.provide(body,res,checking);
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:resolving?(options.resolution||resolution):checking?(options.choice||'CURRENT'):'建议先核对改期时段。'},finish_reason:'stop'}]}));
    });
    const dir = await mkdtemp(join(tmpdir(),'studio-b-test-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const manager = require(BOX + '/modules/agentManager');
    await writeFile(join(dir,'Kaka.txt'),'Synthetic Kaka for coordination acceptance.');
    manager.setAgentDir(dir);
    manager.agentMap.set('Kaka','Kaka.txt');
    const { localTopicKey } = require(BOX + '/core/localWorkspace');
    const owner = 'test-kaka', topicId = localTopicKey('agent',owner,'studio-coordination');
    const key = 'X'.repeat(43), callbackKey = 'Y'.repeat(43);
    const f = await coreFixture(t, chat, { agentManager:manager,
        ...(options.mixedRecovery&&{continuity:true,delegateHighlights:true,recoveryAdvice:true}),
        studioCoordination:{
        topicId, owner, key, callbackKey, investigation:options.enabled!==false, callback:origin+'/internal/studio-coordination/authorize'
    } });
    const config = { name:'Kaka', model:options.model||'synthetic', systemPrompt:'{{agent:Kaka}}' };
    await f.core.local.defineAgent(owner,{version:0,config},()=>{});
    await f.define({ownerId:owner,topicId:'studio-coordination',name:'JSO 事务协调',config});

    const express = require(BOX+'/node_modules/express');
    const router=express();
    const bind=()=>f.core.studioCoordination.router();
    let routes=bind();
    router.use('/internal/core/studio-coordination',(req,res,next)=>routes(req,res,next));
    const server=createServer(router);
    const coreOrigin=await listen(server);
    t.after(()=>close(server));
    const core=createStudioCoordinationCoreClient({origin:coreOrigin,credential:key,storageId:f.core.store.storageId});
    const now=Date.parse('2026-10-12T07:00:00+08:00');
    const db=store.db, dbName=join(dir,'studio.sqlite');
    const admin=createTrustedPrincipal({subjectId:'Jenn',role:'administrator',resourceIds:['Jenn']}).principal;
    const different=createTrustedPrincipal({subjectId:'Other',role:'administrator',resourceIds:['Jenn']}).principal;
    const scheduling=createSchedulingV2Application({store,authenticate:req=>req.headers.authorization==='Bearer fixture-owner'&&!options.ownerRevoked?admin:
        req.headers.authorization==='Bearer different'?different:null,clock:()=>new Date(now)});
    let executions=0,reads=0,authorized=true;
    const service=scheduling.agentService;
    const agentService={...service,reschedule(args){
        executions++;
        if(options.before)throw Error('missing result before execution');
        const answer=service.reschedule(args);
        if(answer.ok&&!options.loseHTTP&&!options.normal)throw Error('lost response after JSO commit');
        return answer;
    },adoptProposal(args){
        executions++;
        const answer=service.adoptProposal(args);
        if(answer.ok)throw Error('lost insert response');
        return answer;
    },readReceipt(args){
        reads++;
        const result=service.readReceipt(args);
        if(options.corrupt&&result.ok)return {...result,receipt:{...result.receipt,commandDigest:'bad'}};
        return result;
    }};
    const make=()=>createStudioCoordinationRuntime({filename:dbName,origin,orderDb:db,authorityKey:callbackKey,
        core:{...core,investigate:async(...args)=>{
            const r=await core.investigate(...args);
            if (options.dropCheck) throw Error('lost investigation response');
            return r;
        }},
        allowLoopback:true,clock:()=>now,enableDecisions:true,enableRecovery:options.recovery!==false,
        mayUseOrder:(subject,id)=>authorized&&subject==='c-colleague'&&id===taskId});
    const {task_id:taskId,id:scheduleId} = db.prepare(`SELECT t.task_id,s.id FROM schedule_items s
        JOIN schedule_item_tasks t ON t.schedule_item_id=s.id WHERE s.schedule_status='confirmed' LIMIT 1`).get();
    let runtime=make();
    t.after(()=>runtime?.close());
    const update=()=>{app=createHttpApp({store,scheduling:{...scheduling,agentService},publicBoardEnabled:true,
        studioCoordinationEnabled:true,studioCoordinationRuntime:runtime,studioClock:()=>now});};
    update();
    const url='/api/v3/studio-coordination/';
    const call=async(path,body,cookie,from=origin)=>{
        const res=await fetch(origin+url+path,{headers:{...(cookie&&{cookie}),...(body&&{origin:from,'content-type':'application/json'})},
            ...(body&&{method:'POST',body:JSON.stringify(body)})});
        return {status:res.status,body:await res.json(),cookie:res.headers.get('set-cookie')?.split(';')[0]};
    };
    const applicant=(subject,label)=>runtime.issueVerifiedInvite({subject,label});
    const request=(extra={})=>({requestId:randomUUID(),confirmed:true,kind:'insert',orderId:null,date:'2026-10-12',
        startsAt:'2026-10-12T02:00:00.000Z',duration:30,urgency:'normal',reason:'合成拍摄协调用例',...extra});
    const direct=(action,body,headers={})=>fetch(coreOrigin+'/internal/core/studio-coordination/'+action,{
        method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json','x-vcp-core-storage-id':f.core.store.storageId,...headers},
        body:JSON.stringify(body)
    });
    const cc=(await call('redeem',{code:applicant('c-colleague','同事 C')})).cookie;
    const row=id=>f.core.store.db.prepare('SELECT * FROM works WHERE request_id=?').get(id);
    const requestC=request({kind:options.insert?'insert':'move',orderId:options.insert?null:taskId,date:'2026-10-13',startsAt:'2026-10-13T02:30:00.000Z'});
    assert.equal((await call('matter',requestC,cc)).status,202);
    for(let i=0;i<500 && !['completed','failed','review_required'].includes(row(requestC.requestId)?.status);i++)
        await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(row(requestC.requestId)?.status,'completed',row(requestC.requestId)?.error_code);

    async function ownerCall(action,payload,credential='fixture-owner') {
        const res=await fetch(origin+'/api/v3/business/studio-coordination/'+action+'/'+requestC.requestId,{
            headers:{authorization:'Bearer '+credential,...(payload&&{origin,'content-type':'application/json'})},
            ...(payload&&{method:'POST',body:JSON.stringify(payload)})});
        return {status:res.status,data:await res.json()};
    }
    const candidate=await ownerCall('preview',{orderId:options.insert?ready:taskId,startsAt:requestC.startsAt});
    assert.equal(candidate.status,200,JSON.stringify(candidate));
    assert.deepEqual(revisions(),baseline);
    const version=candidate.data.preview.version;
    const work=()=>row(requestC.requestId);
    return {fixture,f,provider,events,pluginManager,origin,db,work,version,ready,direct,ownerCall,requestC,taskId,scheduleId,
        async handoff(){
            await close(board);runtime.close();runtime=null;
            const schedule=join(dir,'schedule.sqlite');
            await writeFile(schedule,'',{flag:'wx',mode:0o600});
            db.prepare('VACUUM INTO ?').run(schedule);
            return {dir,schedule,filename:dbName,coreOrigin,key,callbackKey};
        },
        confirm:()=>ownerCall('confirm',{version,confirmed:true}),
        reconcile:()=>ownerCall('reconcile',{version}),
        colleague:()=>call('matter?id='+requestC.requestId,null,cc),
        revoke(){authorized=false;}, counters:()=>({executions,reads,revisionDelta:revisions().schedule_revision-baseline.schedule_revision,
            operations:db.prepare("SELECT count(*) n FROM schedule_reschedule_operations WHERE operation_id LIKE 'STUDIO-C-%'").get().n}),
        async restart(){runtime.close();await f.restart();routes=bind();runtime=make();update();}
    };
}
module.exports={studioContinuity};
