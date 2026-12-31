'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { BOX, CHAT, host, localProvider, coreFixture, wait } = require('./fixtures/coreSingleHarness.cjs');
const native = require(BOX+'/modules/requestExecutionContext');
const { withToolGuides } = require(BOX+'/modules/nodeToolScope');
const query = require(BOX+'/Plugin/ToolQuery');
const guide = {source:'official',id:'builtin_project_forge',enabled:true,content:'desktop manual'};
const config = {tavernRules:[guide]};
const desktop = require(CHAT+'/VCPDistributedServer/Plugin/ProjectForge/plugin-manifest.json');

test('a paired project peer coexists with the private host and cannot cross devices or survive replacement', async t => {
    const hub=require(BOX+'/WebSocketServer');
    const provider=await localProvider(t);
    const {chat,pluginManager:pm}=host(provider,{webSocketServer:hub});
    pm.setWebSocketServer(hub);
    const sockets=[];
    t.after(()=>sockets.forEach(socket=>socket.terminate()));
    const f=await coreFixture(t,chat,{jevService:null});
    hub.initialize(f.server,{coreWsAccess:f.core.remote,vcpKey:'fixture-only',heartbeatEnabled:false});
    hub.setPluginManager(pm);
    t.after(()=>hub.shutdown());
    query.initialize({},{pluginManager:pm});
    const local={...desktop,displayName:'Private',capabilities:{invocationCommands:[{command:'ListFiles',description:'local'}]}};
    pm.plugins.set('ProjectForge',local);
    pm.serviceModules.set('ProjectForge',{module:{
        personalResource:'workspace',personalOwner:'owner',
        describeScope:(_,commands)=>native.currentCoreNativeAuthority()?.agentId==='owner'?commands:null
    }});
    pm.plugins.set('Protected',{...local,name:'Protected'});
    const dispatch=[];
    let forgeReply;
    async function connect(label,existing){
        const toolRouteId=randomUUID();
        const pair=existing || await f.pair('desktop',['read','execute','config','distributed-node']);
        const headers={authorization:'Bearer '+pair.token,'x-vcp-core-storage-id':f.core.store.storageId};
        const ticket=await (await f.request('/core/api/personal/ws-ticket',{headers,body:{channel:'distributed'}})).json();
        const socket=new (require(BOX+'/node_modules/ws'))(f.endpoint.replace('https:','wss:')+ticket.wsPath,{
            ca:f.certificate,headers:{Origin:f.endpoint,'X-VCP-WS-Ticket':ticket.ticket}});
        sockets.push(socket);
        await once(socket,'open');
        socket.on('message',raw=>{
            const frame=JSON.parse(raw);
            if(frame.type!=='execute_tool')return;
            dispatch.push(label);
            if(forgeReply && frame.data.toolName==='ProjectForge')return forgeReply(socket,frame.data);
            socket.send(JSON.stringify({type:'tool_result',data:{requestId:frame.data.requestId,status:'success',result:label}}));
        });
        const target={workspace:'personal',storageId:f.core.store.storageId,deviceId:pair.deviceId};
        async function register(buildId){
            const prior=hub.getCoreDesktopManifests(target)?.get('ProjectForge');
            socket.send(JSON.stringify({type:'register_tools',data:{toolRouteId,capabilities:{buildId,platform:label==='A'?'win32':'darwin'},
                tools:[desktop,{...desktop,name:'Protected'},{name:'internal_core_context'},
                    {name:'PeerEcho',entryPoint:{command:'fixture'},pluginType:'synchronous',description:'echo',
                        capabilities:{invocationCommands:[{command:'Echo',description:'peer-'+label}]}}]}}));
            await wait(()=>hub.getCoreDesktopManifests(target)?.get('ProjectForge')!==prior,'project registration');
        }
        await register();
        return {target,headers,register,socket,pair,hash:require('node:crypto').createHash('sha256').update(toolRouteId).digest('hex'),principal:'desktop:'+pair.deviceId};
    }
    const a=await connect('A'), b=await connect('B');
    const turn=(agentId,device)=>({clientKind:'desktop',workId:randomUUID(),workspace:'personal',privateOwnerTurn:true,
        coreNativeAuthority:{agentId,assertCurrent(){}},notificationTarget:device.target,toolBindings:f.core.store.captureToolBindings(device.principal,agentId),
        signal:AbortSignal.timeout(6000),fence(){},observe(){},bridge:{onToolDispatch(){},onToolSettled(){}}});
    const ask=()=>query.processToolCall({targetTool:'ProjectForge',detail:'index'});
    assert.equal(pm.plugins.get('ProjectForge'),local);
    await native.runCoreTurn(turn('other',b),()=>native.runInlineAssistant({workId:randomUUID()},()=>{
        assert.equal(pm.requestToolScope().getPlugin('PeerEcho'),undefined);
        assert.equal(pm.getPlugin('PeerEcho'),undefined);
    }));
    native.runCoreTurn(turn('owner',a),()=>{
        assert.equal(pm.getPlugin('ProjectForge'),local);
        const peer=[...pm.requestToolScope().plugins.keys()].find(name=>name.startsWith('ProjectForge__node_'));
        assert.ok(peer);
        assert.match(query.processToolCall({targetTool:peer,detail:'index'}),/CreateProject/);
        assert.match(ask(),/ListFiles/);
        assert.doesNotMatch(ask(),/CreateProject/);
        assert.match(withToolGuides(config,pm).tavernRules[0].content,/独立工程/);
    });
    for(const device of [a,b]){
        const ctx=turn('other',device);
        await native.runCoreTurn(ctx,async()=>{
            assert.equal(pm.getPlugin('Protected').isDistributed,undefined);
            assert.match(ask(),/CreateProject/);
            assert.equal(withToolGuides(config,pm),config);
            assert.equal(pm.getPlugin('ProjectForge').registrationId,ctx.toolBindings.ProjectForge);
            const select = options=>pm.requestToolScope().processToolCall('ProjectForge',
                {command:'ListWorkspaces',...options},null,null,{toolCallRecordHandle:{id:randomUUID()}});
            const count = dispatch.length;
            const other = device === a ? b : a;
            await assert.rejects(async()=>select({targetDeviceId:other.target.deviceId}),/TOOL_NOT_SENT/);
            await assert.rejects(async()=>select({targetDevice:'ambiguous'}),/TOOL_NOT_SENT/);
            await assert.rejects(async()=>select({targetNode:'jenn-home'}),/TOOL_NOT_SENT/);
            await native.runCoreTurn({...ctx,bridge:undefined},async()=>{
                await assert.rejects(async()=>select({targetDeviceId:device.target.deviceId}),/TOOL_NOT_SENT/);
            });
            assert.equal(dispatch.length,count);
            const answer = await select({targetDeviceId:device.target.deviceId});
            assert.deepEqual(answer.deviceReceipt,{requestedDeviceId:device.target.deviceId,
                actualDeviceId:device.target.deviceId,workId:ctx.workId,execution:'returned',business:'unknown'});
        });
    }
    assert.deepEqual(dispatch,['A','B']);
    const rules=f.core.local.ruleAuthoring;
    rules.ensureDeployed();
    for (const ownerId of ['other','owner']) {
        const topic=await f.define({ownerId,config:{name:ownerId,model:'synthetic',systemPrompt:'demo',streamOutput:false}});
        rules.apply({action:'override',base:rules.snapshot(true).base,owner:{type:'agent',id:ownerId},
            key:'official:builtin_project_forge',value:true},()=>{});
        const res=await f.request('/core/api/personal/'+topic.key+'/send',{headers:a.headers,body:{text:'hello',requestId:randomUUID()}});
        const w=await res.json();
        assert.equal(res.status,202,JSON.stringify(w));
        await wait(()=>['completed','failed','review_required'].includes(f.core.store.work(w.id)?.status),'send');
        const row=f.core.store.work(w.id);
        assert.equal(row.status,'completed',row.error_code);
        const binding=JSON.parse(row.frozen_config_json).toolBindings.ProjectForge;
        const prompt=JSON.stringify(provider.calls.at(-1).messages);
        if(ownerId==='other'){
            assert.equal(binding,hub.getCoreDesktopManifests(a.target).get('ProjectForge').registrationId);
            assert.ok(prompt.includes('V工程协作与代码施工'));
        }else{
            assert.notEqual(binding,hub.getCoreDesktopManifests(a.target).get('ProjectForge').registrationId);
            assert.ok(!prompt.includes('V工程协作与代码施工'));
            assert.match(prompt,/独立工程/);
        }
    }
    // A phone has no implicit preference between two devices offering the same action.
    const phoneBindings=f.core.store.captureToolBindings('mobile:fixture','other');
    assert.equal(phoneBindings.PeerEcho,undefined,'a second registration must not silently win');
    assert.equal(Object.keys(phoneBindings).filter(k=>k.startsWith('PeerEcho__node_')).length,2);
    assert.equal(hub.bindDistributedTool('internal_core_context',a.hash,b.target),null);
    assert.equal(typeof hub.bindDistributedTool('internal_core_context',a.hash,a.target),'function');
    const fs=require('node:fs');
    const grants=(...devices)=>fs.writeFileSync(f.directory+'/native-capability-grants.json',JSON.stringify({
        version:2,workspace:'personal',agents:{other:{'distributed-node':devices.map(d=>d.target.deviceId)}}
    }),{mode:0o600});
    const mobileTurn=()=>({...turn('other',a),clientKind:'mobile',notificationTarget:null,
        toolTarget:{...a.target,deviceId:null},toolBindings:f.core.store.captureToolBindings('mobile:fixture','other'),
        coreNativeAuthority:require(BOX+'/core/nativeCapabilityGrants').createWorkAuthority(
            f.core.readNativeGrants,'personal','other',()=>{})});
    const call=(scope,name)=>scope.processToolCall(name,{command:'Echo'},null,null,{toolCallRecordHandle:{id:randomUUID()}});
    const keys=(scope,name)=>[...scope.plugins.keys()].filter(key=>key.startsWith(name+'__node_'));
    const file=f.directory+'/native-capability-grants.json';
    const write=(agents,workspace='personal')=>fs.writeFileSync(file,JSON.stringify({version:2,workspace,agents}),{mode:0o600});
    const visible=()=>native.runCoreTurn(mobileTurn(),()=>{
        const scope=pm.requestToolScope();
        return keys(scope,'PeerEcho').map(key=>query.processToolCall({targetTool:key})).sort();
    });
    const exercise=async(name,change)=>{
        await t.test(name,async()=>{
            grants(a);
            assert.equal(visible().length,1);
            const ctx=mobileTurn();
            await native.runCoreTurn(ctx,async()=>{
                const scope=pm.requestToolScope();
                const [key]=keys(scope,'PeerEcho');
                assert.match(query.processToolCall({targetTool:key}),/peer-A/);
                change();
                try {
                    const visibleOld=query.processToolCall({targetTool:key}).includes('peer-A');
                    const newMobile=visible().length;
                    const newDesktop=!!f.core.store.captureToolBindings(b.principal,'other').PeerEcho;
                    const before=dispatch.length;
                    try { await call(scope,key); } catch(e) {
                        assert.ok(['CORE_NATIVE_CAPABILITY_DENIED','TOOL_NOT_SENT'].includes(e.code),e.message);
                    }
                    assert.deepEqual({visibleOld,newMobile,newDesktop,sent:dispatch.length-before},
                        {visibleOld:false,newMobile:0,newDesktop:false,sent:0});
                } finally {
                    if(fs.existsSync(file))fs.chmodSync(file,0o600);
                    grants(a);
                }
            });
        });
    };
    await t.test('a valid legacy document can omit Agent device grants',()=>{
        write({other:{TopicMemo:['other']}});
        assert.equal(visible().length,2);
        assert.ok(f.core.store.captureToolBindings(b.principal,'other').PeerEcho);
        const authority=mobileTurn().coreNativeAuthority;
        assert.equal(authority.desktopTargets(),undefined);
        grants(a);
        assert.deepEqual(authority.desktopTargets(),[a.target.deviceId]);
        write({other:{}});
        assert.deepEqual(authority.desktopTargets(),[]);
    });
    await exercise('explicit empty',()=>grants());
    await exercise('broken JSON',()=>fs.writeFileSync(file,'{'));
    await exercise('wrong workspace',()=>write({},'other'));
    await exercise('unsafe file mode',()=>fs.chmodSync(file,0o666));
    await exercise('unreadable file',()=>fs.chmodSync(file,0o000));
    await exercise('invalid subject',()=>write({other:null}));
    await exercise('invalid range',()=>write({other:{'distributed-node':'invalid'}}));
    await exercise('missing file after configuration',()=>fs.unlinkSync(file));
    grants(a,b);
    const both=mobileTurn();
    let selectedA,selectedB;
    await native.runCoreTurn(both,async()=>{
        const scope=pm.requestToolScope();
        const choices=keys(scope,'PeerEcho');
        assert.equal(choices.length,2);
        assert.ok(!scope.plugins.has('PeerEcho'));
        selectedA=choices.find(key=>scope.getPlugin(key).platform==='win32');
        selectedB=choices.find(key=>scope.getPlugin(key).platform==='darwin');
        assert.match(query.processToolCall({targetTool:selectedA}),/peer-A/);
        assert.match(query.processToolCall({targetTool:selectedB}),/peer-B/);
        assert.equal(keys(scope,'Protected').length,0);
        const projects=keys(scope,'ProjectForge');
        assert.equal(projects.length,2);
        const text=withToolGuides(config,pm).tavernRules[0].content;
        assert.ok(projects.every(name=>text.includes(name)));
        assert.doesNotMatch(text,/没有可执行/);
        const before = dispatch.length;
        const directory = JSON.parse(query.processToolCall({mode:'devices',targetTool:'PeerEcho'}));
        assert.equal(directory.devices.length,2);
        const row = directory.devices.find(x=>x.deviceId===a.target.deviceId);
        assert.equal(row.state,'online');
        assert.deepEqual(row.routes,[{tool:selectedA,ready:true}]);
        assert.equal(row.validUntil,null,'heartbeat disabled');
        assert.equal(row.heartbeat,'disabled');
        assert.equal(dispatch.length,before);
        assert.doesNotMatch(query.processToolCall({mode:'devices',deviceId:'absent'}),/deviceId/);
        const answers=await Promise.all([call(scope,selectedA),call(scope,selectedB)]);
        assert.ok(JSON.stringify(answers[0]).includes('A'));
        assert.ok(JSON.stringify(answers[1]).includes('B'));
        grants(a);
        assert.doesNotMatch(query.processToolCall({mode:'devices',deviceId:b.target.deviceId}),/deviceId/);
        assert.match(query.processToolCall({targetTool:selectedB}),/未找到/);
        await assert.rejects(async()=>call(scope,selectedB));
    });
    assert.deepEqual(dispatch.slice(2).sort(),['A','B']);
    native.runCoreTurn(mobileTurn(),()=>{
        assert.deepEqual(keys(pm.requestToolScope(),'PeerEcho'),[selectedA]);
        assert.match(query.processToolCall({targetTool:selectedB}),/未找到/);
    });
    grants(a,b);
    // An authorized peer can also be selected from the other desktop.
    await native.runCoreTurn({...turn('other',a),coreNativeAuthority:mobileTurn().coreNativeAuthority},async()=>{
        const scope=pm.requestToolScope();
        assert.deepEqual(keys(scope,'PeerEcho'),[selectedB]);
        assert.equal(scope.getPlugin('PeerEcho').platform,'win32');
        assert.equal(scope.getPlugin(selectedB).platform,'darwin');
    });
    pm.plugins.set('ToolQuery',JSON.parse(fs.readFileSync(BOX+'/Plugin/ToolQuery/plugin-manifest.json.block')));
    pm.serviceModules.set('ToolQuery',{module:query});
    const phone=await f.mobile();
    const parent=await f.define({ownerId:'other',topicId:'devices',config:{name:'other',model:'synthetic',
        systemPrompt:'{{VCPDynamicTools}}',streamOutput:false}});
    f.core.store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,parent.key,'execute'));
    f.core.store.insertMessage({key:parent.key,id:'anchor',role:'user',content:'synthetic anchor'});
    const child=await phone.call('/core/personal/topic-creation',{sourceKey:parent.key,requestId:randomUUID(),
        name:'test branch',branchFrom:{messageId:'anchor',revision:1}});
    const send=()=>phone.call('/core/personal/'+child.key+'/send',{requestId:randomUUID(),text:'scope check'},202);
    const finish=async work=>{
        await wait(()=>['completed','failed','review_required'].includes(f.core.store.work(work.id)?.status),'scope result');
        const row=f.core.store.work(work.id);
        assert.equal(row.status,'completed',row.error_code);
        return JSON.parse(row.frozen_config_json).toolBindings;
    };
    for(const [loss,agents] of [['field',{other:{}}],['subject',{}]]){
        await t.test('queued Work remembers the required grant after removal of '+loss,async()=>{
            grants(a);
            const runner=f.core.runner,wake=runner.wake;
            const first=provider.calls.length, count=dispatch.length;
            provider.setReply((body,res)=>{
                const content=provider.calls.length===first+1
                    ? ['<<<[TOOL_REQUEST]>>>','tool_name:「始」ToolQuery「末」,','targetTool:「始」'+selectedA+'「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n')
                    : provider.calls.length===first+2
                    ? ['<<<[TOOL_REQUEST]>>>','tool_name:「始」'+selectedA+'「末」,','command:「始」Echo「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n') : 'done';
                res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
            });
            let work;
            runner.wake=()=>{};
            try {
                work=await send();
                const row=f.core.store.work(work.id);
                assert.equal(row.status,'queued');
                const frozen=JSON.parse(row.frozen_config_json);
                assert.equal(frozen.deviceScopeRequired,true);
                assert.ok(frozen.toolBindings[selectedA]);
                assert.equal(frozen.toolBindings[selectedB],undefined);
                write(agents);
            } finally {runner.wake=wake;runner.wake();}
            await finish(work);
            assert.doesNotMatch(JSON.stringify(provider.calls[first].messages.filter(m=>m.role==='system')),/PeerEcho__node_/);
            assert.match(JSON.stringify(provider.calls[first+1].messages.at(-1)),/未找到/);
            assert.equal(dispatch.length,count);
            assert.equal(f.core.store.db.prepare('SELECT count(*) AS n FROM work_invocations WHERE work_id=? AND plugin_name=?')
                .get(work.id,selectedA).n,0);
            // A separate Work on a valid unscoped document uses legacy pairing.
            const next=await finish(await send());
            assert.ok(next[selectedA] && next[selectedB]);
        });
    }
    await t.test('invalid document or explicit denial gives a new Work no desktop tools and leaves Core operational',async()=>{
        for(const change of [()=>fs.writeFileSync(file,'{'),()=>write({},'wrong'),()=>grants()]){
            change();
            const bindings=await finish(await send());
            assert.ok(!Object.keys(bindings).some(k=>k.startsWith('PeerEcho')));
            assert.doesNotMatch(JSON.stringify(provider.calls.at(-1).messages.filter(m=>m.role==='system')),/PeerEcho__node_/);
        }
    });
    grants(a,b);
    const initial=provider.calls.length;
    provider.setReply((body,res)=>{
        const content=provider.calls.length===initial+1
            ? ['<<<[TOOL_REQUEST]>>>','tool_name:「始」ToolQuery「末」,','targetTool:「始」'+selectedB+'「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n')
            : provider.calls.length===initial+2
            ? ['<<<[TOOL_REQUEST]>>>','tool_name:「始」'+selectedB+'「末」,','command:「始」Echo「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n') : 'done';
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
    });
    const work=await phone.call('/core/personal/'+child.key+'/send',{requestId:randomUUID(),text:'choose B'},202);
    await wait(()=>['completed','review_required','failed'].includes(f.core.store.work(work.id)?.status),'peer reply');
    const brief=JSON.stringify(provider.calls[initial].messages);
    assert.ok(brief.includes(selectedA) && brief.includes(selectedB),'both names reach the provider');
    assert.equal(f.core.store.work(work.id).status,'completed');
    assert.equal(f.core.store.work(work.id).conversation_id,child.key);
    assert.match(JSON.stringify(provider.calls[initial+1].messages.at(-1)),/peer-B/);
    assert.doesNotMatch(JSON.stringify(provider.calls[initial+1].messages.at(-1)),/peer-A/);
    assert.deepEqual(dispatch.slice(4),['B']);
    const receipt=f.core.store.db.prepare('SELECT plugin_name,status FROM work_invocations WHERE work_id=? AND plugin_name=?').get(work.id,selectedB);
    assert.equal(receipt.plugin_name,selectedB);
    assert.equal(receipt.status,'returned');
    assert.equal(JSON.parse(f.core.store.work(work.id).frozen_config_json).toolBindings[selectedB],
        hub.getCoreDesktopManifests(b.target).get('PeerEcho').registrationId);
    await native.runCoreTurn(mobileTurn(),async()=>{
        const scope=pm.requestToolScope();
        await b.register('abcd1234abcd');
        await assert.rejects(async()=>call(scope,selectedB));
    });
    await native.runCoreTurn(mobileTurn(),async()=>{
        const scope=pm.requestToolScope();
        const statusB = () => JSON.parse(query.processToolCall({mode:'devices',deviceId:b.target.deviceId})).devices[0];
        assert.equal(statusB().state,'online');
        assert.equal(statusB().buildId,'abcd1234abcd');
        b.socket.close();await once(b.socket,'close');
        await wait(()=>statusB().state==='disconnected','retain paired offline row');
        assert.deepEqual(statusB().routes,[]);
        await assert.rejects(async()=>call(scope,selectedB));
        assert.equal(dispatch.length,5);
        const again=await connect('B',b.pair);
        assert.equal(statusB().state,'online');
        assert.equal(statusB().buildId,null,'prior desktop build must not survive reconnection');
        assert.deepEqual(statusB().routes,[],'replacement is not admitted into this Work');
        await assert.rejects(async()=>call(scope,selectedB));
        assert.equal(dispatch.length,5);
        await native.runCoreTurn(mobileTurn(),async()=>{
            const fresh=pm.requestToolScope();
            assert.ok(statusB().routes.some(r=>r.tool===selectedB && r.ready));
            await call(fresh,selectedB);
            assert.deepEqual(dispatch.slice(5),['B']);
            f.core.store.db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(again.target.deviceId);
            assert.doesNotMatch(query.processToolCall({mode:'devices',deviceId:b.target.deviceId}),/deviceId/);
            await assert.rejects(async()=>call(fresh,selectedB));
            assert.equal(dispatch.length,6);
        });
    });
    grants(a);
    const stale=turn('other',a);
    await a.register();
    native.runCoreTurn(stale,()=>{
        assert.match(ask(),/未找到/);
        assert.doesNotMatch(withToolGuides(config,pm).tavernRules[0].content,/desktop manual/);
    });
    await t.test('a correlated WS success never upgrades command failure or unknown to business success',async()=>{
        const ctx=turn('other',a);
        const before=dispatch.length;
        try {
            for(const nativeExitCode of [0,127,null]){
                forgeReply=(socket,{requestId})=>socket.send(JSON.stringify({type:'tool_result',
                    data:{requestId,status:'success',result:{nativeExitCode,command:nativeExitCode===0?'success':
                        nativeExitCode===127?'failed':'unknown',deviceReceipt:{business:'success'}}}}));
                const answer=await native.runCoreTurn(ctx,()=>pm.requestToolScope().processToolCall('ProjectForge',
                    {command:'ListWorkspaces',targetDeviceId:a.target.deviceId},null,null,{toolCallRecordHandle:{id:randomUUID()}}));
                assert.equal(answer.nativeExitCode,nativeExitCode);
                assert.equal(answer.command,nativeExitCode===0?'success':nativeExitCode===127?'failed':'unknown');
                assert.equal(answer.deviceReceipt.business,'unknown');
                assert.equal(answer.deviceReceipt.actualDeviceId,a.target.deviceId);
            }
            assert.deepEqual(dispatch.slice(before),['A','A','A']);
        } finally { forgeReply=null; }
    });
    assert.equal(guide.content,'desktop manual');
    await t.test('S5 native AA has no implicit paired device, can use its own registration and loses it on revocation',async()=>{
        const id='aa:child';
        const topic={workspace:'personal',actor:{kind:'desktop'},ownerType:'agent'};
        const authority=()=>require(BOX+'/core/nativeCapabilityGrants').createWorkAuthority(
            f.core.readNativeGrants,'personal',id,()=>{},{kind:'aa',name:'child'});
        const parent=()=>turn('other',a);
        const resources=auth=>f.core.runner.agentAssistant.resources(topic,auth);
        const invoke=async fn=>native.runCoreTurn(parent(),()=>{
            const auth=authority();
            return native.runInlineAssistant({...resources(auth),workId:randomUUID(),clientKind:'desktop',
                coreNativeAuthority:auth,signal:AbortSignal.timeout(5000),fence(){}},()=>fn(pm.requestToolScope()));
        });
        const onlyCaller={other:{'distributed-node':[a.target.deviceId]}};
        write(onlyCaller);
        const preflight = () => JSON.parse(query.processToolCall({mode:'project'}));
        await invoke(scope=>{
            assert.deepEqual(keys(scope,'PeerEcho'),[]);
            assert.deepEqual(preflight().routes,[]);
            assert.match(preflight().guidance,/未发起工程读取/);
        });
        write({other:{'distributed-node':[]},[id]:{'distributed-node':[a.target.deviceId]}});
        const count=dispatch.length;
        await invoke(async scope=>{
            assert.equal(native.currentNotificationTarget(),undefined);
            assert.equal(native.currentCoreNativeAuthority().agentId,id);
            assert.equal(native.ownerProject(),undefined);
            const routes = preflight().routes;
            assert.equal(routes.length,1);
            assert.equal(routes[0].kind,'desktop');
            assert.ok(routes[0].commands.includes('ReadCode'));
            assert.doesNotMatch(query.processToolCall({mode:'devices'}),/deviceId/);
            assert.deepEqual(keys(scope,'PeerEcho'),[selectedA]);
            assert.match(query.processToolCall({targetTool:selectedA}),/peer-A/);
            await call(scope,selectedA);
            write(onlyCaller);
            assert.deepEqual(preflight().routes,[]);
            assert.match(query.processToolCall({targetTool:selectedA}),/未找到/);
            await assert.rejects(async()=>call(scope,selectedA));
        });
        assert.deepEqual(dispatch.slice(count),['A']);
    });
    await t.test('one ordinary ProjectForge project across authorized agents, no grant from created_by or maid',async projectTest=>{
        const forge=require(CHAT+'/VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
        const root=fs.mkdtempSync(f.root+'/ordinary-');
        const workspace={id:'shared',alias:'shared',enabled:true,path:root};
        const options={dbPath:f.root+'/ordinary.sqlite',workspaceService:{
            list:()=>[workspace],getActiveWorkspaceId:()=>workspace.id}};
        const results=[];
        forge.initialize(options);
        try{
            write({Alpha:{'distributed-node':[a.target.deviceId]},Beta:{'distributed-node':[a.target.deviceId]},
                Gamma:{'distributed-node':[]}});
            forgeReply=async(socket,{requestId,toolArgs})=>{
                try{
                    const result=await forge.processToolCall(toolArgs);
                    results.push(result.details);
                    socket.send(JSON.stringify({type:'tool_result',data:{requestId,status:'success',result}}));
                }catch(e){
                    results.push({error:e.message});
                    socket.send(JSON.stringify({type:'tool_result',data:{requestId,status:'error',error:'fixture refusal'}}));
                }
            };
            const invoke=async(ownerId,command,fields,expectDispatch=true)=>{
                const topic=await f.define({ownerId,topicId:randomUUID(),config:{name:ownerId,model:'synthetic',
                    systemPrompt:'{{VCPDynamicTools}}',streamOutput:false}});
                const first=provider.calls.length,prior=results.length;
                const params={tool_name:'ProjectForge',command,maid:ownerId,reason:'fixture',...fields};
                const block=['<<<[TOOL_REQUEST]>>>',Object.entries(params).map(([k,v])=>k+':「始」'+v+'「末」').join(',\n'),
                    '<<<[END_TOOL_REQUEST]>>>'].join('\n');
                provider.setReply((body,res)=>res.end(JSON.stringify({choices:[{message:{role:'assistant',
                    content:provider.calls.length===first+1?block:'done'},finish_reason:'stop'}]})));
                const response=await f.request('/core/api/personal/'+topic.key+'/send',{headers:a.headers,
                    body:{requestId:randomUUID(),text:ownerId+'-private-input'}});
                const accepted=await response.json();
                assert.equal(response.status,202);
                await wait(()=>['completed','review_required','failed'].includes(f.core.store.work(accepted.id)?.status),'ordinary Work');
                const calls=f.core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=? AND plugin_name=?')
                    .all(accepted.id,'ProjectForge');
                assert.equal(results.length,prior+Number(expectDispatch),JSON.stringify(results.at(-1)?.error));
                assert.equal(calls.length,Number(expectDispatch));
                if(expectDispatch){
                    assert.equal(results.at(-1).error,undefined);
                    assert.equal(calls[0].status,'returned');
                }
                if(ownerId!=='Alpha')assert.doesNotMatch(JSON.stringify(provider.calls[first].messages),/Alpha-private-input/);
                return results.at(-1);
            };
            const created=await invoke('Alpha','CreateProject',{workspace:'shared',name:'demo'});
            const projectId=created.project.id;
            assert.equal(created.project.created_by,'Alpha');
            const source='const value = 17;';
            const file=root+'/sample.js';
            await invoke('Alpha','CreateFile',{projectId,path:'sample.js',content:source});
            assert.equal(fs.readFileSync(file,'utf8'),source);
            await projectTest.test('ordinary asynchronous AA discovers and reads the shared project only with its own live grant',async child=>{
                const previous=process.env.AA_NATIVE_STATE_DIR;
                const dir=fs.mkdtempSync(f.root+'/aa-');
                process.env.AA_NATIVE_STATE_DIR=dir;
                child.after(()=>{
                    if(previous===undefined)delete process.env.AA_NATIVE_STATE_DIR;
                    else process.env.AA_NATIVE_STATE_DIR=previous;
                });
                const model='isolated-child';
                fs.writeFileSync(dir+'/config.json',JSON.stringify({delegationMaxRounds:2,delegationTimeout:60000,
                    agents:[{baseName:'SHARED',modelId:model,chineseName:'SharedReader',systemPrompt:'Read fixture only.'}]}));
                const assistant=require(BOX+'/Plugin/AgentAssistant/AgentAssistant');
                pm.plugins.set('AgentAssistant',{name:'AgentAssistant',pluginType:'hybridservice',communication:{protocol:'direct'}});
                pm.serviceModules.set('AgentAssistant',{module:assistant});
                pm.plugins.set('ToolQuery',JSON.parse(fs.readFileSync(BOX+'/Plugin/ToolQuery/plugin-manifest.json.block')));
                pm.serviceModules.set('ToolQuery',{module:query});
                assistant.initialize({PORT:new URL(f.endpoint).port,Key:'fixture-only'},{});
                const original=JSON.parse(fs.readFileSync(f.directory+'/native-capability-grants.json')).agents;
                child.after(()=>{
                    assistant.shutdown();
                    for(const name of ['AgentAssistant','ToolQuery']){
                        pm.plugins.delete(name);
                        pm.serviceModules.delete(name);
                    }
                    write(original);
                });
                const block=params=>['<<<[TOOL_REQUEST]>>>',Object.entries(params).map(([k,v])=>k+':「始」'+v+'「末」').join(',\n'),
                    '<<<[END_TOOL_REQUEST]>>>'].join('\n');
                for(const revoke of [false,true]){
                    write({...original,'aa:SHARED':{'distributed-node':[a.target.deviceId]}});
                    const topic=await f.define({ownerId:'Beta',topicId:randomUUID(),config:{name:'Beta',model:'synthetic',systemPrompt:'{{VCPDynamicTools}}',streamOutput:false}});
                    let parent=0;
                    const rounds=[],prior=results.length;
                    provider.setReply((body,res)=>{
                        let content;
                        if(body.model!==model)content=parent++?'done':block({tool_name:'AgentAssistant',agent_name:'SharedReader',
                            task_delegation:'true',prompt:'Read the synthetic project.'});
                        else{
                            rounds.push(JSON.stringify(body.messages));
                            if(rounds.length===1)content=block({tool_name:'ToolQuery',mode:'project'});
                            else if(rounds.length===2){
                                if(revoke)write(original);
                                const route=rounds[1].match(/ProjectForge__node_[a-f0-9]{16}/)?.[0];
                                content=block({tool_name:route,command:'ReadCode',projectId,path:'sample.js',maid:'SharedReader',reason:'fixture'});
                            }else content='[[Flowlock::Complete]]\nFinished.';
                        }
                        res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
                    });
                    const response=await f.request('/core/api/personal/'+topic.key+'/send',{headers:a.headers,
                        body:{requestId:randomUUID(),text:'Delegate reading.'}});
                    assert.equal(response.status,202);
                    const work=await response.json();
                    const task=()=>f.core.store.db.prepare('SELECT state FROM core_aa_tasks WHERE work_id=?').get(work.id);
                    await wait(()=>['completed','failed','review_required'].includes(task()?.state),'async read');
                    assert.match(rounds[1],/ReadCode/);
                    assert.match(rounds[1],/ProjectForge__node_[a-f0-9]{16}/);
                    assert.equal(results.length,prior+Number(!revoke));
                    if(!revoke){
                        assert.equal(task().state,'completed');
                        assert.match(rounds[2],/const value = 17/);
                    }else {
                        assert.ok(task().state==='failed'||rounds.length>=3);
                        assert.doesNotMatch(JSON.stringify(rounds),/const value = 17/);
                    }
                    assert.doesNotMatch(JSON.stringify(rounds),/Alpha-private-input/);
                }
            });
            const edit={projectId,path:'sample.js',target:'17',content:'29',
                expectedHash:require('node:crypto').createHash('sha256').update(source).digest('hex')};
            await invoke('Gamma','EditCode',{...edit,maid:'Alpha'},false);
            assert.equal(fs.readFileSync(file,'utf8'),source);
            await invoke('Beta','ReadCode',{projectId,path:'sample.js'});
            const edited = await invoke('Beta','EditCode',edit);
            assert.equal(fs.readFileSync(file,'utf8'),'const value = 29;');
            await forge.cleanup();
            forge.initialize(options);
            const listing=await forge.gui.listProjects();
            assert.equal(listing.length,1);
            assert.equal(listing[0].id,projectId);
            assert.equal(listing[0].created_by,'Alpha');
            const log=await invoke('Beta','SearchHistory',{projectId});
            const changes=log.nodes.filter(n=>n.file_path==='sample.js');
            assert.deepEqual(changes.map(n=>n.maid).sort(),['Alpha','Beta']);
            assert.ok(changes.every(n=>n.project_id===projectId));
            const undo={projectId,batch:'b'+edited.batchId};
            assert.equal((await invoke('Beta','Rollback',{...undo,dryRun:'true'})).status,'dryRun');
            assert.equal(fs.readFileSync(file,'utf8'),'const value = 29;');
            assert.equal((await invoke('Beta','Rollback',undo)).status,'ok');
            assert.equal(fs.readFileSync(file,'utf8'),source);
            write({Beta:{'distributed-node':[]}});
            await invoke('Beta','ReadCode',{projectId,path:'sample.js'},false);
            workspace.enabled=false;
            await assert.rejects(forge.processToolCall({command:'CreateFile',projectId,path:'blocked.txt',
                content:'no',maid:'Alpha',reason:'fixture'}),/只读|停用/);
            assert.equal(fs.existsSync(root+'/blocked.txt'),false);
        }finally{
            forgeReply=null;
            await forge.cleanup();
        }
    });
});

test('paired presence distinguishes transport, heartbeat, registration, replacement and Core restart',async t=>{
    const hub=require(BOX+'/WebSocketServer');
    const {chat,pluginManager:pm}=host(await localProvider(t),{webSocketServer:hub});
    pm.setWebSocketServer(hub);
    const f=await coreFixture(t,chat,{jevService:null});
    const start=()=>{
        hub.initialize(f.server,{coreWsAccess:f.core.remote,vcpKey:'fixture-only',heartbeatEnabled:true,heartbeatIntervalMs:1000});
        hub.setPluginManager(pm);
    };
    start();
    t.after(()=>hub.shutdown());
    const pair=await f.pair('desktop',['read','execute','distributed-node']);
    const headers={authorization:'Bearer '+pair.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const target={workspace:'personal',storageId:f.core.store.storageId,deviceId:pair.deviceId};
    const status=()=>hub.coreDesktopStatus(target,pair.deviceId);
    const open=async()=>{
        const ticket=await (await f.request('/core/api/personal/ws-ticket',{headers,body:{channel:'distributed'}})).json();
        const socket=new (require(BOX+'/node_modules/ws'))(f.endpoint.replace('https:','wss:')+ticket.wsPath,{
            ca:f.certificate,headers:{Origin:f.endpoint,'X-VCP-WS-Ticket':ticket.ticket}});
        await once(socket,'open');
        t.after(()=>socket.terminate());
        return socket;
    };
    assert.equal(status().state,'unknown');
    const first=await open();
    assert.equal(status().state,'online');
    assert.equal(status().registered,false);
    await wait(()=>status().lastHeartbeat!==null,'authenticated pong');
    const live=status();
    assert.equal(live.heartbeat,'fresh');
    assert.equal(live.validUntil,live.lastHeartbeat+2000);
    const clock=t.mock.method(Date,'now',()=>live.validUntil+1);
    try {
        assert.equal(status().state,'expired');
        assert.equal(status().heartbeat,'expired');
    } finally {clock.mock.restore();}
    await wait(()=>status().lastHeartbeat>live.lastHeartbeat,'next pong');
    assert.equal(status().heartbeat,'fresh');
    const closed=once(first,'close');
    const second=await open();
    assert.equal((await closed)[0],4408,'overlap retires the prior socket');
    assert.equal(status().state,'online');
    second.close();await once(second,'close');
    await wait(()=>status().state==='disconnected','disconnect');
    await hub.shutdown();
    await f.restart();
    start();
    assert.equal(status().state,'unknown');
    assert.equal(status().lastHeartbeat,null);
    assert.equal(status().connectedAt,null);
});

test('active workspace status crosses an announced route without selecting a root or divulging names',async()=>{
    const { DesktopContext }=require(BOX+'/core/desktopContext');
    const { readCoreContext }=require(CHAT+'/modules/services/nativeSync/coreContextNode');
    const { expandWorkspacePlaceholders }=require(CHAT+'/modules/services/workspacePromptPlaceholders');
    const roots=[{id:'demo',enabled:true,alias:'privateAlias',path:'/private'}];
    let active=null,enabled=true,reads=0;
    const index={getEnabled:()=>[{config:roots[0]}],findByName:n=>n==='test'?{config:roots[0]}:null,
        renderTree:async()=>{reads++;return {...roots[0],fileCount:1,text:'sample.txt',status:'ready'}}};
    const workspace={list:()=>roots,getPromptSettings:()=>({enabled}),getActiveWorkspaceId:()=>active,
        expandPlaceholders:text=>expandWorkspacePlaceholders(text,{index,activeWorkspaceId:active,settings:{enabled}})};
    const hash='a'.repeat(64);
    const ctx=new DesktopContext({authorize(){},resourceBinding:()=>[{topicId:'t',itemId:'a'}]},'personal',{
        bindDistributedTool:(name,h)=>h===hash && name==='internal_core_context'?req=>readCoreContext(req,{workspace}):null});
    const render=async (selector='{{VCPChatWorkSpace}}')=>{
        const msg={role:'system',content:selector};
        await ctx.prompt({originSource:'fixture'},[msg]);
        return msg.content;
    };
    assert.match(await render(),/离线/);
    ctx.announce({kind:'desktop',sourceId:'fixture',principal:'p'},hash);
    const empty=await render();
    assert.match(empty,/未选择/);assert.doesNotMatch(empty,/private/);assert.equal(reads,0);
    await assert.rejects(render('{{VCPChatWorkSpace:other}}'),{code:'CORE_RESOURCE_UNAVAILABLE'});
    assert.match(await render('{{VCPChatWorkSpace:test}}'),/sample.txt/);
    active='demo';assert.match(await render(),/sample.txt/);
    enabled=false;assert.match(await render(),/关闭/);
    enabled=true;active=null;roots[0].enabled=false;assert.match(await render(),/未启用/);
    roots.pop();assert.match(await render(),/没有登记/);assert.equal(reads,2);
});

test('formal T2 binds owner input before the first guide cache; real project contract matches ToolQuery and dispatch',async t=>{
    const fs=require('node:fs');
    const provider=await localProvider(t);
    const {chat,pluginManager:pm}=host(provider);
    const f=await coreFixture(t,chat,{jevService:null});
    const space=f.root+'/synthetic-project';
    fs.mkdirSync(space,{mode:0o700});
    const saved=[process.env.VCP_CORE_R3_NATIVE_SPACE,process.env.VCP_CORE_R3_NATIVE_OWNER,process.env.VCP_CORE_DATA_DIR];
    process.env.VCP_CORE_DATA_DIR=f.directory;
    process.env.VCP_CORE_R3_NATIVE_SPACE=space;
    process.env.VCP_CORE_R3_NATIVE_OWNER='writer';
    const moduleId=require.resolve(BOX+'/Plugin/ProjectForge/index.cjs');
    const prior=require.cache[moduleId];
    delete require.cache[moduleId];
    t.after(()=>{
        for(const [i,k] of ['VCP_CORE_R3_NATIVE_SPACE','VCP_CORE_R3_NATIVE_OWNER','VCP_CORE_DATA_DIR'].entries()){
            if(saved[i]===undefined)delete process.env[k];else process.env[k]=saved[i];
        }
        if(prior)require.cache[moduleId]=prior;else delete require.cache[moduleId];
    });
    const forge=require(moduleId);
    t.after(()=>forge.shutdown());
    const actions=[];
    const service={...forge,processToolCall(args){
        const grant=forge.assertCoreAuthority(args);
        actions.push({owner:native.currentCoreNativeAuthority().agentId,body:native.currentOwnerInput(),grant});
        return forge.processToolCall(args);
    }};
    for(const [name,module] of [['ProjectForge',service],['ToolQuery',query]]){
        pm.plugins.set(name,JSON.parse(fs.readFileSync(BOX+'/Plugin/'+name+'/plugin-manifest.json.block')));
        pm.serviceModules.set(name,{module});
    }
    query.initialize({},{pluginManager:pm});
    const {Progress}=require(BOX+'/modules/commitments/progress');
    const progress={spaceOwner:'writer',space,spaceIdentity:Progress.prototype.spaceIdentity,
        ownerProject:Progress.prototype.ownerProject,activity:{projectOffer:id=>id==='writer'?space:undefined},
        projectBusy:(_,id)=>id!==native.currentWork()};
    f.core.runner.followup=()=>progress;
    const rules=f.core.local.ruleAuthoring;
    rules.ensureDeployed();
    const phone=await f.mobile();
    for(const ownerId of ['writer','reader']){
        const topic=await f.define({ownerId,config:{name:ownerId,model:'synthetic',systemPrompt:'{{VCPDynamicTools}}',streamOutput:false}});
        rules.apply({action:'override',base:rules.snapshot(true).base,owner:{type:'agent',id:ownerId},
            key:'official:builtin_project_forge',value:true},()=>{});
        f.core.store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,topic.key,'execute'));
        f.core.store.insertMessage({key:topic.key,id:'anchor-'+ownerId,role:'user',content:'not this input'});
        const child=await phone.call('/core/personal/topic-creation',{sourceKey:topic.key,requestId:randomUUID(),
            name:'forge',branchFrom:{messageId:'anchor-'+ownerId,revision:1}});
        const first=provider.calls.length;
        provider.setReply((body,res)=>{
            const index=provider.calls.length-first;
            const tool=(name,args)=>['<<<[TOOL_REQUEST]>>>','tool_name:「始」'+name+'「末」,',args,'<<<[END_TOOL_REQUEST]>>>'].join('\n');
            const content=index===1?tool('ToolQuery','targetTool:「始」ProjectForge「末」,\ndetail:「始」index「末」'):
                index===2?tool('ProjectForge','command:「始」CreateFile「末」,\npath:「始」'+ownerId+'.txt「末」,\ncontent:「始」test「末」'):'done';
            res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
        });
        const work=await phone.call('/core/personal/'+child.key+'/send',{requestId:randomUUID(),text:'fixture input'},202);
        await wait(()=>['completed','review_required','failed'].includes(f.core.store.work(work.id)?.status),'forge receipt');
        const row=f.core.store.work(work.id);
        assert.equal(row.status,'completed',row.error_code);
        const prompt=JSON.stringify(provider.calls[first].messages);
        const answer=JSON.stringify(provider.calls[first+1]?.messages);
        const result=JSON.stringify(provider.calls[first+2]?.messages);
        if(ownerId==='writer'){
            assert.match(prompt,/本人独立工程/);
            assert.match(answer,/CreateFile/);
            assert.equal(fs.readFileSync(space+'/writer.txt','utf8'),'test');
            assert.match(result,/sha256/);
        }else{
            assert.match(prompt,/没有可执行的 ProjectForge/);
            assert.doesNotMatch(answer,/CreateFile/);
            assert.equal(fs.existsSync(space+'/reader.txt'),false);
            assert.doesNotMatch(result,/sha256/);
        }
    }
    await forge.shutdown();
    assert.deepEqual(actions,[{owner:'writer',body:'fixture input',grant:{space,access:'edit'}}]);
});
