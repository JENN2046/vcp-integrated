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

test('S7 OS-specific ToolQuery, same phone, no unregistered Windows terminal', async t => {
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
        async function register(state='empty'){
            const prior=hub.getCoreDesktopManifests(target)?.get('ProjectForge');
            socket.send(JSON.stringify({type:'register_tools',data:{toolRouteId,capabilities:{platform:label==='A'?'win32':'darwin',
                    fileScope:{version:1,state,revision:'a'.repeat(64)}},
                tools:[{name:'FileOperator',displayName:'Files',pluginType:'synchronous',entryPoint:{command:'fixture'},
                    capabilities:{invocationCommands:[{command:'ListAllowedDirectories',description:'List permitted directories'}]}},
                    ...(label==='B'?[{name:'PTYShellExecutor',pluginType:'synchronous',entryPoint:{command:'synthetic'},displayName:'Linux PTY',
                    description:'Linux Shell',capabilities:{invocationCommands:[{command:'Synthetic',description:'Linux PTY'}]}}]:[]),desktop,{...desktop,name:'Protected'},{name:'internal_core_context'},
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

    grants(a,b);
    native.runCoreTurn(mobileTurn(),()=>{
        const scope=pm.requestToolScope();
        const pty=keys(scope,'PTYShellExecutor');
        assert.equal(pty.length,1);
        const view=scope.getPlugin(pty[0]);
        const help=query.processToolCall({targetTool:pty[0],detail:'index'});
        t.diagnostic(JSON.stringify({platform:view.platform,title:view.displayName,help:help.slice(0,180)}));
        assert.equal(view.platform,'darwin');
        assert.match(view.displayName,/macOS/);
        assert.doesNotMatch(help,/Linux PTY|Linux Shell/);
        assert.match(help,/macOS/);
    });
    grants(a);
    native.runCoreTurn(mobileTurn(),()=>{
        const scope=pm.requestToolScope();
        assert.equal(keys(scope,'PTYShellExecutor').length,0);
        const help=query.processToolCall({targetTool:'PTYShellExecutor'});
        t.diagnostic(JSON.stringify({absent:help.slice(0,180)}));
        assert.match(help,/未找到/);
        assert.doesNotMatch(help,/Synthetic|macOS PTY/);
    });
    const ask=(targetTool,extra={})=>query.processToolCall({targetTool,...extra});
    const visibleKey=(scope,name,os)=>keys(scope,name).find(k=>scope.getPlugin(k).platform===os);
    const issueResults=[];
    let winFile,macEcho,macPty,choices,unknown;
    grants(a,b);
    await native.runCoreTurn(mobileTurn(),async()=>{
        const scope=pm.requestToolScope();
        winFile=visibleKey(scope,'FileOperator','win32');
        macEcho=visibleKey(scope,'PeerEcho','darwin');
        macPty=visibleKey(scope,'PTYShellExecutor','darwin');
        assert.ok(winFile && macEcho && macPty);
        const summary=ask(winFile,{detail:'index'});
        const issue=pm.toolAvailability(scope.getPlugin(winFile)).issue;
        choices=ask('PeerEcho');
        t.diagnostic(JSON.stringify({issue,summary,choices}));
        assert.equal(issue,'FILE_SCOPE_EMPTY');
        await assert.rejects(scope.processToolCall(winFile,{command:'ListAllowedDirectories'}),/FILE_SCOPE_EMPTY/);
        issueResults.push([ask('FileOperator',{mode:'list'}),summary,ask(winFile,{detail:'full'}),ask(winFile,{mode:'inf'}),ask(winFile,{targetCommand:'ListAllowedDirectories'})]);
        assert.deepEqual(dispatch,[]);
        assert.equal(scope.getPlugin('PeerEcho'),undefined);
        assert.match(ask(macEcho),/peer-B/);
        grants(a);
        unknown=ask('MissingName');
        for(const k of [macPty,macEcho,'PTYShellExecutor'])assert.equal(ask(k),unknown);
        assert.doesNotMatch(ask('PeerEcho'),/macOS|peer-B/);
        await assert.rejects(async()=>call(scope,macEcho));
        assert.deepEqual(dispatch,[]);
    });
    // Check the reply returned through Core, not just the help function.
    pm.plugins.set('ToolQuery',JSON.parse(fs.readFileSync(BOX+'/Plugin/ToolQuery/plugin-manifest.json.block')));
    pm.serviceModules.set('ToolQuery',{module:query});
    const phone=await f.mobile();
    const topic=await f.define({ownerId:'other',config:{name:'other',model:'synthetic',
        systemPrompt:'{{VCPDynamicTools}}',streamOutput:false}});
    provider.setReply((_,res)=>{
        const content=provider.calls.length===1 ?
            ['<<<[TOOL_REQUEST]>>>','tool_name:「始」ToolQuery「末」,','targetTool:「始」'+winFile+'「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n') : 'done';
        res.end(JSON.stringify({choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}));
    });
    const work=await phone.call('/core/personal/'+topic.key+'/send',{requestId:randomUUID(),text:'file help'},202);
    await wait(()=>f.core.store.work(work.id)?.status==='completed','phone query');
    assert.equal(provider.calls.length,2);
    const returned=JSON.stringify(provider.calls[1].messages.at(-1));
    t.diagnostic(JSON.stringify({providerSawScope:returned.includes('目录授权为空'),selected:returned.includes(winFile),
        peerLeaked:returned.includes(macEcho),dispatchCount:dispatch.length}));
    assert.match(returned,/目录授权为空/);
    assert.ok(returned.includes(winFile));
    assert.doesNotMatch(returned,/macOS|peer-B|aaaaaaa/);
    assert.deepEqual(dispatch,[]);
    for(const state of ['unconfigured','invalid','unsupported','ready']){
        await a.register(state);
        await native.runCoreTurn(mobileTurn(),async()=>{
            const scope=pm.requestToolScope();
            const file=visibleKey(scope,'FileOperator','win32');
            assert.equal(file,winFile);
            const help=ask(file);
            t.diagnostic(JSON.stringify({state,help:help.slice(0,185)}));
            if(state==='unsupported') {
                assert.equal(scope.getPlugin(file).fileScope,undefined);
                assert.doesNotMatch(help,/目录授权|未安装|离线|无权/);
            } else if(state==='ready') {
                assert.match(help,/ListAllowedDirectories/);
                assert.doesNotMatch(help,/暂不可执行|目录授权/);
            } else {
                assert.match(help,state==='invalid'?/目录授权无效/:/尚未配置文件目录授权/);
                issueResults.push([help]);
            }
        });
    }
    grants(a,b);
    await native.runCoreTurn(mobileTurn(),async()=>{
        const scope=pm.requestToolScope();
        assert.equal(visibleKey(scope,'PeerEcho','darwin'),macEcho);
        await call(scope,macEcho);
        assert.deepEqual(dispatch,['B']);
        await b.register();
        assert.equal(ask(macEcho),unknown);
        await assert.rejects(async()=>call(scope,macEcho));
        assert.deepEqual(dispatch,['B']);
    });
    await native.runCoreTurn(mobileTurn(),async()=>{
        const scope=pm.requestToolScope();
        b.socket.close();await once(b.socket,'close');
        assert.equal(ask(macEcho),unknown);
        await assert.rejects(async()=>call(scope,macEcho));
        assert.deepEqual(dispatch,['B']);
    });
    t.diagnostic(JSON.stringify({revokedOrUnseen:unknown,dispatched:dispatch}));
    assert.match(unknown,/原因尚未确认.*mode=list/);
    assert.doesNotMatch(unknown,/未安装|离线|无权|macOS|peer-|__node_/);
    for(const help of issueResults.flat()){
        assert.match(help,/目录授权/);
        assert.match(help,/核对/);
        assert.doesNotMatch(help,/aaaaaaa|未安装|离线/);
    }
    assert.match(choices,/Windows/);assert.match(choices,/macOS/);
    assert.ok(choices.includes(macEcho));assert.match(choices,/完整名称/);
});
