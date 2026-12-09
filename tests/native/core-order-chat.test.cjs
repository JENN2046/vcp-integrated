'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const {randomUUID}=require('node:crypto');
const {createServer}=require('node:http');
const {pathToFileURL}=require('node:url');
const {join}=require('node:path');
const {mkdtemp,rm,readFile}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {BOX,coreFixture,host,localProvider,wait}=require('./fixtures/coreSingleHarness.cjs');

const listen=async server=>{
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    return 'http://127.0.0.1:'+server.address().port;
};
const close=server=>new Promise(r=>{ server.closeAllConnections(); server.close(r); });
test('same Core: isolated native order Work; authority loss before dispatch never reaches Provider', async t=>{
    const provider=await localProvider(t);
    const {chat,events,pluginManager}=host(provider);
    const {listFinalContexts}=require(BOX+'/modules/finalContextStore');
    const snapshots=listFinalContexts();
    const logs=[];
    chat.config.writeDebugLog=async (...args)=>logs.push(args);
    chat.config.writeChatLog=(...args)=>logs.push(args);
    const prior=pluginManager.executeMessagePreprocessor;
    let globalReads=0;
    pluginManager.executeMessagePreprocessor=(...args)=>{globalReads++;return prior(...args);};
    const owner='order-board-owner';
    const {localTopicKey}=require(BOX+'/core/localWorkspace');
    const seedKey=localTopicKey('agent',owner,'seed');
    const dir=await mkdtemp(join(tmpdir(),'jso-order-core-test-'));
    const credential='A'.repeat(43), callbackKey='B'.repeat(43);
    const manager=require(BOX+'/modules/agentManager');
    const agentDir=join(__dirname,'../../docs/examples');
    const prompt=await readFile(join(agentDir,'JSOBoard.txt'),'utf8');
    manager.setAgentDir(agentDir);
    manager.agentMap.set('JSOBoard','JSOBoard.txt');
    let authority;
    const verify=createServer((req,res)=>authority(req,res));
    const authOrigin=await listen(verify);
    t.after(()=>close(verify));
    const f=await coreFixture(t,chat,{
        orderChat:{owner,seed:seedKey,key:credential,callback:authOrigin+'/internal/order-chat/authorize',callbackKey},
        agentManager:manager
    });
    const config={name:'JSO 看板娘',model:'synthetic',systemPrompt:'{{agent:JSOBoard}}'};
    await f.core.local.defineAgent(owner,{version:0,config},()=>{});
    await f.define({ownerId:owner,topicId:'seed',config});

    const app=require(BOX+'/node_modules/express')();
    app.use('/internal/core/order-chat',(req,res,next)=>
        f.core.orderChat ? f.core.orderChat.router()(req,res,next) : res.sendStatus(404));
    const http=createServer(app), coreOrigin=await listen(http);
    t.after(()=>close(http));
    const jsoRoot=process.env.JSO_TEST_ROOT;
    let mode='allowed', name='ORDER_LATEST_FACTS', hold, sends=0, firstCookie, secondCookie;
    const a=randomUUID(),b=randomUUID();
    let setFacts=value=>{name=value;};
    const direct=(action,payload,key=credential,override={})=>fetch(coreOrigin+'/internal/core/order-chat/'+action,{
        method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+key,'x-vcp-core-storage-id':f.core.store.storageId,...override},
        body:JSON.stringify(payload)
    });
    let send, history, receipt, revoke;
    if (jsoRoot) {
        const file=name=>pathToFileURL(join(jsoRoot,name)).href;
        const {publicFixture}=await import(file('tests/support/public-board-fixture.mjs'));
        const {createKakaBoardRuntime}=await import(file('src/kaka-board-r1a.mjs'));
        const {createHttpApp}=await import(file('src/http-app.mjs'));
        const {createOrderChatClient}=await import(file('src/order-chat-core-client.mjs'));
        const fixture=await publicFixture(),db=fixture.server.store.db;
        const order=db.prepare('SELECT id FROM requests_v2 LIMIT 1').get().id;
        setFacts=value=>db.prepare('UPDATE requests_v2 SET name=? WHERE id=?').run(value,order);
        setFacts(name);
        function handle(req,res){return authority(req,res);}
        const board=createServer(handle), site=await listen(board);
        const runtime=createKakaBoardRuntime({filename:join(dir,'access.sqlite'),origin:site,orderDb:db,allowLoopback:true,authorityKey:callbackKey,
            core:createOrderChatClient({coreOrigin,storageId:f.core.store.storageId,credential})});
        const httpApp=createHttpApp({store:fixture.server.store,publicBoardEnabled:true,kakaBoardRuntime:runtime});
        authority=(req,res)=>{
            if(mode==='offline'&&req.url.startsWith('/internal/'))return res.writeHead(503).end();
            return httpApp(req,res);
        };
        assert.equal((await fetch(site+'/api/v3/public/board')).status,200);
        t.after(async()=>{await close(board);runtime.close();fixture.close();});
        async function call(action,payload,cookie) {
            const response=await fetch(site+'/api/v3/kaka/'+action,{
                method:payload?'POST':'GET',headers:{...(cookie&&{cookie}),...(payload&&{origin:site,'content-type':'application/json'})},
                ...(payload&&{body:JSON.stringify(payload)})
            });
            return {status:response.status,data:await response.json(),cookie:response.headers.get('set-cookie')?.split(';')[0]};
        }
        firstCookie=(await call('redeem',{invite:runtime.issueVerifiedInvite({subject:'submitter-A',orderId:order})})).cookie;
        secondCookie=(await call('redeem',{invite:runtime.issueVerifiedInvite({subject:'submitter-B',orderId:order})})).cookie;
        const cookie=scope=>scope===a?firstCookie:secondCookie;
        send=(scope,requestId,text)=>call('send',{requestId,text},cookie(scope));
        history=scope=>call('history',null,cookie(scope));
        receipt=(scope,requestId)=>call('receipt/'+requestId,null,cookie(scope));
        revoke=()=>runtime.revoke({subject:'submitter-A',orderId:order});
    } else {
        authority=async(req,res)=>{
            assert.equal(req.headers.authorization,'Bearer '+callbackKey);
            const buf=[];for await(const chunk of req)buf.push(chunk);
            const input=JSON.parse(Buffer.concat(buf).toString());
            if(mode==='offline')return res.writeHead(503).end();
            if(mode==='revoked'&&input.scope===a)return res.writeHead(403).end();
            res.setHeader('content-type','application/json');
            res.end(JSON.stringify({allowed:true,...(input.requestId&&{facts:{orderName:name}})}));
        };
        send=async(scope,requestId,text)=>{
            const created=await direct('ensure',{scope}); assert.equal(created.status,200);
            const r=await direct('send',{scope,requestId,text});
            return {status:r.status,data:await r.json()};
        };
        history=async scope=>{
            const r=await direct('history',{scope});return {status:r.status,data:await r.json()};
        };
        receipt=async(scope,requestId)=>{
            const r=await direct('receipt',{scope,requestId});return {status:r.status,data:(await r.json()).receipt};
        };
        revoke=()=>{mode='revoked';};
    }
    t.after(()=>rm(dir,{recursive:true,force:true}));
    assert.equal((await direct('ensure',{scope:a},'C'.repeat(43))).status,404);
    assert.equal((await direct('ensure',{scope:a},credential,{'x-vcp-core-storage-id':'wrong'})).status,409);
    assert.equal((await direct('send',{scope:a,requestId:randomUUID(),text:'x',topicKey:seedKey})).status,400);
    provider.setReply((body,res)=>{
        sends++;
        const output=()=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'fixture reply '+sends},finish_reason:'stop'}]}));
        if(sends===1)hold=output;else output();
    });
    const first=randomUUID(), second=randomUUID(), third=randomUUID();
    const firstQuestion='ORDER_A_USER_TEXT {{VarSynthetic}}';
    assert.equal((await send(a,first,firstQuestion)).status,202);
    await wait(()=>hold,'first native Work reached provider');
    assert.equal((await send(a,second,'QUEUED A')).status,202);
    const workState=text=>f.core.store.db.prepare(
        'SELECT w.status FROM works w JOIN messages m ON w.user_message_id=m.id WHERE m.content=?').get(text)?.status;
    assert.equal(workState('QUEUED A'),'queued');
    const admin=await f.pair('desktop',['read','execute','config']);
    const adminHeaders={authorization:'Bearer '+admin.token};
    const removeOwner=()=>f.request('/core/api/personal/remove-definition',{
        headers:adminHeaders,body:{kind:'agent',id:owner,requestId:randomUUID()}
    });
    const hiddenBefore=f.core.store.db.prepare("SELECT id,deleted FROM core_topics WHERE origin_source LIKE 'order:%'").all();
    assert.equal(hiddenBefore.length,1);
    const busy=await removeOwner();
    assert.equal(busy.status,409);
    assert.equal((await busy.json()).error.code,'CORE_TOPIC_BUSY');
    assert.equal(f.core.local.ownerRecord('agent',owner).deleted,0);
    assert.deepEqual(f.core.store.db.prepare("SELECT id,deleted FROM core_topics WHERE origin_source LIKE 'order:%'").all(),hiddenBefore);
    assert.equal(workState('QUEUED A'),'queued');
    if(jsoRoot){
        assert.deepEqual((await history(b)).data.messages,[]);
        assert.equal((await receipt(b,first)).status,404);
    }
    const packet=provider.calls[0];
    assert.equal(packet.messages[0].content,prompt);
    assert.equal(packet.messages.at(-1).content,firstQuestion);
    assert.match(packet.messages.at(-2).content,/ORDER_LATEST_FACTS/);
    assert.equal(packet.tools,undefined);
    revoke();
    hold();
    await wait(()=>workState('QUEUED A')==='failed','queued authorization revoked');
    assert.equal(sends,1);
    assert.ok([401,403].includes((await history(a)).status));

    const wakeB=f.core.runner.wake.bind(f.core.runner);
    f.core.runner.wake=()=>{};
    assert.equal((await send(b,third,'ORDER B')).status,202);
    setFacts('ORDER_UPDATED_AFTER_ADMISSION');
    f.core.runner.wake=wakeB;
    wakeB();
    await wait(()=>workState('ORDER B')==='completed','same order/different user has independent authority');
    const bHistory=(await history(b)).data.messages;
    assert.deepEqual(bHistory.map(m=>m.text),['ORDER B','fixture reply 2']);
    const bReceipt=(await receipt(b,third)).data;
    assert.equal(bReceipt.state,'completed');
    assert.equal(bReceipt.text,'fixture reply 2');
    assert.match(provider.calls[1].messages.at(-2).content,/ORDER_UPDATED_AFTER_ADMISSION/);
    assert.doesNotMatch(JSON.stringify(provider.calls[1].messages),/ORDER_A_USER_TEXT|ORDER_LATEST_FACTS/);
    assert.equal(f.core.store.db.prepare("SELECT count(*) AS n FROM messages WHERE content LIKE '%ORDER_UPDATED_AFTER_ADMISSION%'").get().n,0);

    const fourth=randomUUID();
    const wake=f.core.runner.wake.bind(f.core.runner);
    f.core.runner.wake=()=>{};
    assert.equal((await send(b,fourth,'QUEUED B')).status,202);
    assert.equal(workState('QUEUED B'),'queued');
    mode='offline';
    f.core.runner.wake=wake;
    wake();
    await wait(()=>workState('QUEUED B')==='failed','authority unavailable before provider');
    assert.equal(sends,2);

    mode='allowed';
    chat.config.apiRetries=3;
    provider.setReply((_body,res)=>{
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'',reasoning_content:'fixture reasoning only'},finish_reason:'stop'}]}));
    });
    const fifth=randomUUID();
    assert.equal((await send(b,fifth,'REASONING ONLY')).status,202);
    await wait(()=>['failed','review_required'].includes(workState('REASONING ONLY')),'no replay after a reasoning-only provider response');
    assert.equal(provider.calls.length,3);
    assert.equal(globalReads,0);
    assert.deepEqual(events,[]);
    assert.deepEqual(logs,[]);
    assert.deepEqual(listFinalContexts(),snapshots);
    const regular=await f.pair('desktop',['read','execute']);
    const topics=f.core.store.db.prepare("SELECT id FROM core_topics WHERE origin_source LIKE 'order:%'").all();
    assert.equal(topics.length,2);
    const ordinaryHeaders={authorization:'Bearer '+regular.token};
    async function assertHistoryFence() {
        for(const {id} of topics)assert.equal((await f.request('/core/api/personal/'+id+'/messages',{headers:ordinaryHeaders})).status,404);
        const directory=await f.request('/core/api/personal/desktop-directory',{headers:ordinaryHeaders});
        assert.equal(directory.status,200);
        const result=await directory.json();
        for(const {id} of topics)assert.ok(!result.topics.some(topic=>topic.key===id || topic.id===id));
    }
    await assertHistoryFence();
    const snapshot=()=>f.core.store.db.prepare("SELECT conversation_id,role,content FROM messages ORDER BY conversation_id,ordinal").all();
    const before=snapshot();
    assert.ok(before.length>0);
    await f.restart({orderChat:null});
    assert.equal(f.core.orderChat,null);
    assert.equal((await direct('ensure',{scope:a})).status,404);
    await assertHistoryFence();
    assert.deepEqual(snapshot(),before);
    const seed=await f.request('/core/api/personal/'+seedKey+'/messages',{headers:ordinaryHeaders});
    assert.equal(seed.status,200);
});
