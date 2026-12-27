import assert from 'node:assert/strict';
import {test} from 'node:test';
import {JSDOM} from 'jsdom';
import {agentCommitments} from '../modules/renderer/agentCommitments.mjs';

const scope = {ownerType:'agent',ownerId:'nobao',topicId:'one'};
const candidate = {id:'message-1',text:'等两份资料到齐后请核对差异。'};
const accepted = {id:'responsibility-1',state:'accepted',version:4,intentVersion:3,goal:candidate.text,
    originalGoal:'旧目标',understanding:'<i>对话</i>'};

function fixture(t,reply={success:true,cancelled:true}) {
    const {window}=new JSDOM('<main><div id="chat"></div></main>');
    const doc=window.document;
    const calls=[];
    let displayed;
    const control=agentCommitments(doc.querySelector('#chat'),{
        async manageCommitment(payload) { calls.push(payload);return reply; }
    },async()=>control.update(...displayed));
    t.after(()=>{control.dispose();window.close();});
    const panel=doc.querySelector('.agent-commitments');
    return {
        panel,calls,button:name=>panel.querySelector('[data-action="'+name+'"]'),
        render:(data,selected=scope,status={})=>control.update(...(displayed=[{freshness:'current',commitmentIdentity:true,
            ...(data && {responsibilities:{owner:scope.ownerId,items:[],authority:'enrolled',...data}}),...status},selected]))
    };
}

test('identity is available before provisioning and an ordinary message never submits a decision', async t=>{
    const {render,panel,button,calls}=fixture(t);
    render();
    assert.equal(panel.hidden,false);
    await button('identity').onclick();
    assert.equal(calls[0].intent.kind,'identity');
    render({candidate,messageId:candidate.id});
    assert.equal(panel.open,false);
    assert.equal(calls.length,1);
    render({candidate,messageId:'latest',mode:'offer',canWait:true});
    assert.equal(panel.open,true);
    assert.equal(calls.length,1);
    await button('accept').onclick();
    assert.equal(calls[1].intent.messageId,candidate.id);
    assert.equal(calls[1].intent.wait,undefined);
    assert.equal(calls[1].intent.native,undefined);
    assert.equal(calls[1].intent.research,undefined);
    assert.match(panel.textContent,/已取消/);
});

test('a later scope is bound to the signed version, with no new chat submission',async t=>{
    const {render,panel,button,calls}=fixture(t);
    const data={items:[accepted],canWait:true,canResearch:true,nativeSpace:'/isolated/project'};
    render(data);
    assert.match(panel.textContent,/旧目标/);
    assert.match(panel.textContent,/意图版本 3/);
    assert.match(panel.textContent,/尚未授权/);
    assert.match(panel.textContent,/<i>对话<\/i>/);
    assert.equal(panel.querySelector('i'),null);
    for(const action of ['enable','native-enable','research-enable'])await button(action).onclick();
    assert.equal(calls.length,3);
    for(const {intent} of calls) {
        assert.equal(intent.kind,'enable');
        assert.equal(intent.id,accepted.id);
        assert.equal(intent.expected,4);
        assert.equal(intent.messageId,undefined);
        assert.equal([intent.wait,intent.native,intent.research].filter(Boolean).length,1);
    }
    assert.equal(calls[0].intent.wait.count,2);
    assert.equal(calls[1].intent.native.access,'read');
    assert.ok(calls[2].intent.research.until>Date.now());
    render({...data,candidate});
    assert.equal(button('revise'),null);
    panel.querySelector('.r3-manual').click();
    await button('revise').onclick();
    assert.equal(calls[3].intent.messageId,candidate.id);
    assert.equal(calls[3].intent.expected,4);
    assert.equal(calls[3].intent.id,accepted.id);
    const stale=button('pause');
    render(data,{...scope,ownerId:'other'});
    await stale.onclick();
    assert.equal(calls.length,4);
    assert.equal(panel.hidden,true);
    assert.doesNotMatch(panel.textContent,/旧目标/);
    render(data,scope,{freshness:'last-known'});
    assert.equal(panel.hidden,true);
    render({items:[{...accepted,state:'revoked'}]});
    assert.doesNotMatch(panel.textContent,/旧目标|对话<|两份资料/);
});

test('precise renewal retains the live grant, duration in seconds and original version',async t=>{
    const {render,button,calls}=fixture(t);
    const until=Date.now()+86400000, renewableGrant=crypto.randomUUID();
    const data={preciseRenew:true,signingOnly:true,items:[{...accepted,progress:{until,renewableGrant,needed:2}}]};
    render(data);
    assert.equal(button('renew'),null);
    button('precise-renew-until').value='2000-01-01T00:00:00';
    await button('renew-precise').onclick();
    assert.equal(calls.length,0);
    const date=new Date(until+3*3600000);
    const input=new Date(date-date.getTimezoneOffset()*60000).toISOString().slice(0,19);
    button('precise-renew-until').value=input;
    await button('renew-precise').onclick();
    const {intent}=calls[0];
    assert.equal(intent.expected,accepted.version);
    assert.equal(intent.grant,renewableGrant);
    assert.equal(intent.from,until);
    assert.deepEqual(intent.wait,{count:2,until:new Date(input).getTime()});
    data.items[0].progress.until=Date.now()-1;
    render(data);
    assert.equal(button('renew-precise'),null);
});

test('a fulfilled one-off keeps its evidence and cannot be paused, resumed or renewed',t=>{
    const {render,panel,button}=fixture(t);
    const progress={native:true,access:'read',watch:false,fulfilled:true,
        label:'本版一次性委托已履行',until:Date.now()+60000,renewableGrant:'stale',
        last:{at:Date.now(),refs:[{name:'ProjectForge#abc',sha256:'12345678'}]}};
    for(const state of ['accepted','paused']){
        render({items:[{...accepted,state,progress}]});
        assert.match(panel.textContent,/本版一次性委托已履行/);
        assert.match(panel.textContent,/ProjectForge#abc/);
        assert.match(panel.querySelector('summary').textContent,/长期责任 · 0/);
        for(const action of ['pause','resume','renew'])assert.equal(button(action),null);
        assert(button('revoke'));
    }
    render({items:[{...accepted,progress:{...progress,watch:true,fulfilled:false}}]});
    assert(button('pause'));
    assert(button('renew'));
});

test('R3 proposal explains the two independent choices and signs the requested review strength',async t=>{
    const {render,panel,button,calls}=fixture(t);
    render({candidate,messageId:candidate.id,mode:'offer',nativeSpace:'/isolated/project'});
    assert.match(panel.textContent,/先询问本人/);
    assert.match(panel.textContent,/不同模型标识/);
    const strict=panel.querySelector('[aria-label="要求核实不同实际模型"]');
    const access=panel.querySelector('[aria-label="工作区范围"]');
    access.value='edit';strict.click();
    assert.equal(access.value,'read');
    assert.equal(access.disabled,true);
    panel.querySelector('[aria-label="工作区授权时长"]').value='2';
    const now=Date.now();
    await button('native-accept').onclick();
    const {native}=calls[0].intent;
    assert.equal(native.distinctModel,true);
    assert.equal(native.access,'read');
    assert.equal(native.watch,false);
    assert.ok(native.until>=now+120000&&native.until<=Date.now()+120000);
    assert.equal(calls.length,1);
});

test('independent source is explicit, exact and no authority inheres in ordinary accept',async t=>{
    const {render,button,calls,panel}=fixture(t);
    render({candidate,mode:'offer'});
    assert.equal(button('accept-independent-source'),null);
    const binding={issuer:'a'.repeat(64),resource:crypto.randomUUID(),version:1};
    render({candidate,mode:'offer',independentSource:binding});
    assert.match(panel.textContent,new RegExp(binding.resource));
    assert.equal(calls.length,0);
    await button('accept').onclick();
    assert.equal(calls.at(-1).intent.sourceIssuer,undefined);
    assert.equal(calls.at(-1).intent.selfExtend,undefined);
    await button('accept-independent-source').onclick();
    assert.deepEqual(calls.at(-1).intent.sourceIssuer,binding);
    assert.equal(calls.at(-1).intent.messageId,candidate.id);
    assert.equal(calls.at(-1).intent.evidenceSource,'original-topic-owner-document-choice-v1');
    assert.deepEqual(Object.keys(calls.at(-1).intent.native).sort(),['access','until','watch']);
    assert.equal(calls.at(-1).intent.native.access,'read');
    assert.equal(calls.at(-1).intent.native.watch,false);
    assert.equal(calls.at(-1).intent.selfExtend,true);
    assert.equal(calls.at(-1).intent.hardDeliveryDeadline,undefined);
    render({candidate:{...candidate,text:candidate.text+'不要续期。'},mode:'offer',independentSource:binding});
    await button('accept-independent-source').onclick();
    assert.equal(calls.at(-1).intent.selfExtend,undefined);
});

test('personal opening shows the signed model mismatch without proposing another window',t=>{
    const {render,panel,button,calls}=fixture(t);
    const activity={state:'enabled',until:Date.now()+90000,blocked:true,modelMismatch:true};
    render({activity});
    assert.match(panel.textContent,/等待原模型恢复/);
    assert.match(panel.textContent,/不读写日记/);
    assert.equal(button('activityWindow'),null);
    assert.ok(button('activityRevoke'));
    render({activity:{...activity,modelMismatch:false}});
    assert.doesNotMatch(panel.textContent,/恢复原模型/);
    assert.deepEqual(calls,[]);
});

test('only a new personal opening can opt in to the native diary, once for its scope',async t=>{
    const {render,panel,button,calls}=fixture(t);
    const memoryOffer='b'.repeat(64);
    render({activity:{state:'off',version:0}});
    assert.equal(panel.querySelector('[aria-label="允许按需回忆本人日记"]'),null);
    render({activity:{state:'off',version:0,memoryOffer}});
    const toggle=panel.querySelector('[aria-label="允许按需回忆本人日记"]');
    assert.equal(toggle.checked,false);
    toggle.checked=true;
    await button('activityGrant').onclick();
    assert.equal(calls[0].intent.memory,memoryOffer);
    render({activity:{state:'enabled',version:1,memoryEnabled:true,memoryAvailable:false,until:Date.now()+60000}});
    assert.match(panel.textContent,/不改读其他来源/);
    assert.equal(panel.querySelector('[aria-label="允许按需回忆本人日记"]'),null);
});

test('native owner: standing grant is explicit and the limited opening stays separate',async t=>{
    const {render,panel,button,calls}=fixture(t);
    render({activity:{state:'off',version:0,ownerModeAvailable:true}});
    await button('activityGrant').onclick();
    assert.equal(calls[0].intent.nativeOwner,true);
    assert.equal(calls[0].intent.until,8640000000000000);
    panel.querySelector('[aria-label="自主许可期限"]').value='15';
    await button('activityGrant').onclick();
    assert.equal(calls[1].intent.nativeOwner,true);
    assert.ok(Math.abs(calls[1].intent.until-Date.now()-900000)<5000);
    const access=panel.querySelector('[aria-label="自主活动权限"]');
    access.value='read';
    access.dispatchEvent(new panel.ownerDocument.defaultView.Event('change'));
    const validity=panel.querySelector('[aria-label="自主许可期限"]');
    assert.equal(validity.value,'60');
    validity.value='15';
    await button('activityGrant').onclick();
    assert.equal(calls[2].intent.nativeOwner,undefined);
    assert.ok(Math.abs(calls[2].intent.until-Date.now()-900000)<5000);
    render({activity:{state:'enabled',nativeOwner:true,until:Date.now()+900000}});
    assert.match(panel.textContent,/有效至/);
    assert.doesNotMatch(panel.textContent,/临时阅读目录|持续有效|undefined/);
    render({activity:{state:'enabled',nativeOwner:true,until:8640000000000000}});
    assert.doesNotMatch(panel.textContent,/临时阅读目录|专属目录|undefined/);
    assert.equal(button('activityRenew'),null);
    assert.ok(button('activityRevoke'));
});

test('observer shows progress without offering signing or an editable grant', t=>{
    const {render,panel}=fixture(t);
    const view={observerOnly:true,candidate,mode:'offer',messageId:candidate.id,items:[accepted],canWait:true,
        activity:{state:'off',version:0,ownerModeAvailable:true,memoryOffer:'x'}};
    render(view);
    assert.match(panel.textContent,/查看进度/);
    assert.match(panel.textContent,/已签目标/);
    assert.doesNotMatch(panel.textContent,/可以接纳|请在桌面确认/);
    assert.equal(panel.querySelector('select,button,input:not([readonly])'),null);
    render({...view,activity:{state:'enabled',nativeOwner:true,waiting:true,until:Date.now()+60000}});
    assert.match(panel.textContent,/已有安排/);
    assert.equal(panel.querySelector('select,button'),null);
});

test('personal project is disclosed and bound only on a new native owner permission', async t=>{
    const {render,panel,button,calls}=fixture(t);
    const projectOffer='/srv/example-owner-space';
    render({activity:{state:'off',version:0,ownerModeAvailable:true,projectOffer}});
    assert.match(panel.textContent,/隔离实验和测试/);
    assert.ok(panel.textContent.includes(projectOffer));
    await button('activityGrant').onclick();
    assert.equal(calls[0].intent.project,projectOffer);
    const access=panel.querySelector('[aria-label="自主活动权限"]');
    access.value='read';
    access.dispatchEvent(new panel.ownerDocument.defaultView.Event('change'));
    await button('activityGrant').onclick();
    assert.ok(!Object.hasOwn(calls[1].intent,'project'));
});

test('public knowledge: an existing personal permission can change only its public access, preserving the wake',async t=>{
    const {render,button,calls}=fixture(t);
    const activity={state:'enabled',id:'a',version:5,nativeOwner:true,waiting:true,until:8640000000000000,webOffer:'https://api.anysearch.com'};
    render({activity});
    await button('activityWeb').onclick();
    assert.equal(calls[0].intent.publicWeb,activity.webOffer);
    assert.equal(calls[0].intent.at,undefined);
    assert.equal(calls[0].intent.until,undefined);
    render({activity:{...activity,publicWeb:activity.webOffer}});
    await button('activityWeb').onclick();
    assert.equal(calls[1].intent.publicWeb,false);
    render({activity,observerOnly:true});
    assert.equal(button('activityWeb'),null);
});

test('incremental sharing signs only the requested switch without opening another window',async t=>{
    const {render,button,calls}=fixture(t);
    const activity={state:'enabled',id:'a',version:9,nativeOwner:true,waiting:true,until:8640000000000000,
        publicWeb:'https://api.anysearch.com',shareOffer:true};
    render({activity});
    await button('activityShare').onclick();
    render({activity:{...activity,state:'paused',shareTopic:'chat'}});
    await button('activityShare').onclick();
    assert.deepEqual(calls.map(x=>x.intent.share),[true,false]);
    for(const {intent} of calls)for(const k of ['at','until','publicWeb','recipient','project'])assert.ok(!Object.hasOwn(intent,k));
    for(const data of [{activity,observerOnly:true},{activity:{...activity,shareOffer:false}}]){
        render(data);
        assert.equal(button('activityShare'),null);
    }
});

test('one activity switch works without signing and never asks for an extra grant',async t=>{
    const {render,panel,button,calls}=fixture(t);
    const activity={toggle:true,canConfigure:true,enabled:true,waiting:true,at:Date.now()+3600000,version:4};
    render({activity,authority:'not-enrolled'},{...scope},{commitmentIdentity:false});
    const input=button('activityToggle');
    assert.ok(input.checked && !input.disabled);
    assert.match(panel.textContent,/下次唤醒/);
    assert.equal(button('activityGrant'),null);
    await input.onchange();
    const {operationId,...intent}=calls[0].intent;
    assert.ok(operationId);
    assert.deepEqual(intent,{kind:'activityToggle',expected:4,enabled:false});
    render({activity:{...activity,enabled:false,version:5},authority:'enrolled'});
    assert.ok(!button('activityToggle').checked);
    assert.equal(button('activityWeb'),null);
    assert.equal(button('activityShare'),null);
    render({activity:{...activity,canConfigure:false}});
    assert.ok(button('activityToggle').disabled);
});

test('activity status explains a blocked wake without exposing private details or promising a next wake',async t=>{
    const {render,panel,button}=fixture(t,{success:false,error:'ACTIVITY_PERSONA_UNAVAILABLE'});
    const activity={toggle:true,enabled:true,canConfigure:true,waiting:true,blocked:true,at:Date.now(),version:3};
    render({activity:{...activity,blockedReason:'WRITE_AUTHORITY_RECEIPT_INVALID'}});
    assert.match(panel.textContent,/本轮未派工，授权记录格式校验失败。原安排已保留/);
    assert.doesNotMatch(panel.textContent,/下次唤醒/);
    assert.ok(!button('activityToggle').disabled);
    render({activity:{...activity,blockedReason:'PRIVATE_DETAIL'}});
    assert.match(panel.textContent,/派工前检查未通过/);
    assert.doesNotMatch(panel.textContent,/PRIVATE_DETAIL/);
    render({activity:{...activity,unknown:true,blockedReason:'ACTIVITY_FENCED'}});
    assert.match(panel.textContent,/待核对/);
    assert.doesNotMatch(panel.textContent,/本轮未派工/);
    render({activity:{...activity,enabled:false,blocked:false}});
    await button('activityToggle').onchange();
    assert.match(panel.textContent,/未开启自主活动，角色配置暂时不可用/);
});
