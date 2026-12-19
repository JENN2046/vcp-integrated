'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { BOX, host, coreFixture, localProvider, wait } = require('./fixtures/coreSingleHarness.cjs');
const { CoreService } = require(BOX+'/core/service');
const { reviewVersion } = require(BOX+'/core/workRecovery');
const hub = require(BOX+'/WebSocketServer');
const WebSocket = require(BOX+'/node_modules/ws');
const principal = 'internal:work-advice-v1';

async function setup(t) {
    const provider = await localProvider(t);
    const { chat, pluginManager } = host(provider, { webSocketServer:hub });
    pluginManager.setWebSocketServer(hub);
    const f = await coreFixture(t, chat, { recoveryAdvice:true });
    async function device() {
        const pair = await f.pair('desktop', ['read','execute','notifications']);
        const headers = { authorization:'Bearer '+pair.token, 'x-vcp-core-storage-id':f.core.store.storageId };
        const ticket = () => f.request('/core/api/personal/ws-ticket', {headers,body:{channel:'vcplog'}});
        const frames = [];
        async function connect() {
            const response = await ticket();
            assert.equal(response.status, 200);
            const { wsPath, ticket:value } = await response.json();
            const socket = new WebSocket(f.endpoint.replace('https:', 'wss:')+wsPath,
                { ca:f.certificate, headers:{Origin:f.endpoint, 'X-VCP-WS-Ticket':value} });
            socket.on('message', raw => {
                const frame = JSON.parse(raw);
                if (frame.data?.tool_name === 'Core') frames.push(frame.data);
            });
            await once(socket,'open');
            socket.ping();
            await once(socket,'pong');
            return socket;
        }
        return { owner:'desktop:'+pair.deviceId, id:pair.deviceId, headers, ticket, frames, connect };
    }
    const start = () => {
        hub.initialize(f.server, { coreWsAccess:f.core.remote, vcpKey:'fixture-only', heartbeatEnabled:false });
        hub.setPluginManager(pluginManager);
    };
    return { f, provider, device, start };
}

function crash(owner, key, fail) {
    return class extends CoreService {
        constructor(options) {
            const { directory, workspace, remoteConfig } = options;
            const killed = spawnSync(process.execPath, ['--require', require.resolve('../collaboration/fixtures/loopback.cjs'),
                require.resolve('./fixtures/noticeKill.cjs'), JSON.stringify({directory, workspace, remoteConfig, owner, key, fail})],
                {timeout:10000, encoding:'utf8'});
            assert.equal(killed.signal, 'SIGKILL', killed.stderr + killed.stdout);
            super(options);
        }
    };
}

test('SIGKILL after held COMMIT with/without notice, offline reconnect, duplicate events and owner isolation', async t => {
    const { f, provider, device, start } = await setup(t);
    const a = await device(), b = await device();
    const first = await f.define({}), second = await f.define({topicId:'sibling'});
    await f.restart({}, crash(a.owner, first.key, true));
    await f.restart({}, crash(a.owner, second.key, false));
    await f.restart();
    const { store } = f.core;
    const { db } = store;
    const ids = db.prepare('SELECT id FROM works ORDER BY admitted_seq').all().map(row => row.id);
    assert.equal(ids.length, 2);
    const receipt = (id, op) => store.commandReceipt(principal, op+id);
    assert.equal(receipt(ids[0],'notice_'), undefined);
    assert.ok(receipt(ids[1],'notice_'));
    assert.equal(db.prepare("SELECT count(*) n FROM change_log WHERE message_id GLOB 'notice_*'").get().n, 1);
    start();
    try {
        await b.connect();
        assert.equal(receipt(ids[0],'notice_'), undefined);
        const route = '/core/api/personal/'+first.key;
        const snapshots = await Promise.all([a.connect(), ...Array.from({length:5},
            () => f.request(route+'/messages', {headers:a.headers}).then(r=>r.json()))]);
        for (const page of snapshots.slice(1)) assert.equal(page.messages.filter(m=>m.id==='notice_'+ids[0]).length, 1);
        for (const id of ids) {
            const notice = JSON.parse(receipt(id,'notice_').result_json);
            assert.equal(notice.workId, id);
            assert.equal(notice.status, 'review_required');
            assert.equal(JSON.parse(receipt(id,'device_notice_').result_json).device, 'queued');
            assert.equal(store.work(id).reply_message_id, null);
            assert.ok(store.unresolved(id));
            assert.equal(db.prepare('SELECT count(*) n FROM change_log WHERE message_id=?').get('notice_'+id).n, 1);
        }
        assert.equal(a.frames.length, 2);
        assert.doesNotMatch(JSON.stringify(a.frames), /secret original|IsolatedFixture|desktop:/);
        assert.equal(b.frames.length, 0);
        assert.equal(db.prepare('SELECT count(*) n FROM core_topic_reads').get().n, 0);
        const { seq } = JSON.parse(receipt(ids[0],'notice_').result_json);
        assert.equal((await f.request(route+'/read-marker',{headers:a.headers,body:{seq}})).status, 200);
        assert.equal(db.prepare('SELECT read_seq FROM core_topic_reads WHERE principal=? AND topic_id=?').get(a.owner,first.key).read_seq, seq);
        await a.connect();
        assert.equal(a.frames.length, 2);
        assert.equal(provider.calls.length, 0);
        assert.equal(db.prepare("SELECT count(*) n FROM work_invocations WHERE status='unknown'").get().n, 2);
    } finally { await hub.shutdown(); }
});

test('release, lost permissions, disabled subscription, deleted topic and uncertain send do not replay', async t => {
    const { f, provider, device, start } = await setup(t);
    const { store, runner } = f.core;
    const { db } = store;
    async function hold(client, topicId) {
        const { key } = await f.define({topicId});
        const topic = f.core.topic(f.core.liveActor(client.owner), f.workspace, key, 'execute');
        const { workId:id } = store.admit(topic, client.owner, randomUUID(), {text:'synthetic'}, () => ({config:{model:'synthetic'}}));
        store.transaction(() => store.review(id,'CORE_PROVIDER_OUTCOME_UNKNOWN'));
        await Promise.resolve();
        return { key, id };
    }
    const a = await device(), b = await device(), c = await device(), d = await device();
    const released = await hold(a, 'released');
    const version = reviewVersion(store,store.work(released.id));
    store.control(released.key,a.owner,randomUUID(),released.id,'release',version);
    // Construct the R1 receipt shape before committing the synthetic fixture.
    const command = store.command.bind(store);
    store.command = (actor, op, payload, apply, options) => command(actor, op, payload, () => {
        const value = apply();
        if (op.startsWith('notice_')) delete value.claimBeforeSend;
        return value;
    }, options);
    const legacy = await hold(a, 'legacy');
    store.command = command;
    const hidden = await hold(a, 'hidden');
    db.prepare('UPDATE core_topics SET deleted=1 WHERE id=?').run(hidden.key);
    const revoked = await hold(b, 'revoked');
    const disabled = await hold(c, 'disabled');
    const lost = await hold(d, 'lost');
    db.prepare('UPDATE mobile_sessions SET expires=0 WHERE id=?').run(b.id);
    db.prepare("UPDATE mobile_sessions SET scopes=replace(scopes,'notifications','off') WHERE id=?").run(c.id);
    db.prepare("UPDATE mobile_sessions SET scopes=replace(scopes,'execute','off') WHERE id=?").run(d.id);
    start();
    try {
        await a.connect();
        assert.equal(a.frames.length, 0);
        const release = JSON.parse(store.commandReceipt(principal,'released_'+released.id).result_json);
        assert.equal(release.workId, released.id);
        assert.equal(release.version, version);
        assert.equal((await b.ticket()).status, 401);
        assert.equal((await c.ticket()).status, 403);
        await d.connect();
        assert.equal(d.frames.length, 0);
        for (const { id } of [released, legacy, hidden, revoked, disabled, lost])
            assert.equal(store.commandReceipt(principal,'sending_notice_'+id), undefined);
        // Drop the local receipt *after* native socket.send returned.
        db.exec(`CREATE TEMP TRIGGER reject_proof BEFORE INSERT ON idempotency_receipts
            WHEN NEW.op_id GLOB 'device_notice_*' BEGIN SELECT RAISE(ABORT,'lost result'); END`);
        const unknown = await hold(a, 'unknown');
        await wait(()=>a.frames.length===1, 'received despite lost local proof');
        db.exec('DROP TRIGGER reject_proof');
        assert.ok(store.commandReceipt(principal,'sending_notice_'+unknown.id));
        assert.equal(store.commandReceipt(principal,'device_notice_'+unknown.id), undefined);
        runner.advice.resume(a.owner);
        await a.connect();
        assert.equal(a.frames.length, 1);
        assert.equal(provider.calls.length, 0);
    } finally { await hub.shutdown(); }
});

test('failed notice savepoint leaves discussion and unrelated Work available, mobile can recover without a diagnosis', async t => {
    const { f, provider } = await setup(t);
    const phone = await f.mobile();
    const held = await f.define({}), free = await f.define({topicId:'free'});
    const { store } = f.core;
    const { db } = store;
    const native = require(BOX+'/modules/requestExecutionContext');
    const { chat } = f.core.runner;
    const normal = chat.executeTurn.bind(chat);
    let original = 0;
    chat.executeTurn = async (...args) => {
        if (original) return normal(...args);
        original++;
        native.assertDispatch();
        throw Object.assign(Error('unconfirmed'), { code:'CORE_PROVIDER_OUTCOME_UNKNOWN' });
    };
    db.exec(`CREATE TEMP TRIGGER fail_notice_receipt BEFORE INSERT ON idempotency_receipts
        WHEN NEW.op_id GLOB 'notice_*' BEGIN SELECT RAISE(ABORT,'failed receipt'); END`);
    const send = route => phone.call(route+'/send',{requestId:randomUUID(),text:'one question'},202);
    const { id } = await send(held.route);
    await wait(()=>store.work(id).status==='review_required', 'mobile review');
    assert.equal(store.commandReceipt(principal,'notice_'+id), undefined);
    assert.equal(db.prepare('SELECT 1 FROM messages WHERE id=?').get('notice_'+id), undefined);
    assert.equal(db.prepare('SELECT 1 FROM change_log WHERE message_id=?').get('notice_'+id), undefined);
    const replies = await Promise.all([send(held.route),send(free.route)]);
    await wait(()=>replies.every(reply=>store.work(reply.id).status==='completed'), 'discussion and separate Work');
    db.exec('DROP TRIGGER fail_notice_receipt');
    const page = await phone.call(held.route+'/messages');
    assert.equal(page.messages.filter(m=>m.id==='notice_'+id).length, 1);
    assert.equal(store.commandReceipt(principal,'sending_notice_'+id), undefined);
    assert.equal(provider.calls.length, 2);
    assert.equal(original, 1);
    assert.equal(store.work(id).status,'review_required');
});

test('whole-transaction rollback cannot leave a release receipt for a held Work', async t => {
    const { f, device } = await setup(t);
    const { owner } = await device();
    const { store } = f.core;
    const { db } = store;
    const { key } = await f.define({});
    const topic = f.core.topic(f.core.liveActor(owner), f.workspace, key, 'execute');
    const { workId:id } = store.admit(topic, owner, randomUUID(), {text:'held'}, () => ({config:{model:'synthetic'}}));
    store.transaction(() => store.review(id,'CORE_PROVIDER_OUTCOME_UNKNOWN'));
    const version = reviewVersion(store, store.work(id));
    const requestId = randomUUID();
    const release = () => store.control(key, owner, requestId, id, 'release', version);
    db.exec(`CREATE TEMP TRIGGER rollback_notice BEFORE INSERT ON messages
        WHEN NEW.sender_name='任务状态' BEGIN SELECT RAISE(ROLLBACK,'notice unavailable'); END`);
    assert.throws(release, /notice unavailable/);
    assert.equal(store.work(id).status, 'review_required');
    assert.equal(store.commandReceipt(owner, requestId), undefined);
    assert.equal(store.commandReceipt(principal,'released_'+id), undefined);
    db.exec('DROP TRIGGER rollback_notice');
    const result = release();
    assert.equal(result.status, 'review_released');
    assert.equal(store.work(id).status, result.status);
    assert.deepEqual(release(), result);
    assert.equal(db.prepare('SELECT count(*) n FROM change_log WHERE message_id=?').get('released_'+id).n, 1);
    const lost = randomUUID();
    assert.throws(() => store.command(owner, lost, {}, () => {
        db.exec('ROLLBACK');
        return { ok:true };
    }), {code:'CORE_TRANSACTION_LOST'});
    assert.equal(store.commandReceipt(owner, lost), undefined);
});

test('a rolled-back notice stops recovery before later Work can escape the transaction', async t => {
    const { f, device, provider } = await setup(t);
    const { owner } = await device();
    const { store } = f.core;
    const { db } = store;
    const topics = [];
    for (const topicId of ['before','fault','after']) {
        const { key } = await f.define({topicId});
        topics.push(f.core.topic(f.core.liveActor(owner), f.workspace, key, 'execute'));
    }
    const ids = topics.map(topic => {
        const { workId:id } = store.admit(topic, owner, randomUUID(), {text:'held'}, () => ({config:{model:'synthetic'}}));
        db.prepare("UPDATE works SET status='running',dispatched=1 WHERE id=?").run(id);
        db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES(?,?,?,'dispatched')")
            .run(randomUUID(), id, 'Synthetic');
        return id;
    });
    db.exec(`CREATE TEMP TRIGGER rollback_middle BEFORE INSERT ON messages
        WHEN NEW.id='notice_${ids[1]}' BEGIN SELECT RAISE(ROLLBACK,'notice unavailable'); END`);
    const recover = () => store.recover(work=>f.core.recoverAuthority(work));
    assert.throws(recover, /notice unavailable/);
    for (const id of ids) {
        assert.equal(store.work(id).status, 'running');
        assert.equal(db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(id).status, 'dispatched');
        assert.equal(store.commandReceipt(principal,'notice_'+id), undefined);
    }
    db.exec('DROP TRIGGER rollback_middle');
    assert.deepEqual(recover(), ids);
    for (const id of ids) {
        assert.equal(store.work(id).status, 'review_required');
        assert.equal(db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(id).status, 'unknown');
        assert.equal(db.prepare('SELECT count(*) n FROM change_log WHERE message_id=?').get('notice_'+id).n, 1);
    }
    assert.equal(provider.calls.length, 0);
});

test('a missed release explanation follows its original owner and receipt without replaying the previous hold', async t=>{
    const {f,device,provider}=await setup(t);
    const a=await device(), b=await device();
    const {store}=f.core, {db}=store;
    const {key}=await f.define({});
    const topic=f.core.topic(f.core.liveActor(a.owner),f.workspace,key,'execute');
    const {workId:id}=store.admit(topic,a.owner,randomUUID(),{text:'one'},()=>({config:{model:'synthetic'}}));
    store.transaction(()=>store.review(id,'TOOL_EXECUTION_UNCONFIRMED'));
    const version=reviewVersion(store,store.work(id));
    db.exec(`CREATE TEMP TRIGGER fail_release BEFORE INSERT ON messages WHEN NEW.id GLOB 'released_*'
        BEGIN SELECT RAISE(ABORT,'local notice failure'); END`);
    const result=store.control(key,a.owner,randomUUID(),id,'release',version);
    assert.equal(result.status,'review_released');
    assert.equal(store.commandReceipt(principal,'released_'+id),undefined);
    await f.restart();
    const {runner,store:reopened}=f.core;
    runner.advice.resume(b.owner,key);
    assert.equal(reopened.commandReceipt(principal,'released_'+id),undefined);
    runner.advice.resume(a.owner,key);
    runner.advice.resume(a.owner,key);
    const row=JSON.parse(reopened.commandReceipt(principal,'released_'+id).result_json);
    assert.equal(row.version,version);
    assert.equal(row.workId,id);
    assert.equal(reopened.db.prepare("SELECT count(*) n FROM messages WHERE id IN (?,?)").get('released_'+id,'notice_'+id).n,2);
    assert.equal(provider.calls.length,0);
});

test('a released unanswered question gets one text-only answer without replay or removal of either notice',async t=>{
    const {f,provider,device}=await setup(t);
    const {owner,headers}=await device();
    const {key}=await f.define({});
    const {store}=f.core;
    const topic=f.core.topic(f.core.liveActor(owner),f.workspace,key,'execute');
    const {workId:id,messageId}=store.admit(topic,owner,randomUUID(),{text:'original question'},()=>({config:{model:'synthetic'}}));
    store.transaction(()=>store.review(id,'TOOL_EXECUTION_UNCONFIRMED'));
    store.control(key,owner,randomUUID(),id,'release',reviewVersion(store,store.work(id)));
    const base='/core/api/personal/'+key+'/messages';
    const history=async()=> (await (await f.request(base,{headers})).json()).messages;
    const first=await history();
    assert.equal(first.length,3);
    assert.ok(first.slice(1).every(m=>m.missingReplyNotice===true));
    const expectedTail=first.slice(1).map(({id,revision})=>({id,revision}));
    const requestId=randomUUID();
    const post=(h=headers,req=requestId)=>f.request(base+'/'+messageId+'/redo',{headers:h,body:{requestId:req,revision:1,expectedTail}});
    assert.equal((await post((await device()).headers)).status,409);
    const response=await post();
    assert.equal(response.status,202);
    const accepted=await response.json();
    await wait(()=>store.work(accepted.id)?.status==='completed','re-answer original');
    assert.equal((await (await post()).json()).id,accepted.id);
    assert.equal((await post(headers,randomUUID())).status,409);
    const after=await history();
    assert.deepEqual(after.slice(0,3),first);
    assert.equal(after.length,4);
    assert.equal(after[3].content,'core reply');
    assert.equal(provider.calls.length,1);
    assert.equal(provider.calls[0].messages.at(-1).content,'original question');
    assert.equal(store.work(id).status,'review_released');
    assert.equal(store.db.prepare('SELECT count(*) n FROM work_invocations WHERE work_id=?').get(accepted.id).n,0);
});
