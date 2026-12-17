'use strict';

const test = require('node:test');
const {once} = require('node:events');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, realpathSync, symlinkSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const current = require('./fixtures/coreSingleHarness.cjs');

function fixtureAt(revision) {
    const root = mkdtempSync(join(tmpdir(), 'unified-compat-'));
    const tar = execFileSync('git', ['archive', revision, '--',
        'apps/server', 'apps/desktop/modules', 'apps/desktop/VCPDistributedServer', 'apps/desktop/package.json',
        'tests/native/fixtures/coreSingleHarness.cjs'], { cwd:resolve(__dirname, '../..'), maxBuffer:256*1024*1024 });
    execFileSync('tar', ['xf', '-', '-C', root], { input:tar });
    const server = join(root,'apps/server');
    for (const [source,target] of [[current.BOX,server],[current.CHAT,join(root,'apps/desktop')]]) {
        symlinkSync(realpathSync(join(source,'node_modules')),join(target,'node_modules'));
    }
    const dist = 'Plugin/NativeSync/mobile-dist';
    symlinkSync(realpathSync(join(current.BOX,dist)),join(server,dist));
    // Both fixtures resolve their own Core and desktop at import. Start with
    // the chosen fixture so all initial facts come from that revision.
    const previous = process.env.VCP_TEST_SERVER;
    process.env.VCP_TEST_SERVER = server;
    try { return require(join(root,'tests/native/fixtures/coreSingleHarness.cjs')); }
    finally { process.env.VCP_TEST_SERVER = previous; }
}

test('one R1.1 ledger survives unified upgrade, rollback and re-upgrade without replaying a held effect or notice',
    {skip:process.env.VCP_TEST_VERSION_ROLLBACK!=='1', timeout:60000}, async t=>{
    assert.ok(process.env.VCP_TEST_SERVER);
    const old = fixtureAt('baf349ddbc85e6f033605dcd1d3355fd360396ad');
    const Legacy = require(old.BOX+'/core/service').CoreService;
    const Unified = require(current.BOX+'/core/service').CoreService;
    assert.notEqual(Legacy,Unified);
    const provider = await old.localProvider(t);
    let effects=0;
    const frames=[];
    const legacy = old.host(provider,{webSocketServer:require(old.BOX+'/WebSocketServer')});
    const modern = current.host(provider,{webSocketServer:require(current.BOX+'/WebSocketServer')});
    let hub;
    t.after(async()=>{await hub?.shutdown();});
    const f = await old.coreFixture(t,legacy.chat,{recoveryAdvice:true,continuity:true});
    t.after(()=>{
        legacy.pluginManager.toolApprovalManager?.shutdown();
        require(old.BOX+'/modules/toolCallRecordStore').shutdown();
    });
    assert.ok(f.core instanceof Legacy);
    const held = await f.define({topicId:'held'});
    const free = await f.define({topicId:'sibling'});
    const enrollment=await f.pair('desktop',['read','execute','config','notifications']);
    const WebSocket=require(current.BOX+'/node_modules/ws');
    async function connect(client) {
        hub=client.chat.config.webSocketServer;
        hub.initialize(f.server,{coreWsAccess:f.core.remote,vcpKey:'fixture-only',heartbeatEnabled:false});
        hub.setPluginManager(client.pluginManager);
        const headers={authorization:'Bearer '+enrollment.token,'x-vcp-core-storage-id':f.core.store.storageId};
        const response=await f.request('/core/api/personal/ws-ticket',{headers,body:{channel:'vcplog'}});
        assert.equal(response.status,200);
        const {wsPath,ticket}=await response.json();
        const socket=new WebSocket(f.endpoint.replace('https:','wss:')+wsPath,
            {ca:f.certificate,headers:{Origin:f.endpoint,'X-VCP-WS-Ticket':ticket}});
        socket.on('message',data=>{
            const frame=JSON.parse(data);
            if(frame.data?.tool_name==='Core')frames.push(frame.data.message);
        });
        await once(socket,'open');
        socket.ping();
        await once(socket,'pong');
    }
    await connect(legacy);
    const owner = await f.desktop('owner',enrollment);
    const send = async (client,topic,content) => {
        const sent=await client.runtime.prepareSharedSend({descriptor:topic.descriptor,serverSession:true,
            message:{id:randomUUID(),role:'user',content}});
        return sent.serverSession.executionId;
    };
    const ordinary=await send(owner,free,'R1.1 history');
    await old.wait(()=>f.core.store.work(ordinary).status==='completed','R1.1 answer');
    const execution = require(old.BOX+'/modules/requestExecutionContext');
    const normal = legacy.chat.executeTurn.bind(legacy.chat);
    legacy.chat.executeTurn = async (...args) => {
        if (args[0].recoveryAdvice || effects) return normal(...args);
        execution.assertDispatch();
        const lost=Error('synthetic lost receipt');
        return execution.runToolInvocation({pluginName:'FixtureWriter',unconfirmedError:lost}, async ()=>{
            effects++;
            throw lost;
        });
    };
    const id=await send(owner,held,'keep original operation');
    await old.wait(()=>f.core.store.work(id).status==='review_required' && frames.length===1 &&
        !f.core.runner.advice.pending.size,'R1.1 held receipt and notice');
    await owner.close();
    await hub.shutdown();

    function snapshot() {
        const {store}=f.core, db=store.db;
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
        assert.ok(store.unresolved(id));
        return {
            storage:store.storageId,
            held:store.work(id),
            ordinary:store.work(ordinary),
            calls:db.prepare('SELECT * FROM work_invocations WHERE work_id=?').all(id),
            messages:db.prepare('SELECT * FROM messages WHERE conversation_id=? OR source_work_id=? ORDER BY created_seq').all(held.key,ordinary),
            changes:db.prepare('SELECT * FROM change_log WHERE conversation_id=? ORDER BY seq').all(held.key),
            receipts:db.prepare('SELECT * FROM idempotency_receipts WHERE op_id LIKE ? ORDER BY op_id').all('%notice_'+id)
        };
    }
    const expected=snapshot();
    assert.deepEqual(expected.calls.map(row=>row.status),['unknown']);
    // The additive migration cannot invent a target for an earlier invocation.
    // Keep strict equality for the entire upgraded record, including explicit NULL.
    assert.equal(Object.hasOwn(expected.calls[0],'effect_scope_json'),false);
    expected.calls[0].effect_scope_json=null;
    assert.equal(expected.held.reply_message_id,null);
    assert.equal(expected.receipts.length,3);
    assert.equal(JSON.parse(expected.receipts.find(r=>r.op_id==='device_notice_'+id).result_json).device,'queued');
    const notices=expected.messages.filter(row=>row.id==='notice_'+id);
    assert.equal(notices.length,1);
    assert.deepEqual(frames,[notices[0].content]);
    assert.equal(notices[0].source_work_id,null);
    assert.equal(expected.changes.filter(row=>row.message_id==='notice_'+id).length,1);
    const phone=await f.mobile();
    let newWork;
    for (const [Service,host,clientRoot] of [
        [Unified,modern,old.CHAT], [Legacy,legacy,current.CHAT], [Unified,modern,current.CHAT]
    ]) {
        await f.restart({chat:host.chat},Service);
        await connect(host);
        const client=await f.desktop('owner',undefined,clientRoot);
        try {
            assert.ok(f.core instanceof Service);
            const status=await client.runtime.getExecutionStatus(held.descriptor);
            const work=status.executions.find(row=>row.id===id);
            assert.equal(work.state,'review_required');
            assert.equal(work.owner,true);
            const page=await phone.call(held.route+'/messages');
            assert.equal(page.messages.filter(m=>m.id==='notice_'+id).length,1);
            if(!newWork) {
                newWork=await send(client,free,'newer work on sibling');
                await current.wait(()=>f.core.store.work(newWork).status==='completed','unified reply');
            }
            const replies=(await phone.call(free.route+'/messages')).messages;
            assert.deepEqual(replies.filter(m=>m.role==='assistant').map(m=>m.id),
                [expected.ordinary.reply_message_id, f.core.store.work(newWork).reply_message_id]);
            assert.deepEqual(snapshot(),expected);
            assert.equal(effects,1);
            assert.deepEqual(frames,[notices[0].content]);
        } finally { await client.close(); await hub.shutdown(); }
    }
});

// A01's verified offline release layers. Never open a profile from a live host.
test('offline release snapshot: retain owner, unknown and newer facts across sequential writer changes',
    {skip:process.env.VCP_TEST_VERSION_ROLLBACK!=='1',timeout:60000},async t=>{
    const old=fixtureAt('950ce81b695289b8eb5633c533550ad19b825a65');
    const provider=await old.localProvider(t);
    const legacy=old.host(provider),modern=current.host(provider);
    t.after(async()=>{
        await legacy.pluginManager.toolApprovalManager.shutdown();
        require(old.BOX+'/modules/toolCallRecordStore').shutdown();
    });
    const f=await old.coreFixture(t,legacy.chat,{recoveryAdvice:true,continuity:true});
    const Legacy=require(old.BOX+'/core/service').CoreService;
    const Next=require(current.BOX+'/core/service').CoreService;
    assert.ok(f.core instanceof Legacy);
    const held=await f.define({topicId:'pending'}),free=await f.define({topicId:'sibling'});
    const profile=await f.pair('desktop',['read','execute','config','notifications']);
    const client=await f.desktop('same',profile);
    const send=async(c,topic,content)=>(await c.runtime.prepareSharedSend({descriptor:topic.descriptor,serverSession:true,
        message:{id:randomUUID(),role:'user',content}})).serverSession.executionId;
    const first=await send(client,free,'before');
    await old.wait(()=>f.core.store.work(first)?.status==='completed','legacy conversation');
    const execution=require(old.BOX+'/modules/requestExecutionContext');
    const normal=legacy.chat.executeTurn.bind(legacy.chat);
    let effects=0;
    legacy.chat.executeTurn=async(...args)=>{
        if(args[0].recoveryAdvice||effects)return normal(...args);
        execution.assertDispatch();
        const error=Error('synthetic missing result');
        return execution.runToolInvocation({pluginName:'SyntheticWrite',unconfirmedError:error},async()=>{effects++;throw error;});
    };
    const id=await send(client,held,'keep owner');
    await old.wait(()=>f.core.store.work(id)?.status==='review_required'&&!f.core.runner.advice?.pending.size,'legacy hold');
    await client.close();
    const facts=()=>{
        const {store}=f.core,{db}=store;
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
        assert.ok(store.unresolved(id));
        return {storage:store.storageId,held:store.work(id),before:store.work(first),
            invocations:db.prepare('SELECT id,work_id,plugin_name,record_id,status,result_json,error_code FROM work_invocations WHERE work_id=?').all(id),
            messages:db.prepare('SELECT * FROM messages WHERE source_work_id=? OR id=? ORDER BY created_seq').all(first,store.work(id).user_message_id),
            receipts:db.prepare('SELECT * FROM idempotency_receipts WHERE principal=? ORDER BY op_id').all(store.work(id).principal)};
    };
    const original=facts();
    assert.deepEqual(original.invocations.map(x=>x.status),['unknown']);
    const migrated=()=>f.core.store.db.prepare('PRAGMA table_info(work_invocations)').all().some(r=>r.name==='effect_evidence');
    assert.equal(migrated(),false);
    let newer,notice;
    for(const [Service,host,desktop] of [[Next,modern,old.CHAT],[Legacy,legacy,current.CHAT],[Next,modern,current.CHAT]]){
        const preceding=f.core.store.db;
        await f.restart({chat:host.chat},Service);
        assert.equal(preceding.isOpen,false);
        assert.ok(f.core instanceof Service);
        assert.equal(migrated(),true);
        assert.equal(f.core.store.db.prepare('SELECT effect_scope_json FROM work_invocations WHERE work_id=?').get(id).effect_scope_json,null);
        const c=await f.desktop('same',undefined,desktop);
        try {
            const work=(await c.runtime.getExecutionStatus(held.descriptor)).executions.find(w=>w.id===id);
            assert.equal(work.owner,true);
            assert.equal(work.state,'review_required');
            if(!newer){
                const workId=await send(c,free,'after');
                await current.wait(()=>f.core.store.work(workId)?.status==='completed','newer conversation');
                newer=f.core.store.work(workId);
            }
            assert.deepEqual(f.core.store.work(newer.id),newer);
            const now=facts();
            const {receipts,...stable}=now,{receipts:prior,...baseline}=original;
            assert.deepEqual(stable,baseline);
            assert.ok(prior.length>0);
            for(const row of prior)assert.deepEqual(receipts.find(r=>r.op_id===row.op_id),row);
            const notices=f.core.store.db.prepare('SELECT * FROM messages WHERE id=?').all('notice_'+id);
            if(notice)assert.deepEqual(notices,notice);
            assert.ok(notices.length<=1);
            notice=notices;
            assert.equal(effects,1);
        }finally{await c.close();}
    }
});
