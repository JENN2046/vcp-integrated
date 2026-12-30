import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createNativeExecutionStatus } from '../modules/renderer/nativeExecutionStatus.js';
import { registerCommitmentDock } from '../modules/renderer/commitmentDock.mjs';
import { createSidePaneLauncherWiring } from '../modules/renderer/sidePaneLauncherWiring.js';
import { createSidePaneController } from '../modules/ui-system/side-pane/side-pane-controller.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const scope = {ownerType:'agent', ownerId:'demo', topicId:'one'};
const hold = {id:'work1',requestId:'req1',state:'review_required',shared:true,owner:true,canAbandon:true,
    recovery:{canRelease:true,requiresHuman:true,evidenceVersion:'v1'},
    toolInvocations:[{invocationId:'call1',pluginName:'DemoTool',state:'unknown'}]};
const signed = {id:'c2',state:'accepted',version:3,goal:'跟踪上游',review:{work:'work2',version:'signed1',error:'UNKNOWN'}};
const tasks = {owner:'demo',authority:'enrolled',candidate:{id:'m1',text:'查看说明'},items:[
    {id:'c1',goal:'更新记录',version:1,state:'accepted',progress:{state:'expired',label:'待续期',until:1}},signed]};

async function fixture(t, overrides={}) {
    const {window:win} = new JSDOM(`<header class="chat-header"><div class="chat-actions"></div></header>
        <main class="main-content"><div id="chat"></div><div class="chat-input-area"></div></main>
        <div id="resize"></div><aside><div id="tabs"></div><div id="content">
        <section class="side-pane-view" id="sidePaneViewLauncher" data-tab-id="launcher">
          <div class="side-pane-launcher-tabs"><button data-launcher-tab="tools">工具</button><button data-launcher-tab="apps">应用</button></div>
          <section data-launcher-section="tools"><div class="side-pane-open-tab-list"></div></section>
          <section data-launcher-section="apps" hidden><div class="side-pane-launcher-app-grid"></div></section>
        </section></div></aside>`,{url:'https://test.invalid/',pretendToBeVisual:true});
    const doc=win.document, q=s=>doc.querySelector(s), all=s=>[...doc.querySelectorAll(s)];
    const controller=createSidePaneController({root:q('aside'),resizerHandle:q('#resize'),tabListElement:q('#tabs'),contentContainer:q('#content')});
    const calls=[], opened=[];
    let selected=scope, changed, pick, value={enabled:true,topic:scope,connection:'online',freshness:'current',
        responsibilities:tasks,executions:[hold,{...hold,id:'work2',requestId:'req2',responsibilityWork:true}],...overrides};
    const api={
        getNativeExecutionStatus:async()=>value,
        onNativeExecutionStatusChanged:fn=>{changed=fn},
        abandonSharedSend:async p=>{calls.push(['ordinary',p]);return {success:true}},
        manageCommitment:async p=>{calls.push(['signed',p]);return {cancelled:true}}
    };
    win.trayManager={getApps:()=>[{id:'vchat-app-task',name:'任务',action:'open-task-window',embed:true,icon:'task'}]};
    win.VCPNextShellController={openEmbeddedApp:app=>opened.push(app.action)};
    const registration=registerCommitmentDock(doc,controller);
    const launcher=createSidePaneLauncherWiring({doc,win,controller,chatAPI:api,selectedItemRef:{get:()=>null},workbench:registration});
    const status=createNativeExecutionStatus({container:q('#chat'),api,ownerWindow:win,
        getSelection:()=>({type:selected.ownerType,id:selected.ownerId}),getTopicId:()=>selected.topicId,
        subscribeSelection:fn=>{pick=fn}});
    t.after(()=>{status.dispose();launcher.dispose();registration.dispose();controller.dispose();win.close()});
    await status.refresh();
    const tab=k=>q('[data-commitment-view="'+k+'"]');
    const active=()=>q('aside [role=tabpanel][data-view]:not([hidden])');
    return {q,all,tab,active,opened,calls,controller,api,win,doc,
        open:()=>q('.r3-task-trigger').onclick(),
        publish(p){value={...value,...p};changed(value)},
        async select(topic){selected=topic;value={...value,topic,executions:[],responsibilities:null};pick();await status.refresh()}
    };
}

test('native task app and responsibility workbench use separate launcher entries and surfaces',async t=>{
    const u=await fixture(t);
    u.controller.showLauncher();
    u.q('[data-launcher-tab=apps]').click();
    const apps=u.all('[data-launcher-app]');
    assert.deepEqual(apps.map(b=>b.querySelector('.side-pane-launcher-app-label').textContent),['任务','责任工作台']);
    apps[0].click();await tick();
    assert.deepEqual(u.opened,['open-task-window']);
    apps[1].click();await tick();
    assert.equal(u.controller.getSnapshot().activeTabId,'r3-responsibilities:main');
    assert.equal(u.controller.getSnapshot().tabs.find(x=>x.kind==='r3-responsibilities').title,'责任工作台');
    assert.equal(u.all('aside .r3-task-view').length,1);
    assert.deepEqual(u.opened,['open-task-window']);
});

test('S5b task status keeps old AA outside the latest five even without a parent reply',async t=>{
    const u=await fixture(t,{responsibilities:null,executions:[]});
    const jobs=Array.from({length:7},(_,index)=>({id:'parent-'+index,state:'completed',shared:true,owner:false}));
    const task={nativeTaskId:'real-task',invocationId:'inv-1',agentBaseName:'delegate',state:'running'};
    const old={...jobs[6],nativeTasks:[task]};
    jobs[6]=old;
    u.publish({executions:jobs});
    const selector='.native-sync-aa-task[data-task-id="real-task"]';
    assert.equal(u.all(selector).length,1);
    assert.equal(u.q(selector).dataset.state,'running');
    assert.equal(u.q(selector+' button'),null);
    u.publish({executions:[...jobs.slice(0,6),{...old,continuity:{delegation:{total:1,verified:1}},
        nativeTasks:[{...task,state:'completed',archive:'verified',summary:'NOT-AUTO-SHOWN',highlight:'NOT-AUTO-SHOWN',resultRef:'real-task'}]}]});
    assert.doesNotMatch(u.doc.body.textContent,/NOT-AUTO-SHOWN/);
    const calls=[];
    u.api.getNativeTaskResult=async(...args)=>{
        calls.push(args);
        return {topic:scope,executionId:old.id,task,content:'RECEIPT-ONLY'};
    };
    for(const state of ['failed','cancelled','completed']){
        const resolved={...old,state,nativeTasks:[{...task,state:'completed',archive:'on-demand',resultRef:'real-task'}]};
        u.publish({executions:[...jobs.slice(0,6),resolved],readOnly:true});
        assert.equal(u.all(selector).length,1);
        assert.equal(u.all(selector+' button').length,1);
    }
    u.q(selector+' button').click();
    await tick();
    assert.deepEqual(calls,[[scope.ownerId,'agent',scope.topicId,old.id,task.nativeTaskId]]);
    assert.match(u.doc.body.textContent,/RECEIPT-ONLY/);
    u.publish({executions:[old]});
    assert.equal(u.all(selector).length,1);
});

test('S5 renders activity evidence as text and no authority for an observer',async t=>{
    const activity={toggle:true,enabled:true,canConfigure:false,next:'等待唤醒',receipt:{decision:'保持安静',
        actions:[{name:'DemoTool',label:'已返回',target:'Core'}]}};
    const u=await fixture(t,{responsibilities:{...tasks,activity}});
    await u.open();
    assert.match(u.active().textContent,/保持安静/);
    assert.match(u.active().textContent,/DemoTool · Core · 已返回/);
    assert.match(u.active().textContent,/下一步 · 等待唤醒/);
    assert.ok(u.active().querySelector('[data-action=activityToggle]').disabled);
});

test('first paint, refresh, manual offers, expired grants and evidence stay in separate panels',async t=>{
    const u=await fixture(t);
    await u.open();
    assert.match(u.active().textContent,/授权已到期/);
    assert.equal(u.active().querySelector('[data-action=release], [data-work-id]'),null);
    assert.match(u.tab('blocked').textContent,/2/);
    u.tab('blocked').click();
    assert.equal(u.active().querySelector('.r3-manual, [data-action=renew], [data-action=revoke]'),null);
    assert.doesNotMatch(u.active().textContent,/更新记录|自主时段/);
    assert.match(u.active().textContent,/DemoTool/);
    assert.equal(u.active().querySelectorAll('[data-action=release]').length,1);
    assert.equal(u.active().querySelectorAll('[data-abandon-request]').length,1);
    u.publish({responsibilities:{...tasks,mode:'offer',candidate:{id:'m2',text:'请持续关注上游变化'}}});
    assert.equal(u.active().dataset.view,'blocked');
    assert.equal(u.active().querySelector('.r3-offer'),null);
    u.tab('responsibility').click();
    assert.ok(u.active().querySelector('.r3-offer'));
    assert.deepEqual(u.calls,[]);
});

test('ordinary reviews remain reachable without any commitments, guard stale evidence and keep group workId',async t=>{
    const job={...hold,controlMode:'group-member-handoff-v2'};
    const u=await fixture(t,{responsibilities:null,executions:[job],otherReviews:2});
    u.q('.native-sync-review-notice button').click();await tick();
    assert.equal(u.active().dataset.view,'blocked');
    assert.match(u.active().textContent,/2 个话题/);
    const row=()=>u.active().querySelector('[data-abandon-request]');
    const old=row();
    old.querySelector('input').click();
    u.publish({observedAt:123});
    assert.equal(row(),old);
    u.publish({executions:[{...job,recovery:{...job.recovery,evidenceVersion:'v2'}}]});
    old.lastElementChild.click();
    assert.equal(row().querySelector('input').checked,false);
    assert.deepEqual(u.calls,[]);
    row().querySelector('input').click();row().lastElementChild.click();await tick();
    assert.deepEqual(u.calls,[['ordinary',{descriptor:{itemType:'agent',itemId:'demo',topicId:'one'},requestId:'req1',workId:'work1',confirmed:true,evidenceVersion:'v2'}]]);
    u.publish({executions:[],otherReviews:0});
    assert.match(u.active().textContent,/暂无/);
});

test('signed release uses only the exact signed review, and is invalidated on topic change',async t=>{
    const u=await fixture(t);
    await u.open();u.tab('blocked').click();
    await u.active().querySelector('[data-action=release]').onclick();
    const [[route,p]]=u.calls;
    assert.equal(route,'signed');assert.equal(p.intent.kind,'release');
    assert.deepEqual(p.intent.review,signed.review);assert.equal(p.intent.expected,signed.version);
    const old=u.active().querySelector('[data-action=release]');
    await u.select({...scope,topicId:'two'});
    await old.onclick();
    assert.equal(u.calls.length,1);
    assert.doesNotMatch(u.q('aside').textContent,/跟踪上游|DemoTool/);
});

test('read-only, stale and unrelated records cannot release or be counted twice',async t=>{
    const u=await fixture(t,{readOnly:true});
    await u.open();u.tab('blocked').click();
    assert.match(u.tab('blocked').textContent,/2/);
    assert.equal(u.active().querySelector('button[data-action], input'),null);
    u.publish({readOnly:false,executions:[{...hold,owner:false}],responsibilities:{...tasks,observerOnly:true}});
    assert.equal(u.active().querySelector('button[data-action], input'),null);
    u.publish({freshness:'last-known',connection:'offline',readOnly:false,executions:[hold],responsibilities:tasks});
    assert.equal(u.q('aside [data-action=release], aside [data-abandon-request]'),null);
    assert.deepEqual(u.calls,[]);
});

test('changing the tab never turns lifecycle warnings or history into releases',async t=>{
    const items=['expired','stalled','blocked','unknown','authorityUnavailable','invalidReview','waiting'].map((state,i)=>({
        id:'t'+i,goal:'条目 '+i,state:'accepted',version:1,progress:{state,label:state,until:10,deliveryPending:i===6}
    }));
    const u=await fixture(t,{responsibilities:{...tasks,items},executions:[
        {...hold,recovery:{requiresHuman:false,canRelease:false,kind:'history'}}
    ]});
    await u.open();
    assert.equal(u.active().querySelectorAll('[data-responsibility]').length,7);
    assert.equal(u.tab('blocked').textContent,'解除阻塞');
    u.tab('responsibility').dispatchEvent(new u.win.KeyboardEvent('keydown',{key:'ArrowRight'}));
    assert.equal(u.doc.activeElement,u.tab('blocked'));
    assert.match(u.active().textContent,/暂无/);
    assert.equal(u.active().querySelector('button,input'),null);
    assert.deepEqual(u.calls,[]);
});

test('unavailable or changed signer clears signed cards without breaking unrelated ordinary requests',async t=>{
    const u=await fixture(t);
    await u.open();u.tab('blocked').click();
    const old=u.active().querySelector('[data-action=release]');
    u.publish({commitmentIdentity:true,responsibilities:null,executions:[hold]});
    await old.onclick();
    assert.equal(u.active().querySelector('[data-action=release]'),null);
    assert.ok(u.active().querySelector('[data-abandon-request]'));
    u.publish({responsibilityUnavailable:true,responsibilities:tasks,executions:[]});
    assert.equal(u.q('aside [data-action=release],aside [data-abandon-request]'),null);
    assert.match(u.active().textContent,/核实/);
    assert.deepEqual(u.calls,[]);
});

test('group handoff is reachable without signing capability; only current topic and revision can be released',async t=>{
    const u=await fixture(t);
    await u.open();
    delete u.api.manageCommitment;
    const topic={ownerType:'group',ownerId:'group-1',topicId:'group-topic'};
    await u.select(topic);
    u.publish({executions:[{...hold,controlMode:'group-member-handoff-v2'}]});
    assert.equal(u.active().dataset.view,'blocked');
    const row=u.active().querySelector('[data-abandon-request]');
    row.querySelector('input').click();
    row.lastElementChild.click();
    await tick();
    assert.deepEqual(u.calls[0][1].descriptor,{itemType:'group',itemId:'group-1',topicId:'group-topic'});
    assert.equal(u.calls[0][1].workId,hold.id);
    assert.equal(u.calls.length,1);
});

test('previously saved pane titles migrate independently of the native task app',async t=>{
    const u=await fixture(t);
    await u.controller.openTab({id:'r3-responsibilities:main',kind:'r3-responsibilities',scopeMode:'global',closable:true,title:'任务'});
    assert.equal(u.controller.getSnapshot().tabs.find(s=>s.id==='r3-responsibilities:main').title,'责任工作台');
    assert.equal(u.opened.length,0);
});

test('no hidden command survives an assistant switch or a closed pane',async t=>{
    const u=await fixture(t);
    await u.open();
    const old=u.q('aside [data-action=release]');
    await old.onclick();
    assert.deepEqual(u.calls,[]);
    u.tab('blocked').click();
    const checked=u.active().querySelector('[data-abandon-request]');
    checked.querySelector('input').click();
    await u.controller.closeTab('r3-responsibilities:main');
    checked.lastElementChild.click();
    await old.onclick();
    assert.deepEqual(u.calls,[]);
    await u.select({...scope,ownerId:'different'});
    u.publish({responsibilities:{...tasks,owner:'different',items:[]}});
    await u.open();
    assert.equal(u.active().dataset.view,'responsibility');
    assert.equal(u.q('[data-abandon-request], [data-action=release]'),null);
});
