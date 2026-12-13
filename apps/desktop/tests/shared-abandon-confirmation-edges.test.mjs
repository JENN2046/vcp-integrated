import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { createNativeExecutionStatus } from '../modules/renderer/nativeExecutionStatus.js';
import { renderNativeAssistantReportLinks } from '../modules/renderer/nativeAssistantReportLinks.js';
import { createContentProcessor } from '../modules/renderer/contentProcessor.js';

const topic = { ownerType: 'group', ownerId: 'test-group', topicId: 'test-topic' };
const work = {
    id: 'test-work',
    requestId: 'test-request',
    state: 'review_required',
    controlMode: 'group-member-handoff-v2',
    shared: true,
    canAbandon: true,
};

function fixture(t, abandonResponse = () => ({ success: true }), getNativeTaskResult) {
    const { window } = new JSDOM('<main><div id="chat"></div></main>', { pretendToBeVisual: true });
    const { document } = window;
    let selected = topic;
    let selectionChanged;
    let statusChanged;
    let value = {
        enabled: true,
        topic,
        connection: 'online',
        freshness: 'current',
        readOnly: false,
        observedAt: null,
        executions: [work],
    };
    const notices = [];
    const calls = [];
    const status = createNativeExecutionStatus({
        container: document.querySelector('#chat'),
        notify: message => notices.push(message),
        getSelection: () => ({ id: selected.ownerId, type: selected.ownerType }),
        getTopicId: () => selected.topicId,
        subscribeSelection: handler => { selectionChanged = handler; },
        ownerWindow: window,
        api: {
            getNativeExecutionStatus: async () => value,
            getNativeTaskResult,
            onNativeExecutionStatusChanged: handler => { statusChanged = handler; },
            abandonSharedSend: async payload => {
                calls.push(payload);
                return abandonResponse();
            },
        },
    });
    t.after(() => {
        status.dispose();
        window.close();
    });
    return {
        document,
        calls,
        notices,
        ready: status.refresh,
        publish(update) {
            value = { ...value, ...update };
            statusChanged(value);
        },
        async select(newTopic) {
            selected = newTopic;
            value = { ...value, topic: newTopic };
            selectionChanged();
            await status.refresh();
        },
        controls() {
            const row = document.querySelector('[data-work-id]');
            return {
                checkbox: row?.querySelector('input[type="checkbox"]'),
                submit: Array.from(row?.querySelectorAll('button') || [])
                    .find(button => button.textContent === '确认放弃并解除暂停'),
            };
        },
        errorVisible(code) {
            const panel = document.querySelector('.native-sync-execution-status');
            return panel.textContent.includes(code);
        },
        async tick() {
            await new Promise(resolve => setImmediate(resolve));
        },
    };
}

test('missing and invalid observation times do not render Invalid Date', async t => {
    const ui = fixture(t);
    await ui.ready();
    for (const observedAt of [undefined, null, '', 'invalid', Infinity]) {
        ui.publish({ observedAt });
        assert.equal(ui.errorVisible('Invalid Date'), false);
        assert.equal(ui.errorVisible('上次云端记录时间'), false);
    }
    ui.publish({ observedAt: 1796205842508 });
    assert.equal(ui.errorVisible('上次云端记录时间'), true);
});

test('an assistant report link only reads the archived task owned by that reply', async t => {
    const replyId = 'reply_8dfa16d2-c1e8-4e29-801f-18c763332af4';
    const taskId = 'aa-delegation-1796206135029-a43dc454';
    const token = `{{VCP_ASYNC_RESULT::AgentAssistant::${taskId}}}`;
    const requests = [];
    const ui = fixture(t, undefined, async (...args) => {
        requests.push(args);
        return { topic, executionId: work.id, task: { nativeTaskId: taskId }, content: '17 × 19 = 323' };
    });
    await ui.ready();
    ui.publish({ executions: [{ ...work, replyMessageId: replyId,
        nativeTasks: [{ nativeTaskId: taskId, state: 'completed', resultRef: taskId }] }] });
    const display = ui.document.querySelector('#chat');
    display.innerHTML = `<p>Result: <code>${token}</code></p><pre>${token}</pre>`;
    renderNativeAssistantReportLinks(display, 'reply_553e26f3-bab1-4473-835e-f8163abb44c2');
    createContentProcessor().processInteractiveButtons(display);
    assert.equal(display.querySelector('button').dataset.vcpInteractive, undefined);
    display.querySelector('button').click();
    await ui.tick();
    assert.equal(requests.length, 0);
    display.querySelector('code').textContent = token;
    renderNativeAssistantReportLinks(display, replyId);
    assert.equal(display.querySelector('pre').textContent, token);
    const button = display.querySelector('button');
    assert.equal(button.textContent, '打开 AA 原生报告');
    button.click();
    await ui.tick();
    assert.deepEqual(requests, [[topic.ownerId, topic.ownerType, topic.topicId, work.id, taskId]]);
    assert.equal(ui.document.querySelector('.native-sync-task-result pre').textContent, '17 × 19 = 323');
});

function uncheckedControls(ui) {
    const { checkbox, submit } = ui.controls();
    assert.ok(checkbox && submit, 'eligible Work shows the checkbox and submit action');
    assert.equal(checkbox.disabled, false);
    assert.equal(checkbox.checked, false);
    assert.equal(submit.disabled, true);
    return { checkbox, submit };
}

function check(ui) {
    const { checkbox, submit } = uncheckedControls(ui);
    checkbox.click();
    assert.equal(checkbox.checked, true);
    assert.equal(submit.disabled, false);
    return submit;
}

const changes = [
    ['Work ID', ui => ui.publish({ executions: [{ ...work, id: 'replacement-work' }] })],
    ['request ID', ui => ui.publish({ executions: [{ ...work, requestId: 'replacement-request' }] })],
    ['topic', ui => ui.select({ ...topic, topicId: 'replacement-topic' })],
    ['read-only mode', ui => ui.publish({ readOnly: true }), ui => ui.publish({ readOnly: false })],
    ['permission revoked', ui => ui.publish({ executions: [{ ...work, canAbandon: false }] }),
        ui => ui.publish({ executions: [work] })],
    ['offline status', ui => ui.publish({ connection: 'offline', freshness: 'last-known' }),
        ui => ui.publish({ connection: 'online', freshness: 'current' })],
];

for (const [name, change, restore] of changes) {
    test(`abandon requires a fresh confirmation after ${name} changes`, async t => {
        const ui = fixture(t);
        await ui.ready();
        const previousSubmit = check(ui);

        await change(ui);
        previousSubmit.click();
        assert.deepEqual(ui.calls, [], 'an obsolete control cannot submit');

        if (restore) {
            const { checkbox, submit } = ui.controls();
            assert.ok(!checkbox || checkbox.disabled);
            assert.ok(!submit || submit.disabled);
            restore(ui);
        }
        uncheckedControls(ui);
        assert.deepEqual(ui.calls, [], 'eligibility never submits on its own');
    });
}

test('a same-Work refresh preserves the active confirmation controls', async t => {
    const ui = fixture(t);
    await ui.ready();
    const previousSubmit = check(ui);
    const previousCheckbox = ui.controls().checkbox;
    await ui.ready();

    const { checkbox, submit } = ui.controls();
    assert.equal(submit, previousSubmit);
    assert.equal(checkbox, previousCheckbox);
    assert.equal(submit.isConnected, true);
    assert.equal(checkbox.checked, true);
    assert.equal(submit.disabled, false);
    assert.deepEqual(ui.calls, []);
    submit.click();
    assert.equal(ui.calls.length, 1);
    await ui.tick();
});

const failures = [
    ['IPC failure result', ({ resolve }) => resolve({ success: false, error: 'TEST_ABANDON_FAILED' })],
    ['IPC rejection', ({ reject }) => reject(Error('TEST_ABANDON_FAILED'))],
];

for (const [name, fail] of failures) {
    test(`pending abandon blocks duplicates and retry requires rechecking after ${name}`, async t => {
        const responses = [];
        const ui = fixture(t, () => new Promise((resolve, reject) => responses.push({ resolve, reject })));
        await ui.ready();
        const submit = check(ui);

        submit.click();
        submit.click();
        ui.publish({ observedAt: 1, executions: [{ ...work }] });
        const pending = ui.controls();
        pending.checkbox?.click();
        assert.ok(!pending.submit || pending.submit.disabled);
        pending.submit?.click();
        submit.click();
        assert.deepEqual(ui.calls, [{
            descriptor: { itemType: topic.ownerType, itemId: topic.ownerId, topicId: topic.topicId },
            requestId: work.requestId,
            workId: work.id,
            confirmed: true,
        }]);

        fail(responses[0]);
        await ui.tick();
        assert.equal(ui.calls.length, 1, 'failure does not retry automatically');
        assert.ok(ui.errorVisible('TEST_ABANDON_FAILED'));
        check(ui).click();
        assert.equal(ui.calls.length, 2);
        assert.deepEqual(ui.calls[1], ui.calls[0]);
        responses[1].resolve({ success: true });
        await ui.tick();
    });
}

test('an eligible state transition cannot duplicate an in-flight abandon for the same Work', async t => {
    let respond;
    const ui = fixture(t, () => new Promise(resolve => { respond = resolve; }));
    await ui.ready();
    await ui.select({ ...topic, ownerType: 'agent', ownerId: 'test-agent' });
    const singleWork = { ...work, controlMode: undefined };
    ui.publish({ executions: [singleWork] });
    check(ui).click();

    ui.publish({ executions: [{ ...singleWork, state: 'queued' }] });
    const { checkbox, submit } = ui.controls();
    checkbox?.click();
    submit?.click();
    assert.equal(ui.calls.length, 1);
    assert.equal(ui.calls[0].requestId, work.requestId);
    assert.equal(Object.hasOwn(ui.calls[0], 'workId'), false);
    respond({ success: true });
    await ui.tick();
});

const missing = {
    ...work, owner: true, createdAt: Date.UTC(2026,11,8,9,35),
    errorCode: 'TOOL_EXECUTION_UNCONFIRMED',
    toolInvocations: [
        { invocationId: 'known', pluginName: 'Planner', state: 'returned' },
        { invocationId: 'lost', pluginName: 'Browser', state: 'unknown' },
    ],
};

test('a fresh Core review names the unresolved tool without alleging connection or local sync failure', async t => {
    const ui = fixture(t);
    await ui.ready();
    ui.publish({ core:true, executions:[missing] });
    const panel = ui.document.querySelector('.native-sync-execution-status');
    const recovery = ui.document.querySelector('.native-sync-local-recovery');
    assert.match(recovery.textContent,/Browser 的执行结果尚未确认/);
    assert.doesNotMatch(recovery.textContent,/Planner|连接中断|test-request/);
    assert.doesNotMatch(panel.textContent,/本地同步状态待核对|本地暂无|undefined/);
    assert.match(panel.textContent,/Planner · 工具调用已返回/);
    assert.match(panel.textContent,/Browser · 结果未知/);
    assert.match(panel.textContent,/2026/);
    recovery.querySelector('button').click();
    assert.equal(panel.open,true);
    assert.equal(ui.document.activeElement,ui.controls().checkbox);
    assert.deepEqual(ui.calls,[]);
    ui.publish({local:{pendingOperations:2,blockedOperations:1}});
    assert.match(panel.textContent,/本地待同步操作 2 项/);
    assert.match(panel.textContent,/1 项本地操作需要处理冲突/);
});

test('older reviews stay reachable past five newer jobs, release and confirmation cannot follow a different tool', async t => {
    const ui=fixture(t);
    await ui.ready();
    const recent=Array.from({length:7},(_,i)=>({id:'done-'+i,state:'completed',replyMessageId:'done-'+i}));
    ui.publish({executions:[...recent,missing],displayJobs:recent.slice(0,5)});
    assert.equal(ui.document.querySelector('[data-work-id]').dataset.workId,missing.id);
    const submit=check(ui);
    ui.publish({executions:[...recent,{...missing,toolInvocations:missing.toolInvocations.slice(1)}]});
    submit.click();
    uncheckedControls(ui);
    assert.deepEqual(ui.calls,[]);
    ui.publish({executions:[...recent,{...missing,state:'review_released',canAbandon:false}],displayJobs:undefined});
    assert(ui.document.querySelector('.native-sync-execution-status').hidden);
    assert(ui.document.querySelector('.native-sync-local-recovery').hidden);
    assert(!ui.controls().submit);
});

test('foreign and business reviews remain visible without an owner action or repeating composer alert', async t => {
    const ui=fixture(t);
    await ui.ready();
    const nonOwner={...work,owner:false,canAbandon:false,errorCode:'UPSTREAM_INCOMPLETE'};
    ui.publish({executions:[{id:'new',state:'completed'},nonOwner]});
    const panel=ui.document.querySelector('.native-sync-execution-status');
    assert(!panel.hidden);
    assert.match(panel.querySelector('summary').textContent,/需原发起方处理/);
    assert.match(panel.textContent,/上游未返回完整回复/);
    assert.match(panel.textContent,/本机无权解除/);
    assert(ui.document.querySelector('.native-sync-local-recovery').hidden);
    assert(!ui.controls().submit);
    ui.publish({executions:[{...nonOwner,canAbandon:true}]});
    assert(!ui.controls().submit);
    ui.publish({executions:[{...nonOwner,state:'review_released'},{id:'current',state:'running'}]});
    assert.match(panel.textContent,/已解除暂停/);
    assert.doesNotMatch(panel.textContent,/review_released|上游未返回完整回复/);
    assert.deepEqual(ui.calls,[]);
});

test('stale or failed queries cannot retain an actionable confirmation', async t => {
    const ui=fixture(t);
    await ui.ready();
    ui.publish({executions:[missing]});
    const submit=check(ui);
    ui.publish({freshness:'last-known'});
    submit.click();
    assert(!ui.controls().submit);
    assert.match(ui.document.querySelector('.native-sync-execution-status').textContent,/暂未更新/);
    ui.publish({freshness:'current'});
    uncheckedControls(ui);
    assert.deepEqual(ui.calls,[]);
});

test('only a fresh matching release can report success, and other reviews still block chat', async t => {
    let next;
    const ui = fixture(t, () => {
        if (next) ui.publish({executions:next});
        return {success:true};
    });
    await ui.ready();
    check(ui).click();
    await ui.tick();
    assert.deepEqual(ui.notices,[]);
    const done = {...work,state:'review_released',canAbandon:false};
    const other = {...work,id:'other',requestId:'other-r'};
    next = [done,other];
    check(ui).click();
    await ui.tick();
    assert.deepEqual(ui.notices,['这笔请求已解除暂停，仍有其他请求待核对。']);
    next = [done,{...other,state:'review_released',canAbandon:false}];
    check(ui).click();
    await ui.tick();
    assert.equal(ui.notices.at(-1),'已解除暂停，可以继续聊天。');
    assert(ui.document.querySelector('.native-sync-execution-status').hidden);
});

test('Core distinguishes a sealed studio record from a review the viewer can act on', async t => {
    const ui = fixture(t);
    await ui.ready();
    ui.publish({executions:[{...work,owner:false,errorCode:'UPSTREAM_INCOMPLETE',
        recovery:{kind:'history',independentCoordination:true,blocksSubmission:true,requiresHuman:false,canRelease:false}}]});
    const panel=ui.document.querySelector('.native-sync-execution-status');
    assert.match(panel.textContent,/不影响独立的新协调申请/);
    assert.doesNotMatch(panel.querySelector('summary').textContent,/待核对/);
    assert.equal(ui.document.querySelector('.native-sync-local-recovery').hidden,true);
    assert(!ui.controls().submit);
    ui.publish({executions:[{...missing,recovery:{ownerAvailable:false,requiresHuman:true,canRelease:false}}]});
    assert.match(panel.querySelector('summary').textContent,/管理员核对/);
    assert(!ui.controls().submit);
    assert.equal(ui.document.querySelector('.native-sync-local-recovery').hidden,true);
});

test('host return is corroboration only and retains the unknown effect label', async t => {
    const ui = fixture(t);
    await ui.ready();
    ui.publish({ core:true, executions:[{...missing, recovery:{ evidence:[{invocationId:'lost',host:'host_returned'}] }}] });
    const panel = ui.document.querySelector('.native-sync-execution-status');
    assert.match(panel.textContent,/Browser · 结果未知.*宿主记录已返回，实际影响仍需核对/);
});

test('desktop shows only allowlisted advice without clearing review or leaking provider text', async t => {
    const ui = fixture(t);
    await ui.ready();
    const show = action => ui.publish({ core:true, executions:[{...missing, recovery:{advice:{state:'ready',action}}}] });
    show('CHECK_RECEIPT');
    const panel = ui.document.querySelector('.native-sync-execution-status');
    assert.match(panel.textContent,/Agent 建议.*目标系统的回执/);
    assert.match(panel.textContent,/结果未知/);
    show('UNTRUSTED_MODEL_TEXT');
    assert.doesNotMatch(panel.textContent,/UNTRUSTED_MODEL_TEXT|Agent 建议/);
});

test('late evidence resets consent and verified AA lines render as plain text', async t => {
    const ui=fixture(t);
    await ui.ready();
    const show=receipt=>ui.publish({executions:[{...missing,continuity:{
        observations:[{kind:'browser_action',receipt}],
        delegation:{total:1,verified:1,waiting:0,parentInterrupted:true}
    },nativeTasks:[{archive:'verified',state:'completed',nativeTaskId:'delegate',agentBaseName:'Fixture',
        summary:'<b>原始摘录</b>',highlight:'<b>原始摘录</b>'}]}]});
    show('missing');
    const consent=check(ui);
    show('returned');
    consent.click();
    await ui.tick();
    uncheckedControls(ui);
    assert.deepEqual(ui.calls,[]);
    const section=ui.document.querySelector('.work-continuity');
    assert.match(section.textContent,/已收到浏览器回执.*实际业务结果仍需核对/);
    assert.match(section.textContent,/已核验 1\/1.*<b>原始摘录/);
    assert.equal(section.querySelector('b'),null);
});

test('a changed evidence version invalidates the previous checkbox and stale responses force refresh', async t=>{
    const ui=fixture(t,()=>({success:false,error:'WORK_REVIEW_STALE'}));
    await ui.ready();
    const publish=version=>ui.publish({core:true,executions:[{...missing,recovery:{canRelease:true,evidenceVersion:version}}]});
    publish('a'.repeat(64));
    const old=check(ui);
    publish('b'.repeat(64));
    old.click();
    uncheckedControls(ui);
    assert.equal(ui.calls.length,0);
    check(ui).click();
    await ui.tick();
    assert.equal(ui.calls[0].evidenceVersion,'b'.repeat(64));
    assert.match(ui.document.querySelector('.native-sync-execution-status').textContent,/核对依据已变化/);
    uncheckedControls(ui);
});

test('pending archival stays visible outside recent rows and never offers release',async t=>{
    const ui=fixture(t);
    await ui.ready();
    const publish=state=>ui.publish({core:true,executions:[
        ...Array.from({length:6},(_,i)=>({id:'new'+i,state:'queued'})),
        {...work,state:'running',persistence:{phase:'archive',state}}
    ]});
    publish('retrying');
    const panel=ui.document.querySelector('.native-sync-execution-status');
    assert.match(panel.textContent,/最终回复已暂存.*自动重试.*勿重复提交/);
    publish('stalled');
    assert.match(panel.textContent,/恢复暂停.*重启 Core/);
    assert.equal(panel.querySelector('input[type=checkbox]'),null);
});
