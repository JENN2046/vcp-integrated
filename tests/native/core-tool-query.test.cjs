'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { BOX, host, localProvider, coreFixture, wait } = require('./fixtures/coreSingleHarness.cjs');
const native = require(BOX+'/modules/requestExecutionContext');
const jev = require(BOX+'/modules/jevToolCallExp');
const query = require(BOX+'/Plugin/ToolQuery');
const registry = require(BOX+'/modules/dynamicToolRegistry');
const manifest = folder => JSON.parse(require('node:fs').readFileSync(BOX+'/Plugin/'+folder+'/plugin-manifest.json.block'));
const demo = (name, marker) => ({name, displayName:name,pluginType:'synchronous',entryPoint:{command:'unused'},
    description:'short', capabilities:{invocationCommands:[{commandIdentifier:'list',description:marker,example:'sample'}]}});

test('ToolQuery performs local JEV lookup only, including aliases, ambiguity and unavailable targets',async()=>{
    const plugins=new Map([['BilibiliFetch',manifest('BilibiliFetch')],['SciCalculator',manifest('SciCalculator')],
        ['Blocked',{...demo('Blocked','private'),agentCallable:false}]]);
    query.initialize({}, {pluginManager:{plugins}});
    const admissions=[];
    const [action]=await jev.plan('我想｛查询指令｝ `B站获取`',{args:{valet:'Kerr'}},(names,auth)=>admissions.push({names,auth}));
    assert.equal(action.name,'ToolQuery');
    assert.ok(admissions.length>0 && admissions.every(a=>a.auth.localOnly&&a.names.join()==='ToolQuery'));
    assert.equal(action.args.valet,'Kerr');
    assert.match(query.processToolCall(action.args), /BilibiliFetch/);
    assert.match(query.processToolCall({targetTool:'SciCalculator'}), /expression/);
    assert.doesNotMatch(query.processToolCall({targetTool:'Blocked'}),/private/);
    assert.match(query.processToolCall({targetTool:'does-not-exist'}), /未找到/);
    plugins.set('OneTool',demo('OneTool','first'));plugins.set('One_Tool',demo('One_Tool','second'));
    assert.match(query.processToolCall({targetTool:'one-tool'}), /歧义/);
    await assert.rejects(jev.plan('{查询指令} `A` `B`'));
});

test('ToolQuery indexes long help inside the request scope and retains exact and full help',()=>{
    const chrome=JSON.parse(require('node:fs').readFileSync(BOX+'/Plugin/ChromeBridge/plugin-manifest.json.block'));
    const plugins=new Map([[chrome.name,chrome],['Hidden',{...chrome,name:'Hidden',agentCallable:false}]]);
    query.initialize({}, {pluginManager:{plugins:new Map([['Private',chrome]]),requestToolScope:()=>({plugins})}});
    const ask=opts=>query.processToolCall({targetTool:chrome.name,...opts});
    const index=ask({});
    assert.equal(index,ask({detail:'index'}));
    assert.match(index,/指令目录.*open_url/);
    assert.match(index,/targetCommand/);
    assert.doesNotMatch(index,/TOOL_REQUEST|调用示例|https:/);
    const full=ask({detail:'full'});
    const cmds=chrome.capabilities.invocationCommands;
    assert.equal(full.match(/^## /gm).length,cmds.length);
    for(const c of cmds) assert.ok(index.includes(c.command));
    assert.ok(index.length<full.length/10);
    const exact=ask({targetCommand:' OPEN_URL '});
    assert.equal(exact,ask({targetCommand:'open_url',detail:'full'}));
    assert.equal(exact.match(/^## /gm).length,1);
    assert.match(exact,/browserTarget/);
    assert.match(exact,/调用示例/);
    assert.doesNotMatch(exact,/close_chrome/);
    assert.match(ask({targetCommand:'typo'}),/未找到该指令.*\n[\s\S]*open_url/);
    assert.match(ask({detail:'unexpected'}),/只接受/);
    for(const detail of ['full','index']){
        assert.match(ask({targetTool:'Private',detail}),/未找到/);
        assert.doesNotMatch(ask({targetTool:'Hidden',detail}),/open_url/);
    }
});

test('ToolQuery avoids extra calls for short tools and never truncates long single commands',()=>{
    const one={commandIdentifier:'Only',description:'A'.repeat(5000),invocation:{command:'real'}};
    const plugin={name:'Tool',capabilities:{invocationCommands:[one]}};
    query.initialize({},{pluginManager:{plugins:new Map([[plugin.name,plugin]])}});
    const ask=opts=>query.processToolCall({targetTool:plugin.name,...opts});
    assert.ok(ask({}).includes(one.description));
    assert.equal(ask({targetCommand:'real'}),ask({detail:'full'}));
    assert.doesNotMatch(ask({detail:'index'}),/AAAA/);
    one.description='first';
    plugin.capabilities.invocationCommands.push({command:'Other',description:'second'});
    assert.match(ask({}),/first[\s\S]*second/);
    assert.doesNotMatch(ask({detail:'index'}),/first|second/);
});

test('light list ignores system and past reply keywords, honors directives, never cuts an example in half',async()=>{
    const r=new registry.DynamicToolRegistry();
    const pm={sourceServerId:'local',plugins:new Map([['Sample',demo('Sample','LONG_DETAIL'.repeat(200))]])};
    Object.assign(r.config,{maxExpandedPlugins:0,maxInjectionChars:1000});
    const render=(user,sys='{{VarToolList}} {{VCPForumLister}}')=>r.buildInjection({pluginManager:pm,
        messages:[{role:'system',content:sys},{role:'assistant',content:'list Sample'},{role:'user',content:user}]});
    const brief=await render('你好');
    assert.match(brief,/Sample/);assert.doesNotMatch(brief,/Expanded tool usage/);
    const limited=await render('[[VCPDynamicTools:tool=Sample]]');
    assert.doesNotMatch(limited,/LONG_DETAIL/);assert.match(limited,/omitted/);
    r.config.maxInjectionChars=10000;
    assert.match(await render('你好','[[VCPDynamicTools:tool=Sample]]'),/LONG_DETAIL/);
    assert.equal(r.catalog.size,0);
});

test('paired desktops with the same tool name see and resolve only their own registration, including after reconnect',async t=>{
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
    registry.config.maxExpandedPlugins=0;
    async function connect(label){
        const pair=await f.pair('desktop',['read','execute','config','distributed-node']);
        const headers={authorization:'Bearer '+pair.token,'x-vcp-core-storage-id':f.core.store.storageId};
        const ticket=await (await f.request('/core/api/personal/ws-ticket',{headers,body:{channel:'distributed'}})).json();
        const socket=new (require(BOX+'/node_modules/ws'))(f.endpoint.replace('https:','wss:')+ticket.wsPath,{
            ca:f.certificate,headers:{Origin:f.endpoint,'X-VCP-WS-Ticket':ticket.ticket}});
        sockets.push(socket);
        await once(socket,'open');
        socket.on('message',raw=>{
            const frame=JSON.parse(raw);
            if(frame.type==='execute_tool')socket.send(JSON.stringify({type:'tool_result',data:{
                requestId:frame.data.requestId,status:'success',result:label
            }}));
        });
        const target={workspace:'personal',storageId:f.core.store.storageId,deviceId:pair.deviceId};
        async function register(marker){
            socket.send(JSON.stringify({type:'register_tools',data:{tools:[demo('Common',marker),demo(label,marker)]}}));
            await wait(()=>hub.getCoreDesktopManifests(target)?.get('Common')?.capabilities.invocationCommands[0].description===marker,'scoped registration');
        }
        await register(label);
        const scope={notificationTarget:target,toolBindings:pm.captureToolBindings(target)};
        return {headers,scope,socket,register};
    }
    const a=await connect('FirstOnly'),b=await connect('SecondOnly');
    assert.notEqual(a.scope.toolBindings.Common,b.scope.toolBindings.Common);
    for(const [client,own,other] of [[a,'FirstOnly','SecondOnly'],[b,'SecondOnly','FirstOnly']]){
        await native.runCoreTurn(client.scope,async()=>{
            const result=query.processToolCall({targetTool:'Common'});
            assert.ok(result.includes(own)&&!result.includes(other));
            assert.equal(pm.getPlugin('Common').registrationId,client.scope.toolBindings.Common);
            assert.equal(pm.getPlugin(other),undefined);
        });
        const invoke=()=>pm.processToolCall('Common',{},null,null,{toolCallRecordHandle:{id:randomUUID()}});
        const reply=await native.runCoreTurn({...client.scope,workspace:'personal',workId:randomUUID(),
            signal:AbortSignal.timeout(3500),fence(){},observe(){},bridge:{onToolDispatch(){},onToolSettled(){}}},invoke);
        assert.ok(JSON.stringify(reply).includes(own));
        const topic=await f.define({ownerId:own,config:{name:own,model:'synthetic',streamOutput:false,systemPrompt:'{{VCPDynamicTools}}'}});
        const res=await f.request('/core/api/personal/'+topic.key+'/send',{headers:client.headers,body:{text:'hello',requestId:randomUUID()}});
        const work=await res.json();assert.equal(res.status,202);
        await wait(()=>f.core.store.work(work.id)?.status==='completed','scoped core turn');
        const prompt=JSON.stringify(provider.calls.at(-1).messages);
        assert.ok(prompt.includes(own)&&!prompt.includes(other));
        assert.match(prompt,/TopicMemo/);
        assert.equal(JSON.parse(f.core.store.work(work.id).frozen_config_json).toolBindings.Common,client.scope.toolBindings.Common);
    }
    await a.register('Reconnected');
    native.runCoreTurn(a.scope,()=>assert.match(query.processToolCall({targetTool:'Common'}),/未找到/));
    a.socket.close();await once(a.socket,'close');
    native.runCoreTurn(a.scope,()=>assert.equal(pm.getPlugin('Common'),undefined));
});

test('brief preserves source and names across classification changes, only explicit help expands',async()=>{
    const r=new registry.DynamicToolRegistry();
    const a={...demo('FileOperator','FILE_DETAIL'),displayName:'[云端] 文件操作',isDistributed:true,serverId:'mac'};
    const b={...demo('Alpha','OTHER_DETAIL'),displayName:'Alpha别名'};
    const pm={sourceServerId:'mac',plugins:new Map([[a.name,a],[b.name,b]])};
    Object.assign(r.config,{maxExpandedPlugins:0,maxInjectionChars:10000});
    const render=text=>r.buildInjection({pluginManager:pm,messages:[{role:'user',content:text}]});
    const brief=await render('继续');
    assert.match(brief,/\nAlpha short\n\[云端\] FileOperator short$/);
    for (const [platform, label] of [['win32','Windows'], ['darwin','Mac'], ['linux','Linux']]) {
        a.platform=platform;
        const scoped=await render('继续');
        assert.ok(scoped.endsWith('\nAlpha short\n'+label+'本机 FileOperator short'));
        assert.doesNotMatch(scoped,/FILE_DETAIL|OTHER_DETAIL/);
    }
    delete a.platform;
    assert.doesNotMatch(brief,/别名|文件操作|_DETAIL/);
    r.categories.set('local:Alpha',{categories:['zzz','ccc'],brief:'short'});
    r.categories.set('distributed:mac:FileOperator',{categories:['aaa'],brief:'short'});
    for (const text of ['FileOperator 读取 /Alpha/list.png，识别显示的数字。','请列出 FileOperator 读取的文件','display full list FileOperator','FileOperator 参数齐全，只显示结果','继续']) {
        assert.equal(await render(text),brief);
    }
    for (const text of ['展开 FileOperator','显示 FileOperator 的完整参数','FileOperator 怎么用','show usage for FileOperator','[[VCPDynamicTools:tool=FileOperator]]']) {
        const full=await render(text);
        assert.match(full,/FILE_DETAIL/);
        assert.doesNotMatch(full,/OTHER_DETAIL/);
    }
});

test('catalog, compact batches and full help always use the scoped native registry',()=>{
    const plugins=new Map([['Allowed',demo('Allowed','A_VISIBLE')],['Other',{...demo('Other','REMOTE'),isDistributed:true}],
        ['Hidden',{...demo('Hidden','HIDDEN'),agentCallable:false}]]);
    query.initialize({}, {pluginManager:{plugins:new Map([['Private',demo('Private','GLOBAL')]]),requestToolScope:()=>({plugins})}});
    const ask=query.processToolCall;
    assert.match(ask({mode:'list',query:'allowed'}),/Allowed/);
    assert.doesNotMatch(ask({mode:'catalog',origin:'cloud'}),/Allowed|Hidden|Private/);
    assert.match(ask({mode:'catalog',origin:'cloud'}),/Other/);
    const batch=ask({mode:'inf',targetTools:'["Allowed","allowed","Private","Hidden","Other"]'});
    assert.equal(batch.match(/### Allowed/g)?.length,1);
    assert.match(batch,/Other/);
    assert.doesNotMatch(batch,/GLOBAL|HIDDEN/);
    assert.match(ask({targetTools:'Allowed，Other',mode:'full'}),/A_VISIBLE[\s\S]*REMOTE/);
    assert.match(ask({targetTools:Array.from({length:26},(_,i)=>'A'+i)}),/前 25/);
});

test('native Inf placeholders resolve against the same request catalog as ToolQuery, once',async t=>{
    const pm=require(BOX+'/Plugin'),{replaceOtherVariables}=require(BOX+'/modules/messageProcessor');
    const {createNodeToolScope}=require(BOX+'/modules/nodeToolScope');
    const manager=Object.assign(Object.create(pm),{plugins:new Map([
        ['LocalOne',demo('LocalOne','LOCAL_MARK')],['Blocked',{...demo('Blocked','PRIVATE_MARK'),agentCallable:false}],
        ['OtherNode',{...demo('OtherNode','OTHER_MARK'),isDistributed:true,registrationId:'stale'}]])});
    await native.runCoreTurn({toolBindings:{}},async()=>{
        const view=createNodeToolScope(manager);
        assert.equal(view.getPlugin('OtherNode'),undefined);
        assert.equal(view.getPlugin('Blocked'),undefined);
        assert.ok(view.getPlugin('LocalOne'));
        const pluginManager={requestToolScope:()=>view,getResolvedPluginConfigValue:()=>undefined};
        query.initialize({},{pluginManager});
        const ctx={pluginManager,deferStaticPluginPlaceholders:true,cachedEmojiLists:new Map(),
            expandedGlobalPlaceholders:new Set(),expandedVcpTools:new Set()};
        const render=text=>replaceOtherVariables(text,'fixture','system',ctx);
        const catalog=await render('{{InfCatalog}}{{InfCatalog}}');
        assert.equal(catalog,query.processToolCall({mode:'list'}));
        assert.match(catalog,/LocalOne/);
        const info=await render('{{InfLocalOne}}');
        assert.match(info,/LOCAL_MARK/);
        assert.equal(await render('{{InfAllTools}}'),info);
        assert.doesNotMatch(catalog+info,/OTHER_MARK|PRIVATE_MARK/);
        assert.equal(await render('{{InfCatalog}}{{InfAllTools}}{{InfLocalOne}}'),'');
    });
});

test('one native catalog per agent turn, no replacement or new device after admission',async()=>{
    const pm=require(BOX+'/Plugin');
    const name='FixtureGauge';
    const original=demo(name,'first');
    const manager=Object.assign(Object.create(pm),{
        plugins:new Map([[name,original]]),serviceModules:new Map([[name,{module:{}}]]),
        async processToolCall(key,args,ip,source,options){
            this.serviceModules.set(key,{module:{}});
            options.assertTarget();
            assert.fail('a replacement service must not receive a pending approval');
        }
    });
    let view;
    await native.runCoreTurn({workId:'one'},async()=>{
        view=manager.requestToolScope();
        assert.equal(view,manager.requestToolScope());
        assert.equal(view,view.requestToolScope());
        await assert.rejects(view.processToolCall(name,{}),{code:'TOOL_NOT_SENT'});
        manager.plugins.set('Late',demo('Late','late'));
        manager.plugins.set(name,demo(name,'replacement'));
        assert.equal(view.getPlugin('Late'),undefined);
        assert.throws(()=>view.assertTarget(name),{code:'TOOL_NOT_SENT'});
        assert.throws(()=>view.assertTarget('Late'),{code:'CORE_NATIVE_CAPABILITY_DENIED'});
    });
    await native.runCoreTurn({workId:'two'},async()=>{
        const next=manager.requestToolScope();
        assert.notEqual(next,view);
        assert.ok(next.getPlugin('Late'));
        next.assertTarget(name);
    });
});

// INT-008: use actual device manifests, never the command implementations.
const desktopHelp = name => require('../../apps/desktop/VCPDistributedServer/Plugin/'+name+'/plugin-manifest.json');
for (const [name, command, required, optional, detail] of [
    ['ProjectForge', 'Bash', ['projectId','script'], ['workdir','timeoutMs','maxBytes'], /projectId、script 必填/],
    ['ProjectForge', 'MoveCode', ['projectId','from','reason'], ['to','after','before','indent'], /projectId、from、reason 必需/],
    ['ProjectForge', 'Query', ['projectId','code'], ['timeoutMs'], /projectId、code 必填/],
    ['ProjectForge', 'EvalSymbol', ['projectId','path'], ['symbol','pick','line','args','kwargs','setup','testPick','features','timeoutMs'], /必需 projectId、path/],
    ['ProjectForge', 'CopyCode', ['projectId','from','reason'], ['to','after','before','indent'], /参数与 MoveCode 相同/],
    ['TopicMemo', 'GetTopicContent', ['topic_id'], ['maid','tail','startSeq','endSeq','maxCharsPerTurn','includeTools'], /\x60topic_id\x60[^\n]*必需/],
    ['TopicMemo', 'ListTopics', ['maid'], ['query','unreadOnly','limit','offset'], /\x60maid\x60[^\n]*必需/],
]) {
    test('INT-008 compact and detailed help agree for '+name+'.'+command, () => {
        const plugin=desktopHelp(name);
        const plugins=new Map([[name,plugin]]);
        query.initialize({}, {pluginManager:{plugins,requestToolScope:()=>({plugins})}});
        const ask=opts=>query.processToolCall(opts);
        const full=ask({targetTool:name,targetCommand:command});
        assert.match(full, detail);
        for (const args of [{targetTool:name},{targetTools:name+',ToolQuery'}]) {
            const compact=ask({...args,mode:'inf'});
            const line=compact.split('\n').find(s=>s.startsWith('- '+command+'('));
            assert.ok(line,command);
            const fields=line.split('(')[1].split(')')[0].split(', ').map(s=>s.split(':')[0]);
            assert.deepEqual(fields.filter(f=>!f.endsWith('?')),required);
            for(const opt of optional)assert.ok(fields.includes(opt+'?'),opt);
            assert.ok(!fields.includes('command') && !fields.includes('tool_name'));
        }
    });
}

test('INT-008 unrelated maid signatures stay filtered and no out-of-scope owner is exposed',()=>{
    const {compileInfPlugin}=require(BOX+'/modules/manifestContractCompiler');
    const topic=desktopHelp('TopicMemo');
    const renamed={...topic,name:'Other'};
    assert.doesNotMatch(compileInfPlugin(renamed).infText,/ListTopics\([^)]*\bmaid\??:/);
    const plugins=new Map([['TopicMemo',topic]]);
    query.initialize({}, {pluginManager:{plugins,requestToolScope:()=>({plugins:new Map()})}});
    assert.doesNotMatch(query.processToolCall({targetTool:'TopicMemo',mode:'inf'}),/ListTopics\(/);
});
