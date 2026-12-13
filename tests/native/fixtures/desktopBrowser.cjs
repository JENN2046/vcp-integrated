'use strict';
const {BOX,CHAT,coreFixture,localProvider,host}=require('./coreSingleHarness.cjs');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const delay=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check,label,ms=9000){
    for(const start=Date.now();Date.now()-start<ms;){
        if(await check())return;
        await delay(35);
    }
    throw Error('TIMEOUT '+label);
}
async function setup(t){
    const provider=await localProvider(t);
    const {chat,pluginManager}=host(provider,{webSocketServer:require(BOX+'/WebSocketServer')});
    const bridge=require(BOX+'/Plugin/ChromeBridge/ChromeBridge');
    bridge.initialize({});
    pluginManager.plugins.set('ChromeBridge',{name:'ChromeBridge',pluginType:'hybridservice',communication:{protocol:'direct'}});
    pluginManager.serviceModules.set('ChromeBridge',{module:bridge});
    const f=await coreFixture(t,chat,{continuity:true});
    const hub=require(BOX+'/WebSocketServer');
    hub.setPluginManager(pluginManager);
    hub.initialize(f.server,{coreWsAccess:f.core.remote,heartbeatEnabled:true,heartbeatIntervalMs:150,vcpKey:'fixture-only'});
    const grant=await f.pair('desktop',['read','execute','config']);
    const admin=require(BOX+'/core/pairDevice').administer;
    const change=value=>admin({VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint},
        ['ws-grant',grant.deviceId,'browser-read',value]);
    const block=['<<<[TOOL_REQUEST]>>>','tool_name:「始」ChromeBridge「末」,','command:「始」get_page_info「末」,',
        'browserTarget:「始」desktop「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
    let responses=0,command=block;
    provider.setReply((body,res)=>{
        const text=JSON.stringify(body.messages);
        const content=text.includes('SHARED_FIXTURE_TEXT')?'Received the approved excerpt.':responses++===0?command:'No page content.';
        res.end(JSON.stringify({choices:[{message:{content},finish_reason:'stop'}]}));
    });
    const topics=new Map();
    for(const topicId of ['approved','different-device','revoked','denied','navigated','unapproved','switch','recovered','expiry','off-on','bad-input','lost-first','refreshed','cancelled','after-ack'])topics.set(topicId,await f.define({topicId}));
    const send=async(runtime,topicId,variant)=>{
        command=variant==='click'?block.replace('get_page_info','click'):
            variant==='extra'?block.replace('browserTarget:', 'extra:「始」ignored「末」,\nbrowserTarget:'):
            variant==='chain'?block.replace('command:', 'command1:'):block;
        responses=0;
        const {descriptor}=topics.get(topicId);
        const result=await runtime.coreSingle.send(descriptor,{id:randomUUID(),role:'user',content:'Read the approved page once.'});
        return result.serverSession.executionId;
    };
    const done=async id=>{
        const work=()=>f.core.store.work(id);
        await until(()=>['completed','failed','review_required','cancelled'].includes(work()?.status),'work');
        const calls=f.core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').all(id);
        return {status:work().status,calls:calls.map(c=>c.status),
            observations:f.core.runner.continuity.observations(id),reply:!!work().reply_message_id};
    };
    return {f,topics,resetProvider:()=>{responses=0;},grant,change,send,done,provider,bridge,async close(){bridge.shutdown();await hub.shutdown();}};
}
module.exports={setup,until,delay,BOX,CHAT};
