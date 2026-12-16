import assert from 'node:assert/strict';
import {test} from 'node:test';
import {JSDOM} from 'jsdom';
import {agentCommitments} from '../modules/renderer/agentCommitments.mjs';

const scope = {ownerType:'agent',ownerId:'nobao',topicId:'one'};
const candidate = {id:'message-1',text:'等两份资料到齐后请核对差异。'};
const accepted = {id:'responsibility-1',state:'accepted',version:4,intentVersion:3,goal:candidate.text,
    originalGoal:'旧目标',understanding:'<i>对话</i>'};

function fixture(t) {
    const {window}=new JSDOM('<main><div id="chat"></div></main>');
    const doc=window.document;
    const calls=[];
    let displayed;
    const control=agentCommitments(doc.querySelector('#chat'),{
        async manageCommitment(payload) { calls.push(payload);return {success:true,cancelled:true}; }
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
