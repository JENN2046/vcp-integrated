'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: tick } = require('node:timers/promises');
const { createCoreConnectionStatus } = require('../modules/nativeSyncDesktopRuntime/coreConnectionStatus');
const { CoreSingleClient } = require('../modules/services/nativeSync/coreSingleClient');

function fixture() {
    const events = [];
    let time = 0;
    const status = createCoreConnectionStatus({ notify: value => events.push(value), clock: () => String(++time) });
    status.begin({ origin: 'https://synthetic.invalid', workspace: 'personal', configured: true });
    status.activate(['read', 'config']);
    return { status, events };
}
const error = (code, status) => ({ code, status });

test('a first connection without a binding stays neutral; only a bound missing session requires repair', () => {
    const status = createCoreConnectionStatus();
    status.begin({ origin: 'https://synthetic.invalid', workspace: 'personal', configured: false });
    status.startupFailed(error('CORE_REMOTE_PAIR_REQUIRED'));
    assert.equal(status.snapshot().state, 'unconfigured');
    assert.equal(status.snapshot().error, null);
    status.startupFailed(error('PAIR_REQUIRED', 401));
    assert.equal(status.snapshot().state, 'unconfigured');
    status.begin({ origin: 'https://synthetic.invalid', workspace: 'personal', configured: true });
    status.startupFailed(error('CORE_REMOTE_PAIR_REQUIRED'));
    assert.equal(status.snapshot().state, 'pair_required');
});

test('Core status publishes edges, keeps safe snapshots and accepts read-only sessions', () => {
    const { status, events } = fixture();
    const before = events.length;
    status.requestSucceeded(status.startRequest());
    status.requestSucceeded(status.startRequest());
    assert.equal(events.length, before, 'ordinary successes do not flood the renderer');
    const ticket = status.startRequest();
    assert.equal(status.verifySession(ticket, ['read']), true);
    assert.equal(status.snapshot().state, 'connected');
    assert.equal(status.snapshot().config, false);
    assert.equal(status.snapshot().read, true);
    assert.equal(events.length, before + 1);
    const copy = status.snapshot(); copy.state = 'offline';
    assert.equal(status.snapshot().state, 'connected');
    assert(events.every((value, index) => !index || value.revision > events[index - 1].revision));
    assert.deepEqual(Object.keys(copy).sort(), ['authenticated','config','configured','error','observation',
        'observedAt','origin','read','revision','state','workspace'].sort());
});

test('401 stays paired-required through unrelated successes and in-flight session results', () => {
    const { status } = fixture();
    const olderSession = status.startRequest(), rejected = status.startRequest();
    status.requestFailed(rejected, error('PAIR_REQUIRED', 401));
    status.requestSucceeded(status.startRequest());
    assert.equal(status.verifySession(olderSession, ['read','config']), false);
    assert.equal(status.snapshot().state, 'pair_required');
    const retry = fixture().status;
    retry.requestFailed(retry.startRequest(), error('PAIR_REQUIRED', 401));
    retry.begin({ origin: 'https://synthetic.invalid', workspace: 'personal', configured: true });
    assert.equal(retry.snapshot().state, 'pair_required', 'startup recovery must retain the prompt until authentication succeeds');
    retry.activate(['read']);
    assert.equal(retry.snapshot().state, 'connected');
    const fresh = status.startRequest();
    assert.equal(status.verifySession(fresh, ['read']), true);
    status.requestFailed(rejected, error('PAIR_REQUIRED', 401));
    assert.equal(status.snapshot().state, 'connected', 'retired auth response cannot replace a newer verified session');
    const failedLater = fixture().status;
    const oldFailure = failedLater.startRequest(), newFailure = failedLater.startRequest();
    failedLater.sessionFailed(newFailure, error('NETWORK_UNAVAILABLE'));
    failedLater.requestFailed(oldFailure, error('PAIR_REQUIRED', 401));
    assert.equal(failedLater.snapshot().state, 'pair_required', 'a newer failed check does not prove an older 401 obsolete');
});

test('business 403/404, session permission loss and network failure remain distinct', () => {
    const { status } = fixture();
    for (const code of [403,404]) status.requestFailed(status.startRequest(), error('BUSINESS_FAILED', code));
    assert.equal(status.snapshot().state, 'connected');
    status.requestFailed(status.startRequest(), error('NETWORK_UNAVAILABLE'));
    assert.equal(status.snapshot().state, 'offline');
    status.requestSucceeded(status.startRequest());
    assert.equal(status.snapshot().state, 'connected');
    status.sessionFailed(status.startRequest(), error('CORE_WORKSPACE_FORBIDDEN', 403));
    status.requestSucceeded(status.startRequest());
    assert.equal(status.snapshot().state, 'forbidden');
    assert.equal(status.verifySession(status.startRequest(), ['read']), true);
    assert.equal(status.snapshot().state, 'connected');
});

test('re-pairing and shutdown fence old requests and observation callbacks', () => {
    const { status, events } = fixture();
    const old = status.startRequest(), oldStream = status.beginObservation();
    status.activate(['read']);
    const currentStream = status.beginObservation();
    status.observationChanged(currentStream, 'open');
    status.requestFailed(old, error('PAIR_REQUIRED', 401));
    status.observationChanged(oldStream, 'reconnecting');
    assert.equal(status.snapshot().state, 'connected');
    assert.equal(status.snapshot().observation, 'open');
    const current = status.startRequest(), count = events.length;
    status.close();
    status.requestFailed(current, error('NETWORK_UNAVAILABLE'));
    status.observationChanged(currentStream, 'idle');
    status.startupFailed(error('PAIR_REQUIRED', 401));
    assert.equal(events.length, count);
});

test('a stream reconnect does not invalidate the session or clear a credential failure', () => {
    const { status } = fixture();
    const stream = status.beginObservation();
    status.observationChanged(stream, 'reconnecting');
    assert.equal(status.snapshot().state, 'connected');
    status.requestFailed(status.startRequest(), error('PAIR_REQUIRED', 401));
    status.observationChanged(stream, 'open');
    assert.equal(status.snapshot().state, 'pair_required');
});

test('Core status projects a fresh observation and maps the saved reply identity', async () => {
    const replyId = 'reply_8dfa16d2-c1e8-4e29-801f-18c763332af4';
    const client = new CoreSingleClient({
        send: async () => ({ works: [{ id: 'work', status: 'completed', replyId }], flowlock: null }),
    });
    client.mapping = () => ({ sharedId: 'shared', local: { itemType: 'agent', itemId: 'Kerr', topicId: 'topic' } });
    client.route = () => 'test/works';
    client.observe = () => {};
    const status = await client.status({});
    assert.equal(status.freshness, 'current');
    assert.ok(Number.isSafeInteger(status.observedAt));
    assert.equal(status.executions[0].replyMessageId, replyId);
});

test('real Core observer keeps one stream, ignores retired frames and aborts without an offline edge', async t => {
    const { status, events } = fixture();
    const pending = [], notifications = [];
    const runtime = { connectionStatus: status, closed: false, notify: event => notifications.push(event),
        observeRequest: async (_route, signal) => new Promise(resolve => pending.push({ resolve, signal })) };
    const client = new CoreSingleClient(runtime);
    client.route = mapping => mapping.sharedId;
    const mapping = key => ({ sharedId: key, local: { itemType: 'agent', itemId: 'synthetic', topicId: key } });
    const respond = (entry, seq) => {
        let body;
        const stream = new ReadableStream({ start(controller) {
            body = controller;
            controller.enqueue(new TextEncoder().encode('event: change_seq\ndata: ' + JSON.stringify({seq}) + '\n\n'));
            if (!entry.signal.aborted) entry.signal.addEventListener('abort', () => controller.error(Error('aborted')), { once: true });
        } });
        entry.resolve(new Response(stream, {headers:{'Content-Type':'text/event-stream'}}));
        return body;
    };
    t.after(async () => { runtime.closed = true; status.close(); await client.close(); });
    client.observe(mapping('first'));
    for (let i = 0; pending.length < 1 && i < 100; i++) await tick();
    assert.equal(pending.length, 1);
    const oldTask = client.observer.task;
    client.observe(mapping('first'));
    assert.equal(pending.length, 1);
    client.observe(mapping('second'));
    for (let i = 0; pending.length < 2 && i < 100; i++) await tick();
    assert.equal(pending.length, 2);
    respond(pending[1], 2);
    for (let i = 0; !notifications.length && i < 100; i++) await tick();
    respond(pending[0], 1);
    await oldTask;
    assert.deepEqual(notifications.map(event => event.topicId), ['second']);
    assert.equal(status.snapshot().observation, 'open');
    assert.equal(client.observer.key, 'second');
    const live = client.observer;
    client.resumeObservation();
    assert.equal(client.observer, live);
    live.lastFrameAt = Date.now() - 20000;
    client.resumeObservation();
    for (let i = 0; pending.length < 3 && i < 100; i++) await tick();
    assert.equal(pending.length, 3);
    assert.equal(pending[1].signal.aborted, true);
    assert.equal(client.observer.key, 'second');
    respond(pending[2], 3);
    for (let i = 0; notifications.length < 2 && i < 100; i++) await tick();
    assert.deepEqual(notifications.map(event => event.revision), ['core:2', 'core:3']);
    await client.close();
    client.resumeObservation();
    assert.equal(client.observer, null);
    assert.equal(status.snapshot().observation, 'idle');
    assert(!events.some(value => value.state === 'offline'));
});

test('Core coalesces text only, preserves work boundaries and retires previews on switch', async t => {
    const events = [], streams = [];
    const client = new CoreSingleClient({
        notifyExecutionStatus: e => events.push(e.serverSession?.text ?? 'state'),
        observeRequest: async (_, signal) => new Response(new ReadableStream({start(body) {
            streams.push(body);
            signal.addEventListener('abort', () => body.error(Error('aborted')), {once:true});
        }}), {headers:{'Content-Type':'text/event-stream'}})
    });
    t.after(() => client.close());
    client.route = m => m.sharedId;
    const mapping = key => ({sharedId:key,local:{itemType:'agent',itemId:'synthetic',topicId:key}});
    client.observe(mapping('a'));
    for (let i=0; !streams.length && i<100; i++) await tick();
    const frame=(type,data)=>'event: '+type+'\ndata: '+JSON.stringify(data)+'\n\n';
    const text=(workId,text)=>frame('delta',{workId,text});
    const write = s=>streams.at(-1).enqueue(new TextEncoder().encode(s));
    write(text('1','首')+text('1','次').repeat(64)+text('2','新')+frame('work_state',{workId:'1',status:'completed'}));
    await new Promise(resolve=>setTimeout(resolve,40));
    assert.equal(events[0],'首');
    assert.deepEqual(events.slice(-3),['首'+'次'.repeat(64),'新','state']);
    assert(events.length < 10);
    assert(!client.previews.has('1'));
    write(text('2','旧')+text('2','丢弃'));
    await tick();
    client.observe(mapping('b'));
    await new Promise(resolve=>setTimeout(resolve,35));
    assert(!events.some(x=>x.includes('丢弃')));
    assert.equal(client.previews.size,0);
    write(frame('work_preview',{workId:'3',text:'恢复'})+text('3','中')+text('3','。'));
    await new Promise(resolve=>setTimeout(resolve,40));
    assert.equal(events.at(-1),'恢复中。');
});
