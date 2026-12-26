import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { agentCommitments } from '../modules/renderer/agentCommitments.mjs';
import { registerCommitmentDock, shouldSuggest } from '../modules/renderer/commitmentDock.mjs';
import { createSidePaneController } from '../modules/ui-system/side-pane/side-pane-controller.js';

for(const [text,expected] of [
    ['只查说明。请实际调用一次 ToolQuery，禁止执行目标插件。',false],
    ['请让 Kerr 检查代码，Nova 复审。',false],
    ['请暂不执行，先讨论。',false],
    ['继续修复。',false],['查询“持续跟踪”的含义',false],
    ['不要持续跟踪这个仓库。',false],['帮我持续跟踪上游，发现变更时通知。',true],
    ['等两份材料到齐后帮我核对。',true],['将原委托目标改为复查。',true]
]){
    test('offer visibility: '+text,()=>{
        assert.equal(shouldSuggest({candidate:{text},mode:'offer'}),expected);
        assert.equal(shouldSuggest({candidate:{text},mode:'query'}),false);
        assert.equal(shouldSuggest({candidate:{text},mode:'offer',observerOnly:true}),false);
    });
}

test('native side pane follows the active assistant; current work cannot replace an existing review',async t=>{
    const dom=new JSDOM('<header class="chat-header"><div class="chat-actions"></div></header><main class="main-content"><div id="chat"></div></main><div id="resize"></div><aside><div id="tabs"></div><div id="content"></div></aside>');
    const doc=dom.window.document;
    const el=s=>doc.querySelector(s);
    const controller=createSidePaneController({root:el('aside'),resizerHandle:el('#resize'),tabListElement:el('#tabs'),contentContainer:el('#content')});
    const calls=[];
    const registration=registerCommitmentDock(doc,controller);
    const service=agentCommitments(el('#chat'),{manageCommitment:async payload=>{calls.push(payload);return {success:true,cancelled:true}}},async()=>{});
    t.after(()=>{service.dispose();registration.dispose();controller.dispose();dom.window.close()});
    const select=(id='nobao',topic='first')=>{
        controller.setParent({itemType:'agent',itemId:id,topicId:topic});
        return {ownerType:'agent',ownerId:id,topicId:topic};
    };
    const scope=select();
    const data={owner:'nobao',authority:'enrolled',items:[
        {id:'a',state:'accepted',version:1,goal:'ORIGINAL_GOAL',proposal:{action:'pause'},progress:{state:'expired',label:'暂停中',until:10}}],
        candidate:{id:'m',text:'只查说明。请调用一次 ToolQuery，禁止执行目标插件。'},messageId:'m',mode:'offer'};
    const render=(data,scope,extra={})=>service.update({freshness:'current',responsibilities:data,...extra},scope);
    render(data,scope);
    const button=el('.r3-task-trigger');
    assert.equal(button.textContent,'责任工作台 · 待处理 1');
    assert.equal(controller.getSnapshot().visible,false);
    assert.equal(el('main .agent-commitments'),null);
    await button.onclick();
    assert.equal(controller.getSnapshot().activeTabId,'r3-responsibilities:main');
    assert.equal(controller.getSnapshot().visible,true);
    assert.ok(el('aside .agent-commitments'));
    assert.match(el('aside').textContent,/ORIGINAL_GOAL/);
    assert.doesNotMatch(el('aside').textContent,/ToolQuery/);
    assert.equal(el('.r3-offer'),null);
    el('.r3-manual').click();
    assert.match(el('.r3-offer').textContent,/ToolQuery/);
    assert.deepEqual(calls,[]);
    const stale=el('[data-action=accept]');
    render({...data,owner:'another',items:[],candidate:null},select('another'));
    await stale.onclick();
    assert.deepEqual(calls,[]);
    assert.doesNotMatch(el('aside').textContent,/ORIGINAL_GOAL|ToolQuery/);
    render(data,scope,{freshness:'last-known'});
    assert.equal(button.hidden,true);
    assert.equal(el('aside .agent-commitments'),null);
    render({...data,mode:'offer',candidate:{id:'long',text:'请持续关注版本变化。'},observerOnly:true},select());
    assert.equal(el('.agent-commitments button'),null);
    await controller.closeTab('r3-responsibilities:main');
    assert.equal(el('.agent-commitments'),null);
    render({...data,items:[],candidate:{id:'long',text:'请持续关注版本变化。'}},scope);
    assert.equal(button.textContent,'责任工作台 · 待接纳');
    await button.onclick();
    assert.ok(el('.r3-offer'));
    assert.equal(doc.querySelectorAll('.agent-commitments').length,1);
    assert.equal(doc.querySelector('.r3-task-app-link'),null);
    render(data,scope,{readOnly:true});
    assert.equal(el('.agent-commitments button'),null);
    assert.match(el('.agent-commitments summary').textContent,/待处理 1/);
    assert.equal(calls.length,0);
});
