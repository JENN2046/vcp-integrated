'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID, randomBytes, generateKeyPairSync, sign } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { BOX, CHAT, coreFixture, host, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');

for(const [mode,title] of [['branch','S7 formal branch + peer approval + new reader + persisted response'],['late','S7 stale peer receipt + restart + new reader + no replay']]) test(title, { timeout: 30000 }, async t => {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider);
    t.after(() => pluginManager.toolApprovalManager.shutdown());
    const hub = require(BOX + '/WebSocketServer');
    const WebSocket = require(BOX + '/node_modules/ws');
    const { sendCoreApproval } = require(CHAT + '/modules/services/coreWsClient.cjs');
    chat.config.webSocketServer = hub;
    pluginManager.setWebSocketServer(hub);
    const f = await coreFixture(t, chat, { jevService: null, modelCatalog: async () => [] });
    const { core } = f;
    hub.initialize(f.server, { coreWsAccess: core.remote, vcpKey: 'fixture-only', heartbeatEnabled: false });
    hub.setPluginManager(pluginManager);
    const sockets = [];
    // close native sockets before the fixture closes its HTTPS server.
    t.after(() => hub.shutdown());
    async function connect(scopes, channel) {
        const paired = await f.pair('desktop', ['read','execute', ...scopes]);
        const res = await f.request('/core/api/personal/ws-ticket', {
            headers: { authorization: 'Bearer ' + paired.token, 'x-vcp-core-storage-id': core.store.storageId },
            body: { channel }
        });
        assert.equal(res.status, 200);
        const ticket = await res.json();
        const ws = new WebSocket(f.endpoint.replace('https:', 'wss:') + ticket.wsPath, {
            ca: f.certificate, headers: { Origin: f.endpoint, 'X-VCP-WS-Ticket': ticket.ticket }
        });
        ws.coreWs = true;
        ws.deviceId = paired.deviceId;
        sockets.push(ws);
        await once(ws, 'open');
        return ws;
    }
    try {
        const receiver = await connect(['notifications'], 'vcplog');
        const approver = await connect(['notifications','approve-tools'], 'vcplog');
        const node = await connect(['distributed-node'], 'distributed');
        const name = 'CoreWsReviewEcho';
        node.send(JSON.stringify({ type: 'register_tools', data: { tools: [
            { name, pluginType: 'synchronous', entryPoint: { command: 'fixture' }, description: 'Synthetic echo' }
        ] } }));
        await wait(() => pluginManager.getPlugin(name)?.isDistributed, 'real native registration');
        const qualified=!['phone','branch'].includes(mode);
        const routeName=qualified?name+'__node_'+require('node:crypto').createHash('sha256').update(node.deviceId).digest('hex').slice(0,16):name;
        const grant=ids=>fs.writeFile(path.join(f.directory,'native-capability-grants.json'),JSON.stringify({
            workspace:f.workspace,version:2,agents:{fixture:{'distributed-node':ids}}
        }),{mode:0o600});
        if(qualified)await grant([node.deviceId]);
        const loss=['field','agent','malformed','workspace','file'].includes(mode);
        let otherExecutions=0;
        if(loss){
            // With two nodes the old qualified name still exists in the legacy catalog.
            const other=await connect(['distributed-node'],'distributed');
            other.on('message',raw=>{
                const frame=JSON.parse(raw);
                if(frame.type!=='execute_tool')return;
                otherExecutions++;
                other.send(JSON.stringify({type:'tool_result',data:{requestId:frame.data.requestId,status:'success',result:'unexpected'}}));
            });
            other.send(JSON.stringify({type:'register_tools',data:{tools:[
                {name,pluginType:'synchronous',entryPoint:{command:'other'},description:'second echo'}
            ]}}));
            await wait(()=>hub.getCoreDesktopManifests({deviceId:other.deviceId,workspace:f.workspace,
                storageId:core.store.storageId})?.has(name),'second qualified recipient');
        }
        const policy = pluginManager.toolApprovalManager;
        const getDecision = policy.getApprovalDecision.bind(policy);
        t.mock.method(policy, 'getApprovalDecision', (toolName, args) => toolName === name
            ? { requiresApproval: true, notifyAiOnReject: true, matchedRule: name }
            : getDecision(toolName, args));
        let executions = 0;
        const replace=async()=>{
            const prior=pluginManager.getPlugin(name);
            node.send(JSON.stringify({type:'register_tools',data:{tools:[
                {name,pluginType:'synchronous',entryPoint:{command:'fixture2'},description:'replaced'}
            ]}}));
            await wait(()=>pluginManager.getPlugin(name)!==prior,'replacement');
        };
        node.on('message', async raw => {
            const frame = JSON.parse(raw);
            if (frame.type !== 'execute_tool') return;
            assert.equal(frame.data.toolName, name);
            assert.match(JSON.stringify(frame.data),/S7_PARAM/);executions++;
            if(mode==='late')await replace();
            node.send(JSON.stringify({ type: 'tool_result', data: { requestId: frame.data.requestId,
                status: 'success', result:'review echo completed S7_RESULT' } }));
        });
        const block = ['<<<[TOOL_REQUEST]>>>', 'tool_name:「始」' + routeName + '「末」,', 'probe:「始」S7_PARAM「末」','<<<[END_TOOL_REQUEST]>>>'].join('\n');
        provider.setReply((body, res) => {
            const content = provider.calls.length>1 ? 'final after approval' : block;
            res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
        });
        const parent = await f.define({ config: { name: 'Fixture', model: 'synthetic', systemPrompt: 'Synthetic only.', streamOutput: false } });
        const phone = await f.mobile();
        let route = parent.route;
        if (mode!=='phone') {
            core.store.ensureConversation(core.topic(core.local.actor,f.workspace,parent.key,'execute'));
            core.store.insertMessage({key:parent.key,id:'anchor',role:'user',content:'S7_AUTHORIZED'});
            core.store.insertMessage({key:parent.key,id:'later',role:'assistant',content:'S7_AFTER'});
            const foreign=await f.define({ownerId:'other'});
            core.store.ensureConversation(core.topic(core.local.actor,f.workspace,foreign.key,'execute'));
            core.store.insertMessage({key:foreign.key,id:'other',role:'user',content:'S7_FOREIGN'});
            const child=await phone.call('/core/'+f.workspace+'/topic-creation',{sourceKey:parent.key,
                requestId:randomUUID(),name:'Approval fixture',branchFrom:{messageId:'anchor',revision:1}});
            route='/core/'+f.workspace+'/'+child.key;
        }
        let request;
        approver.on('message', raw => {
            const frame = JSON.parse(raw);
            if (frame.type === 'tool_approval_request') request = frame.data;
        });
        const accepted = await phone.call(route + '/send', { requestId: 'phone-ws-review', text: 'S7_BODY' }, 202);
        await wait(() => request, 'actual pending approval');
        const workId = accepted.id || accepted.workId;
        assert.equal(request.workId, workId);
        assert.equal(core.store.work(workId).conversation_id,route.split('/').at(-1));
        assert.equal(request.workspace, 'personal');
        assert.equal(core.store.work(workId).principal.startsWith('mobile:'), true);
        assert.equal(executions, 0);
        const decision = { type: 'tool_approval_response', data: { requestId: request.requestId, approved: true } };
        assert.equal((await sendCoreApproval(receiver, decision)).code, 'WS_APPROVAL_FORBIDDEN');
        assert.equal(executions, 0);
        assert.equal(request.toolName,routeName);
        if(loss){
            const file=path.join(f.directory,'native-capability-grants.json');
            if(mode==='file')await fs.unlink(file);
            else await fs.writeFile(file,mode==='malformed'?'{' : JSON.stringify({
                version:2,workspace:mode==='workspace'?'wrong':f.workspace,agents:mode==='agent'?{}:{fixture:{}}
            }));
        }
        if(mode==='withdraw')await grant([]);
        if(mode==='replace')await replace();
        assert.equal((await sendCoreApproval(approver, decision)).accepted, true);
        if(qualified){
            await wait(()=>['completed','failed','review_required'].includes(core.store.work(workId)?.status),'settle stale call');
            const calls=core.store.db.prepare('SELECT status,plugin_name FROM work_invocations WHERE work_id=?').all(workId);
            assert.equal(otherExecutions,0);
            assert.equal(executions,mode==='late'?1:0);
            if(mode==='late'){
                assert.equal(core.store.work(workId).status,'review_required');
                assert.deepEqual(calls.map(v=>[v.plugin_name,v.status]),[[routeName,'unknown']]);
            }else{
                assert.equal(calls.length,0);
                assert.notEqual(core.store.work(workId).status,'review_required');
            }
            assert.equal((await sendCoreApproval(approver, decision)).accepted,false);
        } else {
        await wait(() => core.store.work(workId)?.status === 'completed', 'phone Work completes after remote approval');
        assert.equal(executions, 1);
        assert.equal((await sendCoreApproval(approver, decision)).accepted, false);
        assert.equal(executions, 1);
        assert.equal(core.store.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(workId).status, 'returned');
        assert.equal(provider.calls.length, 2);
        assert.match(JSON.stringify(provider.calls[1].messages),/review echo completed/);
        }
        const key=route.split('/').at(-1);
        const first=JSON.stringify(provider.calls[0].messages);
        assert.match(first,/S7_AUTHORIZED/);
        assert.match(first,/S7_BODY/);
        assert.doesNotMatch(JSON.stringify(provider.calls),/S7_AFTER|S7_FOREIGN/);
        const requests=provider.calls.length;
        const inv=()=>f.core.store.db.prepare('SELECT * FROM work_invocations WHERE work_id=?').all(workId);
        const original=inv();
        assert.equal(original.length,1);
        for(const socket of sockets)socket.terminate();
        await hub.shutdown();
        await f.restart();
        const read=await f.mobile(['read']);
        const messages=(await read.call(route+'/messages')).messages;
        const job=(await read.call(route+'/works')).works.find(x=>x.id===workId);
        assert.equal(job.status,mode==='late'?'review_required':'completed');
        assert.equal(messages.filter(m=>m.content==='S7_BODY').length,1);
        assert.equal(messages.filter(m=>m.role==='assistant'&&m.content.includes('final after approval')).length,mode==='late'?0:1);
        assert.doesNotMatch(JSON.stringify((await read.call(parent.route+'/messages')).messages),/S7_BODY|S7_PARAM|S7_RESULT/);
        const b=await f.desktop('new');
        const descriptor={...parent.descriptor,topicId:f.core.local.row(f.workspace,key).native_topic};
        const rows=(await b.runtime.coreSingle.history(descriptor)).history;
        assert.deepEqual(rows.map(m=>m.content),messages.map(m=>m.content));
        const works=await b.runtime.getExecutionStatus(descriptor);
        assert.equal(works.executions.find(e=>e.id===workId).state,job.status);
        const unknown=mode==='late';
        assert.equal(job.owner,false);
        assert.equal(job.tools.length,1);
        assert.equal(job.tools[0].id,original[0].id);
        assert.equal(job.tools[0].name,routeName);
        assert.equal(job.tools[0].status,original[0].status);
        assert.equal(job.recovery?.evidence,undefined);
        if(unknown){
            assert.equal(job.recovery.canRelease,false);
            assert.equal(job.recovery.canReconcile,false);
            const originalJob=(await phone.call(route+'/works')).works.find(w=>w.id===workId);
            assert.equal(originalJob.recovery.canRelease,true);
            assert.equal(originalJob.recovery.evidence[0].invocationId,original[0].id);
        }
        t.diagnostic(JSON.stringify({mode,sameInvocation:true,qualified:routeName.includes('__node_'),observerFields:Object.keys(job.tools[0]),observerCanRelease:job.recovery?.canRelease}));
        for(const op of ['release','cancel']){
            await read.call(route+'/works/'+workId+'/'+op,{requestId:randomUUID(),confirmed:true},403);
        }
        for(const suffix of ['/messages','/works','/works/'+workId+'/tasks','/works/'+workId+'/release','/works/'+workId+'/cancel','/receipt?requestId=phone-ws-review']){
            const res=await f.request('/mobile/api'+route+suffix,/release$|cancel$/.test(suffix)?{body:{confirmed:true,requestId:randomUUID()}}:{});
            assert.ok([401,403].includes(res.status),suffix+' '+res.status);
            assert.doesNotMatch(await res.text(),/S7_|final after approval/);
        }
        const old=(await phone.call(route+'/receipt?requestId=phone-ws-review')).executions[0];
        assert.ok([old.id,old.workId,old.executionId].includes(workId));
        assert.equal(executions,1);
        assert.equal(provider.calls.length,requests);
        assert.deepEqual(inv(),original);
        const db=f.core.store.db, hits={};
        const markers=['S7_BODY','S7_PARAM','S7_RESULT'];
        for(const {name} of db.prepare("select name from sqlite_master where type='table'").all()){
            if(!/^[a-zA-Z0-9_]+$/.test(name)) continue;
            for(const row of db.prepare('select * from "'+name+'"').iterate()){
                for (const [col,v] of Object.entries(row)) if(typeof v==='string')
                    for(const m of markers) if(v.includes(m))(hits[name+'.'+col]??=new Set()).add(m);
            }
        }
        t.diagnostic(JSON.stringify({mode,executions,status:job.status,requestMarkers:provider.calls.map(x=>['S7_AUTHORIZED',...markers].filter(m=>JSON.stringify(x.messages).includes(m))),sqlite:Object.fromEntries(Object.entries(hits).map(([k,v])=>[k,[...v]])),invocation:original[0].status}));
        assert.doesNotMatch(f.core.store.work(workId).frozen_config_json,/S7_BODY|S7_PARAM|S7_RESULT/);
        assert.doesNotMatch(JSON.stringify(original),/S7_BODY|S7_PARAM/);
        if(unknown)assert.equal(original[0].result_json,null);
        else assert.match(original[0].result_json,/S7_RESULT/);
        const log=new (require(BOX+'/node_modules/better-sqlite3'))(BOX+'/config/tool-call-records.sqlite3',{readonly:true});
        try{
            const row=log.prepare('SELECT * FROM tool_call_records WHERE id=?').get(original[0].record_id);
            const fields=Object.fromEntries(Object.entries(row||{}).map(([col,v])=>[col,markers.filter(m=>String(v).includes(m))]).filter(([,matches])=>matches.length));
            t.diagnostic(JSON.stringify({mode,toolLogMatched:!!row,fields,history:messages.map(m=>markers.filter(mark=>JSON.stringify(m).includes(mark))),workProjection:markers.filter(m=>JSON.stringify(job).includes(m))}));
            assert.doesNotMatch(JSON.stringify(job),/S7_BODY|S7_PARAM|S7_RESULT/);
        }finally{log.close()}
        await b.close();
    } finally {
        for (const ws of sockets) ws.terminate();
        await hub.shutdown();
    }
});
