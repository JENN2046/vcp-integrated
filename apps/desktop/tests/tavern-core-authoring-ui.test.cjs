'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const {JSDOM}=require('jsdom');

const rule=(id='safe',enabled=false)=>({id,source:'user',name:id,type:'system_suffix',scope:'global',enabled,content:'Synthetic rule'});
const base=revision=>({revision});
const view=(revision,rules=[rule()])=>({version:3,rules,__coreRuleState:{initialized:true,editable:true,reason:null},__coreRuleBase:base(revision)});
const owner={type:'agent',id:'Owner'};
const context=(revision,enabled,overridden=null)=>({...view(revision,[{...rule('safe',enabled),globalEnabled:overridden===null?enabled:false,overrideEnabled:overridden,overrideKey:'user:safe'}]),success:true,owner,overrides:{rules:{}}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const plain=value=>JSON.parse(JSON.stringify(value));
async function fixture(t,api){
    const dom=new JSDOM('<body><div class="tavern-popover"><div class="tavern-popover-body"></div></div></body>',{runScripts:'outside-only'});
    t.after(()=>dom.window.close());
    const notifications=[];
    dom.window.electronAPI=api;
    dom.window.uiHelperFunctions={showToastNotification:(...args)=>notifications.push(args)};
    dom.window.eval(fs.readFileSync(path.join(__dirname,'../Tavernmodules/tavern-manager.js'),'utf8'));
    await tick();
    const manager=dom.window.TavernManager;
    manager.ruleSaveApi=(await import('../modules/services/nativeSync/tavernRuleSave.mjs')).ruleSaveApi;
    return {dom,manager,notifications};
}

test('NCC04 native panel sends its displayed owner base and only paints a confirmed Core snapshot',async t=>{
    const calls=[];let fail=false;
    const {dom,manager}=await fixture(t,{
        tavernGetRules:async()=>({success:true,store:view(1)}),
        updateConversationOverride:async (target,patch)=>{
            calls.push(plain({target,patch}));
            return fail?{success:false,error:'CORE_RULE_AUTHORING_CONFLICT'}:context(2,true,true);
        },
        tavernToggleRuleEnabled:async (key,options)=>{
            calls.push(plain({key,options}));
            return fail?{success:false,error:'CORE_RULE_AUTHORING_CONFLICT'}:{success:true,store:view(3,[rule('safe',true)]),context:context(3,true,true)};
        }
    });
    manager.popoverEl=dom.window.document.querySelector('.tavern-popover');
    manager.overrideOwner=owner;manager.overrideContext=context(1,false);
    manager.store=context(1,false);
    manager._renderPopoverList();
    const capsule=()=>manager.popoverEl.querySelector('[role="radiogroup"]');
    const press=index=>capsule().querySelectorAll('[role="radio"]')[index].click();
    press(1);await tick();
    assert.deepEqual(calls[0],{target:owner,patch:{kind:'rule',key:'user:safe',value:true,__coreRuleBase:base(1)}});
    assert.equal(capsule().dataset.value,'true');
    assert.equal(manager.overrideContext.__coreRuleBase.revision,2);
    fail=true;
    press(2);await tick();
    assert.equal(capsule().dataset.value,'true');
    assert.equal(manager.coreRuleWriteError,'CORE_RULE_AUTHORING_CONFLICT');
    assert.equal(manager.store.__coreRuleBase.revision,2);
    press(0);await tick();
    assert.equal(calls.length,2,'a rejected edit requires reopening, not automatic retry');
});

test('NCC04 global editor serializes saves, preserves stale draft, and cannot accept an incomplete receipt',async t=>{
    let sends=0;
    const first=Promise.withResolvers();
    const {manager,notifications}=await fixture(t,{
        tavernGetRules:async()=>({success:true,store:view(1)}),
        tavernSaveRules:async draft=>{
            sends++;assert.deepEqual(plain(draft.__coreRuleBase),base(1));
            return first.promise;
        }
    });
    manager.store.rules[0].content='Unpublished draft';
    const pending=manager.saveStore();
    assert.equal((await manager.saveStore()).error,'CORE_CONFIGURATION_BUSY');
    assert.equal(sends,1);
    first.resolve({success:false,error:'CORE_RULE_AUTHORING_CONFLICT'});
    assert.equal((await pending).success,false);
    assert.equal(manager.store.rules[0].content,'Unpublished draft');
    assert.equal(manager.store.__coreRuleBase.revision,1);
    assert.equal((await manager.saveStore()).error,'CORE_RULE_REOPEN_REQUIRED');
    assert.equal(sends,1);
    assert.equal(manager.getActiveRulesForScope('agent').length,0);
    assert(notifications.some(args=>String(args[0]).includes('未发布')));
    await manager.loadStore();
    assert.equal(manager.coreRuleWriteError,null);
    assert.equal(manager.store.rules[0].content,'Synthetic rule');
    manager.store.rules[0].content='New draft';
    manager.ruleSaveApi=()=>({tavernSaveRules:async()=>({success:true,store:{version:3,rules:[]}})});
    assert.equal((await manager.saveStore()).error,'CORE_RULE_SAVE_UNCONFIRMED');
    assert.equal(manager.store.rules[0].content,'New draft');
});

test('NCC04 read-only and uninitialized states are not mistaken for a genuinely empty editable store',async t=>{
    let state={initialized:true,editable:false,reason:'CORE_WORKSPACE_FORBIDDEN'};
    const {dom,manager}=await fixture(t,{
        tavernGetRules:async()=>({success:true,store:{version:3,rules:[],__coreRuleState:state}}),
        tavernSaveRules:async()=>assert.fail('read-only panel must never save')
    });
    manager.popoverEl=dom.window.document.querySelector('.tavern-popover');
    manager._renderPopoverList();
    assert.match(manager.popoverEl.textContent,/没有 Core 配置权限/);
    assert.doesNotMatch(manager.popoverEl.textContent,/还没有任何规则/);
    assert.equal(manager.popoverEl.querySelectorAll('input,button').length,0);
    await manager.openManagerModal();
    assert(manager.modalEl.querySelector('[data-action="add"]').disabled);
    assert.equal((await manager.saveStore()).error,'CORE_RULE_READ_ONLY');
    manager.closeManagerModal();
    state={initialized:false,editable:false,reason:'CORE_RULE_AUTHORING_UNINITIALIZED'};
    await manager.loadStore();
    manager._renderPopoverList();
    assert.match(manager.popoverEl.textContent,/尚未完成初始化/);
    assert.doesNotMatch(manager.popoverEl.textContent,/还没有任何规则/);
});

test('managed FC switch has its own slot and saves only a request description with the observed revision',async t=>{
    const fc={id:'builtin_hosted_native_fc',source:'official',isBuiltin:true,runtimeSwitch:true,
        name:'VCP 原生函数调用 (FC)',type:'system_suffix',scope:'agent',enabled:false,functionDescription:'simple'};
    const sent=[];
    const {manager,dom}=await fixture(t,{
        tavernGetRules:async()=>({success:true,store:view(1,[fc,rule('text',true)])}),
        tavernSaveRules:async draft=>{sent.push(plain(draft));return {success:true,store:view(2,[fc])};}
    });
    manager.popoverEl=dom.window.document.querySelector('.tavern-popover');
    manager.popoverEl.insertAdjacentHTML('afterbegin','<div class="tavern-popover-runtime" hidden></div>');
    manager._renderPopoverList();
    assert.equal(manager.popoverEl.querySelector('.tavern-popover-runtime [data-rule-id]').dataset.ruleId,fc.id);
    manager._renderPopoverList('no matching label');
    assert(manager.popoverEl.querySelector('.tavern-popover-runtime').hidden);
    await manager.openManagerModal();
    const modal=manager.modalEl;
    assert(!modal.querySelector('.tavern-runtime-rule .tavern-drag-handle'));
    modal.querySelector('#tavern-hosted-fc-enabled').checked=true;
    modal.querySelector('#tavern-hosted-fc-scope').value='global';
    modal.querySelector('#tavern-hosted-fc-description').value='test description';
    modal.querySelector('[data-action="save"]').click();
    await tick();
    assert.deepEqual(sent,[{__coreRuleBase:{revision:1},__hostedNativeFc:{enabled:true,scope:'global',description:'test description'}}]);
});
