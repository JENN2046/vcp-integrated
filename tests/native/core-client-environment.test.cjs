'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {once}=require('node:events');
const {CHAT,BOX,host,localProvider,coreFixture,wait}=require('./fixtures/coreSingleHarness.cjs');
const {forOwner}=require('../../apps/server/core/clientEnvironment');

function sample(t){
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'viewer-'));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    const dir=path.join(root,'profile');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir,'settings.json'),JSON.stringify({currentThemeMode:'dark',currentTheme:'Sample',
        enableDistributedServer:true,userName:'private-test',vcpServerUrl:'private-test',vcpLogKey:'private-test'}));
    const file=path.join(root,'viewer.js');
    fs.copyFileSync(CHAT+'/VCPDistributedServer/Plugin/ChatRoomViewer/ChatRoomViewer.js',file);
    const read=()=>JSON.parse(require('node:child_process').execFileSync(process.execPath,[file],{
        env:{SystemRoot:process.env.SystemRoot,NODE_PATH:BOX+'/node_modules',HOME:root,USERPROFILE:root,
            VCPCHAT_R3_ISOLATED:'1',VCPCHAT_APP_DATA_DIR:dir},timeout:8000,encoding:'utf8'}));
    const values=read();
    assert.equal(Object.keys(values).length,7);
    assert.doesNotMatch(JSON.stringify(values),/private-test|history\.json/);
    assert.equal(JSON.parse(values['{{VCPChatTheme}}']).mode,'dark');
    fs.renameSync(dir,path.join(root,'AppData'));
    assert.equal(JSON.parse(read()['{{VCPChatStatus}}']).settingsUnavailable,true);
    const status=JSON.parse(values['{{VCPChatStatus}}']);
    assert.equal(status.platform,process.platform);
    if(process.platform!=='win32')values['{{VCPChatStatus}}']=JSON.stringify({...status,platform:'win32'});
    return values;
}

test('isolated ChatRoomViewer reaches only the active owner on the paired desktop',async t=>{
    const placeholders=sample(t);
    placeholders['{{VCPChatTheme}}']=JSON.stringify({mode:'system',effectiveMode:'dark',currentTheme:'Sample'});
    const hub=require(BOX+'/WebSocketServer');
    const provider=await localProvider(t);
    const {chat,pluginManager:pm}=host(provider,{webSocketServer:hub});
    pm.scopedChatRoomViewer=true;
    pm.preprocessorOrder.push('$StaticPlaceholderInjection');
    pm.setWebSocketServer(hub);
    const f=await coreFixture(t,chat,{jevService:null});
    f.core.clientEnvironment=forOwner(f.core,'nobao');
    hub.initialize(f.server,{coreWsAccess:f.core.remote,vcpKey:'fixture-only',heartbeatEnabled:false});
    hub.setPluginManager(pm);
    t.after(()=>hub.shutdown());
    const pair=await f.pair('desktop',['read','execute','config','distributed-node']);
    const headers={authorization:'Bearer '+pair.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const ticket=await (await f.request('/core/api/personal/ws-ticket',{headers,body:{channel:'distributed'}})).json();
    const ws=new (require(BOX+'/node_modules/ws'))(f.endpoint.replace('https:','wss:')+ticket.wsPath,{
        ca:f.certificate,headers:{Origin:f.endpoint,'X-VCP-WS-Ticket':ticket.ticket}});
    t.after(()=>ws.terminate());
    await once(ws,'open');
    ws.send(JSON.stringify({type:'register_tools',data:{tools:[{name:'ChatRoomViewer',pluginType:'static',entryPoint:{command:'node viewer.js'}}]}}));
    ws.send(JSON.stringify({type:'update_static_placeholders',data:{placeholders}}));
    await wait(()=>pm.staticPlaceholderValues.has('{{VCPChatStatus}}'),'viewer registration');
    const snapshot=deviceId=>f.core.clientEnvironment({agentId:'nobao',deviceId,personal:true}).desktop;
    const sampleRecord=hub.getCoreDesktopManifests({storageId:f.core.store.storageId,
        workspace:f.core.workspace,deviceId:pair.deviceId}).get('ChatRoomViewer').desktopSample;
    const original=sampleRecord.status;
    // A newer global sample from another desktop cannot replace this one.
    pm.staticPlaceholderValues.set('{{VCPChatStatus}}',{serverId:'other',value:'{}'});
    for(const [platform,label] of [['win32','Windows'],['darwin','macOS'],['linux','Linux']]){
        sampleRecord.status=JSON.stringify({...JSON.parse(original),platform});
        assert.equal(snapshot(pair.deviceId).status.platform,label);
        assert.equal(snapshot('other'),null);
    }
    sampleRecord.status=JSON.stringify({...JSON.parse(original),platform:'constructor'});
    assert.equal(snapshot(pair.deviceId),null);
    sampleRecord.status=JSON.stringify({...JSON.parse(original),platform:'darwin'});
    assert.equal(snapshot(pair.deviceId).theme.mode,'system');
    assert.equal(snapshot(pair.deviceId).theme.effectiveMode,'dark');
    assert.equal(snapshot('other'),null);
    const define=ownerId=>f.define({ownerId,config:{name:ownerId,model:'synthetic',streamOutput:false,systemPrompt:'Fixture. {{VCPChatTheme}} {{VCPChatSessionWatcher}}'}});
    const current=await define('nobao'),other=await define('other');
    async function send(topic){
        const res=await f.request('/core/api/personal/'+topic.key+'/send',{headers,body:{text:'hello',requestId:require('node:crypto').randomUUID()}});
        const work=await res.json();
        assert.ok(res.ok,work.error?.code);
        await wait(()=>f.core.store.work(work.id)?.status==='completed','chat reply');
        return JSON.stringify(provider.calls.at(-1).messages);
    }
    const first=await send(current);
    assert.match(first,/Sample/);
    assert.match(first,/OneRing/);
    assert.doesNotMatch(first,/private-test|\{\{Time\}\}|\{\{Date\}\}/);
    assert.doesNotMatch(await send(other),/Sample|当前环境/);
    assert.match(await send(current),/sinceLastSeconds/);
    sampleRecord.status=JSON.stringify({platform:'win32',timestamp:new Date(0).toISOString()});
    assert.equal(snapshot(pair.deviceId),null);
    ws.close();
    await once(ws,'close');
    assert.equal(snapshot(pair.deviceId),null);
});

test('current topic elapsed times ignore status notices and never borrow another turn’s timestamp', t=>{
    const now=Date.parse('2026-12-19T18:45:37+08:00');
    t.mock.method(Date,'now',()=>now);
    const view=forOwner({runner:{chat:{config:{}}},store:{}},'nobao');
    const user={role:'user',id:'before',timestamp:now-3013000};
    const notice={role:'assistant',id:'notice',missingReplyNotice:true,timestamp:now-1673000};
    const current={role:'user',id:'incoming',timestamp:now};
    const run=history=>view({agentId:'nobao',deviceId:'fixture',history,work:{id:'work',user_message_id:'incoming'},config:{}});
    const one=run([user,notice,current]);
    assert.equal(one.session.previousMessages,1);
    assert.equal(one.elapsed.sinceLastSeconds,3013);
    assert.equal(one.elapsed.lastRole,'user');
    assert.equal(Date.parse(one.elapsed.lastUserAt),user.timestamp);
    assert.equal(one.elapsed.lastAssistantAt,null);
    const invalid=run([user,{role:'assistant',id:'reply',timestamp:now+1000},notice,current]);
    assert.equal(invalid.elapsed.lastAt,null);
    assert.equal(invalid.elapsed.sinceLastSeconds,null);
    assert.equal(run([notice,current]).elapsed,null);
});

test('clock and WeatherInfoNow separate actual observations from forecasts, stale data and foreign caches',t=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'viewer-weather-'));
    const old={...process.env};
    t.after(()=>{
        for(const key of ['VCP_WEATHER_CACHE_DIR','REPORT_TIMEZONE']){
            if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];
        }
        fs.rmSync(root,{recursive:true,force:true});
    });
    process.env.VCP_WEATHER_CACHE_DIR=root;
    process.env.REPORT_TIMEZONE='Asia/Shanghai';
    const pm={getPlugin:()=>({pluginType:'static'}),getResolvedPluginConfigValue:(_,k)=>k==='VarCity'?'广州':'uapi'};
    const sample=forOwner({store:{},runner:{chat:{config:{pluginManager:pm}}}},'nobao');
    const now=Date.parse('2026-12-24T07:12:39Z');
    const read=()=>sample({agentId:'nobao',deviceId:'test',personal:true,now});
    assert.equal(read().now,'2026-12-24T15:12:39.000+08:00');
    assert.equal(read().local,'星期四下午');
    assert.equal(read().weather,null);
    const iso=new Date(now).toISOString();
    const obs={obsTime:iso,temp:'0',text:'阴'};
    const write=extra=>fs.writeFileSync(path.join(root,'weather_cache.json'),JSON.stringify({
        requestedCity:'广州',city:'广州市',provider:'uapi',lastUpdate:iso,sourceUpdatedAt:iso,now:obs,
        hourly:[{fxTime:iso,text:'小雨'}],...extra}));
    write({});
    assert.deepEqual(read().weather,{city:'广州市',source:'uapi',celsius:0,conditions:'阴',observedAt:read().now});
    for(const bad of [{now:null},{requestedCity:'异地'},{provider:'qweather'},{now:{...obs,text:'{{Time}}'}},
        {now:{...obs,obsTime:new Date(now-4*3600000).toISOString()}}]){
        write(bad);
        assert.equal(read().weather,null);
    }
});
