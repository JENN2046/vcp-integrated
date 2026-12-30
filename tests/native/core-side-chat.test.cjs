'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { BOX, CHAT, coreFixture, localProvider, host, wait } = require('./fixtures/coreSingleHarness.cjs');
const { createTopicExecutionAuthority } = require(CHAT+'/modules/services/topicExecutionAuthority');

async function setup(t,config) {
    const provider = await localProvider(t);
    const f = await coreFixture(t,host(provider).chat,{jevService:null});
    const {descriptor,route,key} = await f.define({config});
    const a = await f.desktop('left');
    const {queue,runtime,data} = a;
    const d = {...descriptor,topicId:'sidechat_123_f0'};
    const file = queue.getHistoryPath(d.itemId,d.topicId);
    await fs.mkdir(path.dirname(file),{recursive:true});
    const marker = {schemaVersion:1,ephemeral:true,agentId:d.itemId,topicId:d.topicId,parentTopicId:descriptor.topicId};
    await fs.writeFile(path.join(path.dirname(file),'sidechat-child.json'),JSON.stringify(marker));
    await fs.writeFile(file,JSON.stringify([{id:'local',role:'user',content:'private fixture',timestamp:1010}]));
    const authority = createTopicExecutionAuthority({appDataRoot:data,getQueue:()=>queue});
    return {provider,f,descriptor,route,key,a,queue,runtime,d,file,authority,db:f.core.store.db};
}

test('paired legacy local history is readable but the transient execution route is retired',async t=>{
    const {provider,f,route,d,authority,queue,runtime}=await setup(t);
    assert.equal((await queue.readSerialized(d))[0].content,'private fixture');
    assert.equal((await authority.classify(d)).code,'LEGACY_SIDE_CHAT_LOCAL_ONLY');
    assert.equal(runtime.runSideChat,undefined);
    const {token}=await f.pair('desktop',['read','execute']);
    const res=await f.request(route.replace('/core/','/core/api/')+'/side-chat',
        {headers:{Authorization:'Bearer '+token},body:{requestId:'old',childId:d.topicId}});
    assert.equal(res.status,404);
    assert.equal(provider.calls.length,0);
});
test('formal activity refreshes over the existing event stream, reconnect catches missed turns',async t=>{
    const {f,descriptor,a,db}=await setup(t);
    const b=await f.desktop('right');
    const events=[];
    b.queue.onActivity=event=>events.push(event);
    const watch=()=>b.runtime.coreSingle.observe(b.runtime.coreSingle.mapping(descriptor));
    await b.queue.getActivityTimes(descriptor.itemId,[descriptor.topicId]);
    watch();
    await wait(()=>b.runtime.coreSingle.lastKey,'observer');
    const turn=async id=>{
        const admitted=await a.runtime.prepareSharedSend({descriptor,serverSession:true,message:{id,role:'user',content:id}});
        await wait(()=>f.core.store.work(admitted.serverSession.executionId)?.status==='completed','reply');
        return db.prepare('SELECT max(created_at) AS at FROM messages').get().at;
    };
    const first=await turn('formal-one');
    await wait(()=>events.some(e=>e.time===first),'first activity');
    await b.runtime.coreSingle.close();
    const second=await turn('formal-two');
    watch();
    await wait(()=>events.some(e=>e.time===second),'reconnect');
    assert.ok(second>first);
    const snapshot=f.core.local.desktopActivity(f.core.historyDeleted);
    assert.deepEqual(f.core.local.desktopActivity(f.core.historyDeleted,snapshot.revision),{revision:snapshot.revision,unchanged:true});
    assert.deepEqual(await b.queue.getActivityTimes(descriptor.itemId,[descriptor.topicId]),[[descriptor.topicId,second]]);
});
test('formal parent delete never erases pre-existing private local side History',async t=>{
    const {a,descriptor,d,file,queue}=await setup(t);
    const sibling=path.dirname(queue.getHistoryPath(d.itemId,'sidechat_124_ac'));
    await fs.mkdir(sibling,{recursive:true});
    await fs.writeFile(path.join(sibling,'sidechat-child.json'),JSON.stringify({
        schemaVersion:1,ephemeral:true,agentId:d.itemId,topicId:'sidechat_124_ac',parentTopicId:'different'
    }));
    assert.equal((await a.runtime.removeDefinition(descriptor)).success,true);
    assert.equal(JSON.parse(await fs.readFile(file,'utf8'))[0].content,'private fixture');
    await fs.access(path.join(sibling,'sidechat-child.json'));
});

// Real desktop IPC handlers with an in-process trusted sender. Electron window,
// preload transport and message painting are the only simulated UI boundaries.
async function windowFixture(t, input, desktop=input.a) {
    const {f,descriptor}=input;
    const {queue,runtime,data}=desktop;
    const authority=createTopicExecutionAuthority({appDataRoot:data,getQueue:()=>queue});
    const {createRequire}=require('node:module');
    const entry=CHAT+'/modules/ipc/chatHandlers.js';
    const load=createRequire(entry);

    const {event,mainWindow}=require(CHAT+'/tests/helpers/trusted-main-sender.cjs').createTrustedMainSender();
    mainWindow.isDestroyed=()=>false;
    const handlers=new Map();
    const ipcMain={handle:(k,h)=>handlers.set(k,h),removeHandler:k=>handlers.delete(k),on(){}};
    const mod={exports:{}};
    const replace={electron:{ipcMain},'../../Groupmodules/topicTitleManager':{},'./workspaceHandlers':{}};
    require('node:vm').runInThisContext('(function(require,module,exports){'+await fs.readFile(entry,'utf8')+'\n})')(
        name=>replace[name]||load(name),mod,mod.exports);
    mod.exports.initialize(mainWindow,{USER_DATA_DIR:queue.userDataDir,APP_DATA_ROOT_IN_PROJECT:data,
        AGENT_DIR:path.join(data,'Agents'),historyMutationQueue:queue,topicExecutionAuthority:authority});
    load('./nativeHistoryHandlers').initialize({ipcMain,historyMutationQueue:queue});
    const bridge=load('../services/nativeSync/queries').registerNativeSyncQueries({ipcMain,getRuntime:()=>runtime,getMainWindow:()=>mainWindow});
    const invoke=(name,...args)=>handlers.get(name)(event,...structuredClone(args));
    const {EventEmitter}=require('node:events');
    const events=new EventEmitter();
    runtime.notify=data=>events.emit('history',data);
    runtime.notifyExecutionStatus=data=>events.emit('status',data);
    const on=name=>fn=>{events.on(name,fn);return ()=>events.off(name,fn);};
    const sent=[], notices=[], calls=[], preparations=[];
    const api={
        getTopicExecutionAuthority:d=>authority.classify(d),
        getNativeExecutionStatus:(...args)=>invoke('native-sync:executions',...args),
        cancelSharedSession:p=>invoke('native-sync:session-cancel',p),
        getNativeHistorySnapshot:(...args)=>invoke('native-history:snapshot',...args),
        getAgentTopics:id=>invoke('get-agent-topics',id), getChatHistory:(...args)=>invoke('get-chat-history',...args),
        onHistoryFileUpdated:on('history'), onNativeExecutionStatusChanged:on('status'),
        saveAgentTopicTitle:(...args)=>invoke('save-agent-topic-title',...args),
        async prepareSharedSend(p){
            if (p.kind==='prepare') {
                preparations.push(p);
                return invoke('native-sync:prepare-send',p);
            }
            calls.push(p);
            const result=await invoke('native-sync:prepare-send',p);
            sent.push(result);
            if (api.lose=== (p.kind || 'send')) {api.lose=null;throw Error('lost receipt');}
            return result;
        },
        async getLatestCanvasContent(){return {content:''};}, async getCachedModels(){return ['synthetic'];}
    };
    const {JSDOM}=load('jsdom');
    const dom=new JSDOM('<div id="chatMessages"><div class="message-item" data-message-id="anchor">PICK</div></div>'+
        '<button id="floatingSelectionSideChatBtn"></button><aside><div id="tabs"></div><div id="views"></div></aside>',
        {pretendToBeVisual:true,url:'https://fixture.invalid/'});
    const win=dom.window,doc=win.document;
    win.Range.prototype.getBoundingClientRect=()=>({top:100,left:50,width:40,height:15});
    const old=globalThis.window;
    globalThis.window=win;
    const modules=CHAT+'/modules/';
    const {createSideChatWiring}=await import(modules+'renderer/sideChatWiring.js');
    const {createSidePaneController}=await import(modules+'ui-system/side-pane/side-pane-controller.js');
    const {defineChatTabType}=await import(modules+'ui-system/side-pane/tab-types/chat.js');
    const {createFloatingSelectionButton}=await import(modules+'renderer/floatingSelectionButton.js');
    const {createSurfaceConversation}=await import(modules+'chat/surfaceConversation.js');
    const {createChatRepository}=await import(modules+'chat/chatRepository.js');
    const {chatManager}=await import(modules+'chatManager.js?side='+require('node:crypto').randomUUID());
    const repo=createChatRepository(api);
    const history=await repo.getHistory(descriptor.itemId,'agent',descriptor.topicId);
    assert.ok(Array.isArray(history));
    const selected={id:descriptor.itemId,type:'agent',name:'Fixture',config:{model:'synthetic'}};
    let controller, disposed=false;
    const uiHelper={showToastNotification:m=>notices.push(m),autoResizeTextarea(){},prompt:async()=> ({value:api.title || 'Nested'})};
    const currentHistory={get:()=>history,set:()=>assert.fail('main projection changed')};
    const selectedItemRef={get:()=>selected},topicIdRef={get:()=>descriptor.topicId};
    chatManager.init({chatRepository:repo,electronAPI:api,uiHelper,modules:{messageRenderer:{}},elements:{},
        refs:{currentSelectedItemRef:selectedItemRef,currentTopicIdRef:topicIdRef,currentChatHistoryRef:currentHistory,
            attachedFilesRef:{get:()=>[]},globalSettingsRef:{get:()=>({})}},mainRendererFunctions:{}});
    const paints=[];
    const wiring=createSideChatWiring({doc,win,chatAPI:api,chatRepository:repo,chatManager,uiHelper,
        selectedItemRef,topicIdRef,historyRef:currentHistory,getController:()=>controller,
        createRenderer({root,conversation}){
            const state=createSurfaceConversation(conversation);
            return {conversation:state,dispose:()=>state.dispose(),createObservedFrame(id,node,body){
                const paint=text=>{body.textContent=text;};
                paint.dispose=()=>paints.push(id);
                return paint;
            },renderer:{async renderHistory(rows){
                root.querySelectorAll('[data-message-id]').forEach(el=>el.remove());
                for(const row of rows){
                    const el=doc.createElement('article');
                    el.className='message-item'; el.dataset.messageId=row.id; el.textContent=row.content;
                    root.append(el);
                }
            }}};
        }});
    const button=createFloatingSelectionButton({doc,win,notify:uiHelper.showToastNotification});
    controller=createSidePaneController({root:doc.querySelector('aside'),tabListElement:doc.querySelector('#tabs'),
        contentContainer:doc.querySelector('#views'),tabTypes:[defineChatTabType({...wiring,onClosed:wiring.onTabClosed,requestClose:wiring.requestTabClose})]});
    controller.setParent(descriptor);
    const close=async()=>{if(disposed)return;disposed=true;await controller.dispose();button.dispose();wiring.dispose();
        await chatManager.dispose();await bridge.close();dom.window.close();globalThis.window=old;};
    t.after(close);
    const tabs=()=>controller.getSnapshot().tabs.filter(row=>row.kind==='chat');
    const click=()=>{
        const range=doc.createRange();range.selectNodeContents(doc.querySelector('#chatMessages .message-item'));
        win.getSelection().removeAllRanges();win.getSelection().addRange(range);
        doc.querySelector('button').click();
    };
    async function ready(){
        await wait(()=>doc.querySelector('.side-chat-textarea:enabled') || notices.length,'branch surface');
        assert.ok(doc.querySelector('.side-chat-textarea:enabled'),JSON.stringify({notices,sent}));
        return tabs()[0].descriptor;
    }
    const send=text=>{const input=doc.querySelector('.side-chat-textarea');input.value=text;input.form.requestSubmit();};
    return {doc,win,wiring,controller,click,ready,send,tabs,sent,notices,api,calls,close,paints,preparations,invoke};
}

function seed({f,key}) {
    f.core.store.ensureConversation(f.core.topic(f.core.local.actor,f.workspace,key,'execute'));
    for (const [id,content] of [['anchor','PICK'],['after','NOT_IN_CHILD']])
        f.core.store.insertMessage({key,id,content,role:'user'});
}

test('selection button → tab → trusted IPC → branch → shared Work; detach, restore on B and never post private drafts',async t=>{
    const input=await setup(t);
    const {f,a,descriptor,key,db,provider,d,file}=input;
    seed(input);
    let complete;
    provider.setReply((_body,res)=>{complete=()=>res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'CHILD_REPLY'},finish_reason:'stop'}]}));});
    const A=await windowFixture(t,input);
    A.win.localStorage.setItem('vcp.sideChat.composer.v1:'+encodeURIComponent(JSON.stringify(
        [d.itemId,descriptor.topicId,d.itemId,d.topicId])), JSON.stringify({version:1,draft:'PRIVATE_DRAFT'}));
    await a.runtime.getExecutionStatus(descriptor);
    A.api.lose='branch';
    A.click();A.click();
    await wait(()=>A.notices.length,'lost creation acknowledgement');
    assert.equal(A.calls.length,1);
    A.notices.length=0;
    A.click();
    const meta=await A.ready();
    assert.ok(meta.formal);
    assert.equal(meta.branch.messageId,'anchor');
    assert.equal(A.calls[0].message.id,A.calls[1].message.id);
    assert.equal(A.sent[0].topicId,meta.child.topicId);
    assert.equal(db.prepare('SELECT count(*) n FROM core_topics').get().n,2);
    await wait(()=>a.runtime.coreSingle.observers.size===2,'main and branch streams');
    A.send('CHILD_INPUT');A.doc.querySelector('form').requestSubmit();
    await wait(()=>A.sent.length===3,'ordinary Work receipt');
    const id=A.sent[2].serverSession?.executionId;
    assert.ok(id,JSON.stringify(A.sent[2]));
    const childKey=f.core.store.work(id).conversation_id;
    assert.equal(childKey,A.sent[1].key);
    await wait(()=>complete,'provider');
    await A.controller.closeTab(A.tabs()[0].id);
    await wait(()=>a.runtime.coreSingle.observers.size===1,'only main observer');
    assert.equal(a.runtime.coreSingle.observer.key,key);
    assert.equal(f.core.store.work(id).status,'running');
    complete();
    await wait(()=>f.core.store.work(id).status==='completed','durable terminal');
    assert.equal(provider.calls.length,1);
    assert.match(JSON.stringify(provider.calls[0]),/PICK.*CHILD_INPUT/);
    assert.doesNotMatch(JSON.stringify(provider.calls),/PRIVATE_DRAFT|private fixture|NOT_IN_CHILD/);
    assert.match(await fs.readFile(file,'utf8'),/private fixture/);
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE conversation_id=?').get(key).n,2);
    await A.close();
    const b=await f.desktop('right');
    const B=await windowFixture(t,input,b);
    const list=await B.wiring.restoreSessions(descriptor.itemId,descriptor.topicId);
    assert.equal(list[0].child.topicId,meta.child.topicId);
    await B.wiring.openSideChat(list[0]);
    await B.ready();
    const replies=()=>[...B.doc.querySelectorAll('.side-chat-messages-container [data-message-id]')].filter(n=>n.textContent==='CHILD_REPLY');
    await wait(()=>replies().length===1,'restored projection');
    const jobs=await b.runtime.getExecutionStatus(meta.child);
    assert.equal(jobs.executions[0].id,id);
    assert.equal(jobs.executions[0].owner,false);
    await assert.rejects(b.runtime.cancelNativeSession({descriptor:meta.child,executionId:id}),/WORK_CONTROL_FORBIDDEN/);
    assert.equal(replies().length,1);
    assert.equal(provider.calls.length,1);
    const denied=await f.request('/core/api/'+f.workspace+'/'+childKey+'/works');
    assert.ok([401,403].includes(denied.status));
    await B.close();
});

test('stream handoff, lost send result, independent nested navigation, explicit stop and owner revocation',async t=>{
    const input=await setup(t,{name:'Fixture',model:'synthetic',systemPrompt:'Fixture',streamOutput:true});
    const {f,a,descriptor,db,provider}=input;
    seed(input);
    let finish;
    provider.setReply((_body,res)=>{
        res.setHeader('Content-Type','text/event-stream');
        const chunk=(content,finish_reason)=>'data: '+JSON.stringify({choices:[{delta:{content},finish_reason}]})+'\n\n';
        res.write(chunk('FIRST ',null));
        finish=()=>res.end(chunk('SECOND','stop')+'data: [DONE]\n\n');
    });
    const A=await windowFixture(t,input);
    A.click();
    const meta=await A.ready();
    const sid=A.sent[0].key;
    const first=A.tabs()[0];
    A.api.lose='send';
    A.send('one request');
    await wait(()=>finish && A.sent.length===3,'stream request');
    const work=A.sent[1].serverSession.executionId;
    assert.equal(A.sent[2].serverSession?.executionId,work,JSON.stringify(A.sent[2]));
    const root=A.doc.querySelector('.side-chat-messages-container');
    await wait(()=>root.querySelector('.native-sync-live-message')?.textContent.includes('FIRST'),'live branch only');
    assert.doesNotMatch(A.doc.querySelector('#chatMessages').textContent,/FIRST/);
    finish();
    await wait(()=>f.core.store.work(work).status==='completed','reply');
    await wait(()=>!root.querySelector('.native-sync-live-message') && root.textContent.includes('FIRST SECOND'),'preview retired');
    assert.deepEqual(A.paints,['reply_'+work]);
    assert.equal(root.textContent.split('FIRST SECOND').length,2);
    assert.equal(provider.calls.length,1);
    assert.equal(db.prepare('SELECT count(*) n FROM works WHERE conversation_id=?').get(sid).n,1);
    A.doc.querySelector('.branch-rail-fork').click();
    await wait(()=>A.tabs().length===2,'nested branch');
    const nested=A.tabs()[1];
    assert.equal(nested.descriptor.forkFromTopicId,meta.child.topicId);
    assert.equal(nested.descriptor.branch.sourceKey,sid);
    assert.equal(nested.descriptor.branch.messageId,f.core.store.work(work).reply_message_id);
    await A.controller.closeTab(nested.id);
    A.controller.activateTab(first.id);
    await A.controller.closeTab(first.id);
    await A.wiring.openSideChat(meta);
    await wait(()=>A.doc.querySelector('.side-chat-textarea:enabled'),'remounted');
    assert.equal(provider.calls.length,1);
    assert.equal(A.doc.querySelector('.side-chat-textarea').value,'');
    assert.equal(A.calls[2].kind,'receipt');
    assert.equal(A.sent[2].serverSession.executionId,work);
    A.send('stop request');
    await wait(()=>provider.calls.length===2 && A.sent.length===5,'second stream');
    const next=A.sent.at(-1).serverSession.executionId;
    const b=await f.desktop('watch',await f.pair('desktop',['read']));
    const watched=await b.runtime.getExecutionStatus(meta.child);
    assert.equal(watched.executions.find(x=>x.id===next).canCancel,false);
    await assert.rejects(b.runtime.cancelNativeSession({descriptor:meta.child,executionId:next}));
    assert.equal(f.core.store.work(next).status,'running');
    await wait(()=>A.doc.querySelector('.side-chat-stop-btn:not([hidden])'),'explicit cancel button');
    A.doc.querySelector('.side-chat-stop-btn').click();
    await wait(()=>f.core.store.work(next).status==='cancelled','cancelled');
    assert.equal(provider.calls.length,2);
    const id=f.core.store.work(work).principal.slice('desktop:'.length);
    assert.equal(db.prepare('DELETE FROM mobile_sessions WHERE id=?').run(id).changes,1);
    await assert.rejects(a.runtime.getExecutionStatus(meta.child));
    await assert.rejects(a.runtime.cancelNativeSession({descriptor:meta.child,executionId:next}));
    await A.close();
});

test('branch lost tool receipt: restart preserves the same unknown invocation, B reads only, original A explicitly releases',async t=>{
    const input=await setup(t);
    const {f,a,descriptor}=input;
    seed(input);
    const execution=require(BOX+'/modules/requestExecutionContext');
    let calls=0;
    t.mock.method(f.options.chat,'executeTurn',async()=>{
        execution.assertDispatch();
        const lost=Error('lost synthetic tool result');
        return execution.runToolInvocation({pluginName:'FixtureBrowser',unconfirmedError:lost},async()=>{
            calls++;
            throw lost;
        });
    });
    const A=await windowFixture(t,input);
    A.click();
    const meta=await A.ready();
    A.send('perform once');
    await wait(()=>A.sent.length===2,'Work receipt');
    const id=A.sent[1].serverSession.executionId;
    await wait(()=>f.core.store.work(id).status==='review_required','unknown');
    const evidence=()=>f.core.store.db.prepare('SELECT id,status FROM work_invocations WHERE work_id=?').all(id);
    const original=evidence();
    assert.deepEqual(original.map(x=>x.status),['unknown']);
    await A.close();
    await a.close();
    await f.restart();
    const b=await f.desktop('observer');
    const status=await b.runtime.getExecutionStatus(meta.child);
    const job=status.executions.find(row=>row.id===id);
    assert.equal(job.state,'review_required');
    assert.equal(job.canAbandon,false);
    const owner=await f.desktop('left');
    const observed=await owner.runtime.getExecutionStatus(meta.child);
    const payload={descriptor:meta.child,requestId:id,confirmed:true,evidenceVersion:observed.executions[0].recovery.evidenceVersion};
    await assert.rejects(b.runtime.abandonSharedSend(payload),/WORK_CONTROL_FORBIDDEN/);
    assert.equal((await owner.runtime.abandonSharedSend(payload)).status,'review_released');
    assert.deepEqual(evidence(),original);
    assert.equal(calls,1);
    assert.equal(f.core.store.work(id).conversation_id,A.sent[0].key);
    assert.equal(f.core.store.work(id).reply_message_id,null);
});

test('lost HTTPS admission response and severed SSE recover one official result without sending again',async t=>{
    const input=await setup(t);
    const {a,provider,db,descriptor}=input;
    seed(input);
    let closeStream, finish, opened=0, posts=0, lookups=0;
    const send=a.runtime.send;
    const observe=a.runtime.observeRequest;
    t.mock.method(a.runtime,'send',async(route,options)=>{
        const result=await send(route,options);
        if(route.endsWith('/send')){
            posts++;
            throw Object.assign(Error('synthetic lost HTTPS reply'),{code:'NETWORK_UNAVAILABLE'});
        }
        if(route.includes('/receipt?')) lookups++;
        return result;
    });
    t.mock.method(a.runtime,'observeRequest',(route,signal)=>{
        const connection=new AbortController();
        closeStream=()=>connection.abort();
        opened++;
        return observe(route,AbortSignal.any([signal,connection.signal]));
    });
    provider.setReply((_body,res)=>{finish=()=>res.end(JSON.stringify({
        choices:[{message:{role:'assistant',content:'AFTER_NETWORK_LOSS'},finish_reason:'stop'}]}));});
    const A=await windowFixture(t,input);
    A.click(); A.click();
    const meta=await A.ready();
    assert.equal(A.tabs().length,1);
    assert.equal(A.doc.querySelectorAll('.side-chat-reference-box').length,1);
    await wait(()=>opened===1,'first SSE subscription');
    A.send('do not repeat');
    await wait(()=>finish && A.sent.length===2,'receipt resolved');
    const id=A.sent[1].serverSession.executionId;
    closeStream();
    finish();
    await wait(()=>input.f.core.store.work(id).status==='completed','committed offline');
    await wait(()=>opened>=2 && A.doc.querySelector('.side-chat-messages-container').textContent.includes('AFTER_NETWORK_LOSS'),
        'ordinary SSE catch-up with committed history');
    assert.equal(posts,1);
    assert.equal(lookups,1);
    assert.equal(provider.calls.length,1);
    assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,1);
    assert.equal(A.doc.querySelectorAll('.side-chat-messages-container [data-message-id]').length,3);
    assert.equal(A.doc.querySelector('.side-chat-textarea').value,'');
    // History and /works arrive independently on reconnect. A preliminary
    // status card may still be present, but never a duplicate reply body.
    const preview=A.doc.querySelector('.native-sync-live-message');
    if (preview) {
        assert.doesNotMatch(preview.textContent,/AFTER_NETWORK_LOSS/);
        const since=Date.now();
        await wait(()=>!A.doc.querySelector('.native-sync-live-message'),'terminal status catch-up');
        t.diagnostic('status card retired after history in '+(Date.now()-since)+' ms');
    }
    assert.equal(A.doc.querySelectorAll('.native-sync-live-message').length,0);
    const next=await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    assert.ok(next);
    assert.equal(A.tabs().length,2);
    assert.notEqual(A.tabs()[1].descriptor.child.topicId,meta.child.topicId);
    const first=A.tabs()[0];
    const rail=Array.from(A.doc.querySelectorAll('.side-chat-surface')).at(-1);
    const node=()=>Array.from(rail.querySelectorAll('.branch-rail-row')).find(el=>el.dataset.topicId===meta.child.topicId);
    await wait(node,'branch navigation');
    node().click();
    await wait(()=>A.controller.getSnapshot().activeTabId===first.id,'switch to first branch');
    assert.equal(posts,1);
    assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE conversation_id=?').get(input.key).n,2);
    await A.close();
});

test('pending create freezes the original ordinal across close, reuses T2, and permits a later intentional fork',async t=>{
    const input=await setup(t);seed(input);
    const A=await windowFixture(t,input);
    const fork=sourceMessageId=>A.wiring.openSideChat({forceNew:true,sourceMessageId});
    await fork('anchor');
    const first=A.tabs()[0];
    A.api.lose='branch';
    await fork('after');
    const original=A.sent.find(r=>r.branch?.messageId==='after');
    assert.ok(original);
    await A.controller.closeTab(first.id);
    await fork('after');
    const retry=A.sent.at(-1);
    assert.equal(retry.topicId,original.topicId,JSON.stringify({retry,notices:A.notices}));
    assert.equal(A.tabs()[0].descriptor.child.topicId,original.topicId);
    assert.equal(A.calls[1].name,A.calls[2].name);
    await fork('after');
    assert.notEqual(A.tabs().at(-1).descriptor.child.topicId,original.topicId);
    assert.equal(input.db.prepare('SELECT count(*) n FROM core_topics').get().n,4);
    await A.close();
});

test('pending create cannot replay on a different pairing, original pairing can resume after a changed title',async t=>{
    const input=await setup(t);seed(input);
    const A=await windowFixture(t,input);
    const fork=(ui,title)=>ui.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor',title});
    A.api.lose='branch';
    await fork(A,'SELECTED_PRIVATE_EXCERPT');
    const original=A.sent[0];
    assert.ok(original.topicId);
    const slots=Object.entries(A.win.localStorage).filter(([k])=>k.startsWith('vcp.branch.request:'));
    assert.equal(slots.length,1);
    assert.doesNotMatch(JSON.stringify(slots),/SELECTED_PRIVATE_EXCERPT|PICK/);
    await A.close();
    const B=await windowFixture(t,input,await input.f.desktop('other-binding'));
    for(const [key,value] of slots) B.win.localStorage.setItem(key,value);
    await fork(B,'changed');
    const count=()=>input.db.prepare('SELECT count(*) n FROM core_topics').get().n;
    assert.equal(count(),2,'re-pair created a second T2');
    assert.equal(B.win.localStorage.getItem(slots[0][0]),slots[0][1]);
    await B.close();
    const again=await windowFixture(t,input);
    for(const [key,value] of slots) again.win.localStorage.setItem(key,value);
    await fork(again,'changed');
    assert.equal(again.tabs()[0]?.descriptor.child.topicId,original.topicId);
    assert.equal(again.win.localStorage.getItem(slots[0][0]),null);
    assert.equal(again.tabs()[0].descriptor.title,'changed');
    assert.equal(again.calls[0].name,A.calls[0].name);
    assert.equal(again.calls[0].message.id,A.calls[0].message.id);
    assert.equal(count(),2);
    await again.close();
});

test('accepted send loses IPC plus receipt and history: remount never offers it as a fresh send',async t=>{
    const input=await setup(t);seed(input);
    const {a,f,db,provider}=input;
    const A=await windowFixture(t,input);
    await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    const meta=await A.ready();
    const api=A.api, prepare=api.prepareSharedSend, history=api.getNativeHistorySnapshot;
    let offline=false,checks=0;
    api.prepareSharedSend=async p=>{
        if (p.kind==='receipt' && offline) {checks++;throw Error('lookup disconnected');}
        try {return await prepare(p);}
        catch(e){offline=true;throw e;}
    };
    api.getNativeHistorySnapshot=(...args)=>offline ? Promise.reject(Error('history disconnected')) : history(...args);
    A.api.lose='send';
    const text='intentional repeat fixture';
    A.send(text);
    await wait(()=>checks && !A.doc.querySelector('form[aria-busy]'),'IPC and receipt lost');
    const id=A.sent[1].serverSession.executionId;
    await wait(()=>f.core.store.work(id).status==='completed','first Work completed');
    const before=A.doc.querySelector('textarea').value;
    const pendingSlot=()=>Object.values(A.win.localStorage).find(value=>value.includes('pendingSubmission'));
    assert.ok(pendingSlot());
    assert.doesNotMatch(pendingSlot(),/intentional repeat fixture|PICK/);
    await A.controller.closeTab(A.tabs()[0].id);
    offline=false;
    await A.wiring.openSideChat(meta);
    await wait(()=>A.doc.querySelector('.side-chat-textarea:enabled'),'read history after reconnect');
    const textarea=A.doc.querySelector('.side-chat-textarea');
    const reopened=textarea.value;
    textarea.form.requestSubmit();
    await new Promise(resolve=>setTimeout(resolve,150));
    const count=()=>db.prepare('SELECT count(*) n FROM works WHERE conversation_id=?').get(A.sent[0].key).n;
    assert.equal(count(),1,JSON.stringify({before,reopened,notices:A.notices,providerCalls:provider.calls.length}));
    assert.equal(before,'');
    assert.equal(reopened,'');
    assert.ok(A.sent.some((r,i)=>A.calls[i].kind==='receipt' && r.serverSession?.executionId===id));
    assert.equal(pendingSlot(),undefined);
    assert.doesNotMatch(A.notices.join(' '),/尚未发送|本次未发送/);
    assert.equal(provider.calls.length,1);
    assert.equal(A.doc.querySelectorAll('.side-chat-messages-container [data-message-id]').length,3);
    A.send(text);
    await wait(()=>count()===2 && provider.calls.length===2,'intentional repeat accepted');
    assert.equal(count(),2);
    await A.close();
});

test('explicit refusal before acceptance restores the input without any Work',async t=>{
    const input=await setup(t);seed(input);
    const A=await windowFixture(t,input);
    await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    await A.ready();
    A.api.prepareSharedSend=async()=>({success:false,error:'CORE_WORKSPACE_FORBIDDEN'});
    A.send('retain this draft');
    await wait(()=>A.doc.querySelector('.side-chat-textarea')?.value==='retain this draft' &&
        !A.doc.querySelector('form[aria-busy]'),'rejected draft');
    assert.equal(input.db.prepare('SELECT count(*) n FROM works').get().n,0);
    await A.close();
});

test('native nested fork retries a lost creation under its original payload, then renames normally',async t=>{
    const input=await setup(t);seed(input);
    const A=await windowFixture(t,input);
    await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    const parent=await A.ready();
    await wait(()=>A.doc.querySelector('.branch-rail-fork'),'native rail mounted');
    const button=A.doc.querySelector('.branch-rail-fork');
    A.api.title='NESTED_PRIVATE_TITLE';
    A.api.lose='branch';
    button.click();
    await wait(()=>A.sent.length===2,'original nested response dropped');
    const original=A.sent[1];
    assert.ok(original.topicId);
    assert.doesNotMatch(JSON.stringify(Object.entries(A.win.localStorage)),/NESTED_PRIVATE_TITLE/);
    A.api.title='New title';
    button.click();
    await wait(()=>A.tabs().length===2,'resumed nested branch');
    const nested=A.tabs()[1].descriptor;
    assert.equal(nested.child.topicId,original.topicId);
    assert.equal(nested.forkFromTopicId,parent.child.topicId);
    assert.deepEqual(A.calls[2],A.calls[1]);
    assert.equal(nested.title,'New title');
    assert.equal(input.f.core.local.definition(input.f.core.local.row(input.f.workspace,original.key)).name,'New title');
    assert.equal(input.db.prepare('SELECT count(*) n FROM core_topics').get().n,3);
    await A.close();
});

test('HTTPS reply and lookup unavailable together: pending clicks query only, clear only the original durable draft',async t=>{
    const input=await setup(t);seed(input);
    const {a,provider,db}=input;
    const A=await windowFixture(t,input);
    await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    const meta=await A.ready();
    const send=a.runtime.send;
    let posts=0, disconnected=true, checks=0;
    t.mock.method(a.runtime,'send',async(route,options)=>{
        if (route.includes('/receipt?') && disconnected) {
            checks++;
            throw Object.assign(Error('lookup interrupted'),{code:'NETWORK_UNAVAILABLE'});
        }
        const response=await send(route,options);
        if(route.endsWith('/send') && ++posts===1) throw Object.assign(Error('transient'),{code:'NETWORK_UNAVAILABLE'});
        return response;
    });
    A.send('repeatable');
    const pending=()=>A.doc.querySelector('[data-status-code="pending-receipt"]');
    await wait(()=>checks>1 && pending(),'waiting for receipt');
    const file=a.runtime.coreSingle.file(a.runtime.coreSingle.mapping(meta.child),'draft');
    const draft=async()=>JSON.parse(await fs.readFile(file,'utf8'));
    const row=db.prepare('SELECT id,request_id FROM works').get();
    assert.equal((await draft()).requestId,row.request_id);
    const before=checks;
    pending().click();
    await wait(()=>checks>before && pending(),'check again while disconnected');
    assert.equal(posts,1);
    disconnected=false;
    pending().click();
    await wait(async()=>!pending() && !(await draft()).requestId,'resolved draft');
    assert.equal(posts,1);
    assert.ok(A.sent.some(r=>r.serverSession?.executionId===row.id));
    await wait(()=>input.f.core.store.work(row.id).status==='completed','first terminal');
    A.send('repeatable');
    await wait(()=>posts===2 && provider.calls.length===2,'new deliberate send');
    assert.equal(db.prepare('SELECT COUNT(DISTINCT request_id) n FROM works').get().n,2);
    await A.close();
});

for (const cut of ['ipc','https']) test('empty receipt after '+cut+' loss allows explicit recovery with the original id only',async t=>{
    const input=await setup(t);seed(input);
    const {a,db,f,provider}=input;
    const A=await windowFixture(t,input);
    await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    const meta=await A.ready();
    const invoke=A.api.prepareSharedSend, send=a.runtime.send;
    let blocked=true, requests=[], empty=0, original;
    A.api.prepareSharedSend=async p=>{
        if (!p.kind && !p.localOnly && p.serverSession) {
            original ||= structuredClone(p);
            if (blocked && cut==='ipc') throw Error('IPC interrupted before main');
        }
        return invoke(p);
    };
    t.mock.method(a.runtime,'send',async(route,options)=>{
        if (route.endsWith('/send')) {
            requests.push(structuredClone(options.body));
            if (blocked && cut==='https') throw Object.assign(Error('send never arrived'),{code:'NETWORK_UNAVAILABLE'});
        }
        const result=await send(route,options);
        if (route.includes('/receipt?') && result.executions.length===0) empty++;
        return result;
    });
    const count=()=>db.prepare('SELECT count(*) n FROM works').get().n;
    const pending=()=>A.doc.querySelector('[data-status-code="pending-receipt"]');
    const text='NEVER_RECEIVED_'+cut;
    A.send(text);
    await wait(()=>original && pending() && empty>=2,'original receipt is empty');
    const before=empty;
    A.doc.querySelector('.side-chat-textarea').form.requestSubmit();
    await wait(()=>empty>before && pending(),'normal send only checks');
    await A.controller.closeTab(A.tabs()[0].id);
    blocked=false;
    await A.wiring.openSideChat(meta);
    await wait(()=>pending() && A.doc.querySelector('.side-chat-textarea:enabled'),'remount queries original');
    const file=a.runtime.coreSingle.file(a.runtime.coreSingle.mapping(meta.child),'draft');
    const stored=await fs.readFile(file,'utf8').then(JSON.parse,()=>null);
    const resume=()=>A.doc.querySelector('[data-action="resume-original"]:not([hidden]):enabled');
    // On remount, change_seq can start another authenticated lookup between
    // rendering the pending hint and finishing the draft read above.
    const started=Date.now();
    await wait(()=>pending() && resume(),'recoverable original after remount');
    t.diagnostic('resume action ready after draft read in '+(Date.now()-started)+' ms');
    t.diagnostic(JSON.stringify({cut,empty,stored:stored?.requestId===original.message.requestId,
        workCount:count(),posts:requests.length,pending:Boolean(pending()),resume:Boolean(resume())}));
    assert.equal(count(),0);
    assert.equal(provider.calls.length,0);
    assert.equal(requests.length,cut==='ipc'?0:1);
    assert.equal(A.preparations.length,1);
    assert.equal(A.preparations[0].message.requestId,original.message.requestId);
    assert.doesNotMatch(JSON.stringify(Object.entries(A.win.localStorage)),/NEVER_RECEIVED/);
    assert.ok(resume(),'no explicit original-request action after repeated successful empty receipt reads');
    assert.notEqual(A.doc.querySelector('.side-chat-persistence-badge'),resume());
    const textarea=A.doc.querySelector('.side-chat-textarea');
    assert.equal(textarea.value,'');
    textarea.value='FRESH_DRAFT';
    resume().click();
    await wait(()=>count()===1 && provider.calls.length===1 && !pending() &&
        !Object.values(A.win.localStorage).some(s=>s.includes('pendingSubmission')),'explicit recovery');
    assert.equal(db.prepare('SELECT request_id FROM works').get().request_id,original.message.requestId);
    assert.equal(requests.at(-1).text,text);
    assert.equal(requests.at(-1).requestId,original.message.requestId);
    assert.equal(textarea.value,'FRESH_DRAFT');
    if (cut==='https') assert.deepEqual(requests[1],requests[0]);
    const id=db.prepare('SELECT id FROM works').get().id;
    await wait(()=>f.core.store.work(id).status==='completed','original complete');
    await wait(()=>!A.doc.querySelector('.side-chat-stop-btn:not([hidden])'),'idle');
    textarea.form.requestSubmit();
    await wait(()=>count()===2 && provider.calls.length===2,'continue using new draft');
    assert.equal(requests.at(-1).text,'FRESH_DRAFT');
    assert.notEqual(requests.at(-1).requestId,original.message.requestId);
    await A.close();
});

for (const loss of ['before','after']) test('preparation IPC lost '+loss+' host: no admission, input remains editable',async t=>{
    const input=await setup(t);seed(input);
    const A=await windowFixture(t,input);
    await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    await A.ready();
    const invoke=A.api.prepareSharedSend;
    let cut=true;
    A.api.prepareSharedSend=async p=>{
        if (cut && p.kind==='prepare') {
            cut=false;
            if (loss==='after') await invoke(p);
            throw Error('lost before dispatch');
        }
        return invoke(p);
    };
    A.send('unsubmitted');
    const inputEl=A.doc.querySelector('.side-chat-textarea');
    await wait(()=>!cut && inputEl.value==='unsubmitted' && !inputEl.form.hasAttribute('aria-busy'),'editable');
    assert.equal(input.provider.calls.length,0);
    assert.equal(input.db.prepare('SELECT count(*) n FROM works').get().n,0);
    A.send('user edited replacement');
    await wait(()=>input.provider.calls.length===1,'edited submission');
    assert.match(JSON.stringify(input.provider.calls),/user edited replacement/);
    assert.doesNotMatch(JSON.stringify(input.provider.calls),/unsubmitted/);
    await A.close();
});

for (const arrival of ['before-recheck','after-empty']) test('late original '+arrival+' and explicit recovery share one Work',async t=>{
    const input=await setup(t);seed(input);
    const {a,db,f,provider}=input;
    const A=await windowFixture(t,input);
    await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    const meta=await A.ready();
    const send=a.runtime.send;
    let offline=false, resuming=false, original, delayed, lateId, checks=0, attempts=0;
    t.mock.method(a.runtime,'send',async(route,options)=>{
        if (route.endsWith('/send')) {
            attempts++;
            if (!original) {
                original=structuredClone(options.body);
                delayed=async()=>{lateId=(await send(route,{body:original})).id;};
                throw Object.assign(Error('original delayed'),{code:'NETWORK_UNAVAILABLE'});
            }
            assert.deepEqual(options.body,original);
        }
        if (route.includes('/receipt?')) {
            checks++;
            if (offline) throw Object.assign(Error('offline'),{code:'NETWORK_UNAVAILABLE'});
            if (resuming) {
                resuming=false;
                if (arrival==='before-recheck') await delayed();
                const receipt=await send(route,options);
                if (arrival==='after-empty') {
                    assert.deepEqual(receipt.executions,[]);
                    await delayed();
                }
                return receipt;
            }
        }
        return send(route,options);
    });
    A.send('immutable original');
    const button=()=>A.doc.querySelector('[data-action="resume-original"]:not([hidden])');
    await wait(button,'explicit original request recovery');
    const originalId=original.requestId;
    const op=A.preparations[0].message;
    const b=await f.desktop('unauthorized');
    await assert.rejects(b.runtime.prepareSharedSend({kind:'resume',descriptor:meta.child,message:{
        requestId:originalId,submissionScope:op.submissionScope,viewOwned:true
    }}),/CORE_SUBMISSION_BINDING_CHANGED/);
    offline=true;
    const before=checks;
    button().click();
    await wait(()=>checks>before && !button() && A.doc.querySelector('[data-status-code="pending-receipt"]'),'failed check');
    assert.equal(attempts,1);
    assert.equal(provider.calls.length,0);
    offline=false;
    A.doc.querySelector('[data-status-code="pending-receipt"]').click();
    await wait(button,'connection restored');
    resuming=true;
    const retry=button();
    retry.click(); retry.click();
    await wait(()=>lateId && f.core.store.work(lateId).status==='completed' && !retry.disabled,'settled original');
    assert.equal(attempts,arrival==='after-empty'?2:1);
    assert.equal(provider.calls.length,1);
    assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,1);
    assert.equal(f.core.store.work(lateId).request_id,originalId);
    assert.equal(A.calls.filter(p=>p.kind==='resume').length,2,'one offline check and one explicit recovery');
    assert.equal(A.sent.findLast(r=>r.serverSession)?.serverSession.executionId,lateId);
    await A.close();
});

test('definitive /send rejection after preparation restores editable text and leaves no dispatchable draft',async t=>{
    const input=await setup(t);seed(input);
    const A=await windowFixture(t,input);
    await A.wiring.openSideChat({forceNew:true,sourceMessageId:'anchor'});
    const meta=await A.ready();
    const {runtime}=input.a;
    const send=runtime.send;
    let refuse=true;
    t.mock.method(runtime,'send',async(route,options)=>{
        if (route.endsWith('/send') && refuse) {
            refuse=false;
            throw Object.assign(Error('refused'),{status:403,code:'CORE_WORKSPACE_FORBIDDEN'});
        }
        return send(route,options);
    });
    A.send('refused once');
    const textarea=A.doc.querySelector('.side-chat-textarea');
    await wait(()=>!refuse && textarea.value==='refused once' && !textarea.form.hasAttribute('aria-busy'),'editable refusal');
    const draft=runtime.coreSingle.file(runtime.coreSingle.mapping(meta.child),'draft');
    assert.deepEqual(JSON.parse(await fs.readFile(draft,'utf8')),{});
    assert.equal(input.provider.calls.length,0);
    A.send('edited after rejection');
    await wait(()=>input.provider.calls.length===1,'edited text accepted');
    assert.match(JSON.stringify(input.provider.calls),/edited after rejection/);
    assert.doesNotMatch(JSON.stringify(input.provider.calls),/refused once/);
    await A.close();
});

test('S6 paired reads and stale local branch anchors cannot publish an unadmitted draft',async t=>{
    const input=await setup(t);
    const {a,descriptor,f,db,key,provider}=input;
    const file=path.join(a.data,'Agents',descriptor.itemId,'config.json');
    const config=JSON.parse(await fs.readFile(file,'utf8'));
    const draft={id:'offline_only',name:'UNSENT_LOCAL_TITLE',draft:'PRIVATE_DRAFT',branch:{sourceKey:key,messageId:'local-anchor'}};
    config.topics.push(draft);
    await fs.writeFile(file,JSON.stringify(config));
    const A=await windowFixture(t,input);
    const stale={...descriptor,topicId:draft.id};
    const count=()=>db.prepare('SELECT COUNT(*) AS n FROM core_topics WHERE native_topic=?').get(draft.id).n;
    const row=(await A.api.getAgentTopics(descriptor.itemId)).find(v=>v.id===draft.id);
    const read=await A.api.getNativeHistorySnapshot(descriptor.itemId,'agent',draft.id);
    const onRead=count();
    await assert.rejects(a.runtime.prepareSharedSend({descriptor:stale,kind:'branch',name:'test',
        targetMessage:{id:'local-anchor',revision:1},message:{id:'draft-fork-retry'}}));
    t.diagnostic(JSON.stringify({visibleAsBranch:!!row.branchParentId,onRead,afterFork:count(),readError:read.error}));
    assert.equal(onRead,0);
    assert.equal(count(),0);
    assert.equal(row.branchParentId??null,null);
    assert.equal(provider.calls.length,0);
    assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')).topics.find(t=>t.id===draft.id),draft);
    assert.equal((await (await f.mobile()).call(input.route+'/works')).works.length,0);
});

test('S6 cold and live directory recover authoritative lineage, preserving legacy local preferences',async t=>{
    const input=await setup(t);
    const {a,f,key,descriptor}=input;
    seed(input);
    const other=await f.define({ownerId:descriptor.itemId,topicId:'plain'});
    const phone=await f.mobile();
    const branch=await phone.call('/core/personal/topic-creation',{requestId:'existing-child',name:'Branch',
        sourceKey:key,branchFrom:{messageId:'anchor',revision:1}});
    const file=path.join(a.data,'Agents',descriptor.itemId,'config.json');
    const read=async()=>JSON.parse(await fs.readFile(file,'utf8'));
    const owner=await read();
    owner.topics.push({id:other.descriptor.topicId,name:'plain',branch:{sourceKey:key,messageId:'fake'},pinned:true},
        {id:branch.topicId,name:'Branch',categoryId:'native',branch:{sourceKey:other.key,messageId:'stale'}});
    await fs.writeFile(file,JSON.stringify(owner));
    await a.runtime.onTopicRevision(f.core.local.desktopTopicRevision(f.core.historyDeleted));
    const project=async client=>{
        const view=await windowFixture(t,input,client);
        try{
            const rows=await view.api.getAgentTopics(descriptor.itemId);
            const child=rows.find(row=>row.id===branch.topicId),plain=rows.find(row=>row.id==='plain');
            assert.equal(plain.pinned,true);
            assert.equal(child.categoryId,'native');
            return [child.branchParentId,child.branch?.messageId,plain.branchParentId??null];
        }finally{await view.close();}
    };
    const live=await project(a);
    await a.close();
    const b=await f.desktop('left');
    const cold=await project(b);
    t.diagnostic(JSON.stringify({live,cold}));
    assert.deepEqual(live,['default','anchor',null]);
    assert.deepEqual(cold,live);
});

test('S6 an old temporary request cannot resume or be published, including unknown effects after two restarts',async t=>{
    const {f,a,key,descriptor,d,provider,db,file}=await setup(t);
    const {createHash,randomUUID}=require('node:crypto');
    const hash=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
    const grant=await f.pair('desktop',['read','execute']);
    const principal='desktop:'+grant.deviceId;
    const side='side_'+hash([principal,key,d.topicId]);
    const route='/core/api/personal/'+key+'/side-chat';
    const headers={authorization:'Bearer '+grant.token,'x-vcp-core-storage-id':f.core.store.storageId};
    const id=randomUUID(),requestId='side_'+hash([d.topicId,'old-message']);
    const command={op:'send',key:side,input:{sideDigest:hash(['synthetic'])}};
    const store=f.core.store;
    store.ensureConversation({workspace:f.workspace,key:side,ownerId:descriptor.itemId});
    const enqueue=db.prepare("INSERT INTO works(id,conversation_id,principal,request_id,status,admitted_seq,frozen_config_json,dispatched,created_at) VALUES(?,?,?,?,?,0,'{}',?,?)");
    store.command(principal,requestId,command,()=>{
        enqueue.run(id,side,principal,requestId,'running',1,Date.now());
        db.prepare("INSERT INTO work_invocations(id,work_id,plugin_name,status) VALUES(?,?,'Synthetic','dispatched')").run(randomUUID(),id);
        return {workId:id};
    });
    const waiting=randomUUID();
    enqueue.run(waiting,side,principal,randomUUID(),'queued',0,Date.now());
    await a.close();
    for(let i=0;i<2;i++){
        await f.restart();
        const s=f.core.store;
        const response=await f.request(route,{headers,body:{requestId,childId:d.topicId,messages:[{role:'user',content:'LEGACY_LOCAL'}]}});
        assert.equal(response.status,404);
        assert.equal(s.replay(principal,requestId,command).workId,id);
        assert.equal(s.work(id).status,'review_required');
        assert.equal(s.work(waiting).status,'cancelled');
        assert.equal(s.work(id).reply_message_id,null);
        assert.equal(s.db.prepare('SELECT status FROM work_invocations WHERE work_id=?').get(id).status,'unknown');
        assert.equal(s.db.prepare('SELECT count(*) AS n FROM messages').get().n,0);
        assert.equal(s.db.prepare('SELECT count(*) AS n FROM works').get().n,2);
        assert.equal(provider.calls.length,0);
        assert.match(await fs.readFile(file,'utf8'),/private fixture/);
    }
});

test('S6 passive status, stale rename and remove do not define a missing paired topic',async t=>{
    const {a,f,descriptor,db}=await setup(t);
    const file=path.join(a.data,'Agents',descriptor.itemId,'config.json');
    const owner=JSON.parse(await fs.readFile(file,'utf8'));
    const ids=['status_only','rename_only','remove_only','fork_only'];
    owner.topics.push(...ids.map(id=>({id,name:'local-'+id})));
    await fs.writeFile(file,JSON.stringify(owner));
    const d=topicId=>({...descriptor,topicId});
    const operations=[
        ()=>a.runtime.getExecutionStatus(d(ids[0])),
        ()=>a.runtime.renameTopic(d(ids[1]),'new name'),
        ()=>a.runtime.removeDefinition(d(ids[2])),
        ()=>a.runtime.prepareSharedSend({descriptor:d(ids[3]),kind:'branch',name:'clone',
            targetMessage:{id:'missing',revision:1},message:{id:'absent-fork'}})
    ];
    const states=[];
    for(const run of operations){
        try{await run();states.push('success');}catch(e){states.push(e.code);}
    }
    const rows=db.prepare('SELECT native_topic,deleted FROM core_topics WHERE native_topic<>?').all('default');
    t.diagnostic(JSON.stringify({states,rows}));
    assert.deepEqual(rows,[]);
    assert.deepEqual((JSON.parse(await fs.readFile(file,'utf8'))).topics,owner.topics);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM works').get().n,0);
});

test('S6 old local child name cannot be admitted as a new formal agent topic over the private reader',async t=>{
    const {a,f,d,db,provider,queue,file}=await setup(t);
    const {token}=await f.pair('desktop',['read','execute','config']);
    const key=require(CHAT+'/modules/services/localCoreRuntime').mapTopic(d).sharedId;
    const headers={authorization:'Bearer '+token,'x-vcp-core-storage-id':f.core.store.storageId};
    const body={ownerId:d.itemId,ownerType:d.itemType,topicId:d.topicId,name:'ambiguous',version:0,
        config:{name:'Fixture',model:'synthetic',systemPrompt:'Isolated fixture.'}};
    const res=await f.request('/core/api/personal/'+key+'/definition',{method:'PUT',headers,body});
    await a.runtime.onTopicRevision(f.core.local.desktopTopicRevision(f.core.historyDeleted));
    let readable;
    try{await queue.assertSideChat(d);readable=(await queue.readSerialized(d))[0].content==='private fixture';}catch(e){readable=e.code;}
    t.diagnostic(JSON.stringify({status:res.status,readable}));
    assert.equal(res.status,400);
    assert.equal(readable,true);
    assert.match(await fs.readFile(file,'utf8'),/private fixture/);
    assert.equal(db.prepare('SELECT count(*) n FROM core_topics WHERE id=?').get(key).n,0);
    assert.equal(provider.calls.length,0);
});

test('S6 retired desktop IPC retains local history, gives an explicit refusal and never sends it',async t=>{
    const input=await setup(t);
    const {d,db,provider,file}=input;
    const old=await windowFixture(t,input);
    const before=await fs.readFile(file,'utf8');
    const history=await old.api.getChatHistory(d.itemId,d.topicId);
    assert.equal(history[0].content,'private fixture');
    const result=await old.invoke('send-to-vcp',provider.url,'fixture-only',history,{stream:false},'legacy-id',false,
        {agentId:d.itemId,topicId:d.topicId});
    assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,0);
    assert.equal(provider.calls.length,0);
    assert.equal(await fs.readFile(file,'utf8'),before);
    t.diagnostic(JSON.stringify({error:result.errorCode}));
    assert.equal(result.errorCode,'LEGACY_SIDE_CHAT_LOCAL_ONLY');
});

function installLegacyCollision({d,key,db,f}){
    const shared=require(CHAT+'/modules/services/localCoreRuntime').mapTopic(d).sharedId;
    // Simulate the preceding Core accepting a definition under a reserved native ID.
    db.prepare('INSERT INTO core_topics(id,owner_type,owner_id,native_topic,configuration,hash,version,origin_source) SELECT ?,owner_type,owner_id,?,configuration,hash,version,origin_source FROM core_topics WHERE id=?')
        .run(shared,d.topicId,key);
    f.core.store.ensureConversation({workspace:f.workspace,key:shared,ownerId:d.itemId});
    f.core.store.insertMessage({key:shared,id:'other-record',role:'user',content:'FORMAL_COLLISION'});
    return shared;
}

test('S6 prior Core with colliding child ID does not shadow the local file or merge a draft',async t=>{
    const input=await setup(t);
    const {a,d,db,provider,f,file}=input;
    const shared=installLegacyCollision(input);
    const profile=path.join(a.data,'Agents',d.itemId,'config.json');
    const meta=path.join(path.dirname(file),'sidechat-metadata.json');
    const local={schemaVersion:1,parent:input.descriptor,child:d,rootTopicId:d.topicId,
        draft:'PRIVATE_OFFLINE_DRAFT',parentSnapshot:[{id:'private-parent',content:'PRIVATE_ORIGIN'}]};
    await fs.writeFile(meta,JSON.stringify(local));
    await a.runtime.onTopicRevision(f.core.local.desktopTopicRevision(f.core.historyDeleted));
    await a.close();
    const b=await f.desktop('left');
    const view=await windowFixture(t,input,b);
    assert.equal((await view.api.getChatHistory(d.itemId,d.topicId))[0].content,'private fixture');
    assert.ok(!JSON.parse(await fs.readFile(profile,'utf8')).topics.some(t=>t.id===d.topicId));
    assert.equal((await view.api.getTopicExecutionAuthority(d)).code,'LEGACY_SIDE_CHAT_LOCAL_ONLY');
    assert.deepEqual(JSON.parse(await fs.readFile(meta,'utf8')),local);
    assert.equal(f.core.store.compactionHistory(shared)[0].content,'FORMAL_COLLISION');
    assert.equal(provider.calls.length,0);
    assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,0);
    await assert.rejects(b.runtime.getExecutionStatus(d),{code:'LEGACY_SIDE_CHAT_LOCAL_ONLY'});
    await assert.rejects(b.runtime.coreSingle.history(d),{code:'LEGACY_SIDE_CHAT_LOCAL_ONLY'});
    await assert.rejects(b.runtime.removeDefinition(d),{code:'LEGACY_SIDE_CHAT_LOCAL_ONLY'});
});

test('S6 two native default topics and old owner-relative IDs remain independent across reconnect',async t=>{
    const {f,a,key,descriptor,provider}=await setup(t);
    const second=await f.define({ownerId:'agentB',topicId:'default'});
    const old=await f.define({ownerId:descriptor.itemId,topicId:'topic_1670000000000_old'});
    const rows=[{key,descriptor},second,old];
    for(const row of rows){
        f.core.store.ensureConversation({workspace:f.workspace,key:row.key,ownerId:row.descriptor.itemId});
        f.core.store.insertMessage({key:row.key,id:'m_'+row.key,content:row.key,role:'user'});
    }
    await a.runtime.onTopicRevision(f.core.local.desktopTopicRevision(f.core.historyDeleted));
    const verify=async client=>{
        for(const row of rows){
            assert.equal(client.runtime.coreSingle.mapping(row.descriptor).sharedId,row.key);
            const history=await client.runtime.coreSingle.history(row.descriptor);
            assert.deepEqual(history.history.map(m=>m.content),[row.key]);
        }
    };
    await verify(a);
    await a.close();
    await f.restart();
    await verify(await f.desktop('left'));
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM core_topics').get().n,3);
    assert.equal(provider.calls.length,0);
});

test('S6 pre-existing mixed catalog preserves ambiguous legacy metadata without restoring a formal link',async t=>{
    const input=await setup(t);
    const {a,d,f,descriptor,key,file,provider}=input;
    await a.close();
    const nativeFile=path.join(a.data,'Agents',d.itemId,'config.json');
    const catalog=path.join(a.data,'.vcp-core','catalog.json');
    const current=JSON.parse(await fs.readFile(nativeFile,'utf8'));
    const prior=JSON.parse(await fs.readFile(catalog,'utf8'));
    const contested={id:d.topicId,name:'legacy',branch:{sourceKey:key,messageId:'ghost'},
        draft:'PRESERVE_UNVERIFIED_LOCAL_DRAFT'};
    current.topics.push(contested);
    prior['agent:'+d.itemId].push(d.topicId);
    await fs.writeFile(nativeFile,JSON.stringify(current));
    await fs.writeFile(catalog,JSON.stringify(prior));
    const b=await f.desktop('left');
    const view=await windowFixture(t,input,b);
    const disk=JSON.parse(await fs.readFile(nativeFile,'utf8'));
    const preserved=disk.topics.find(t=>t.id===d.topicId);
    t.diagnostic('ambiguous cached draft preserved: '+Boolean(preserved));
    assert.deepEqual(preserved,contested);
    const shown=await view.api.getAgentTopics(descriptor.itemId);
    assert.equal(shown.some(t=>t.id===d.topicId && t.branchParentId),false);
    assert.equal((await view.api.getTopicExecutionAuthority(d)).success,false);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM core_topics').get().n,1);
    assert.match(await fs.readFile(file,'utf8'),/private fixture/);
    assert.equal(provider.calls.length,0);
});

test('S6 unverifiable marker and unimported ordinary history stay local across failure and retry',async t=>{
    const input=await setup(t);
    const {f,a,d,file,provider,descriptor,db}=input;
    const marker=path.join(path.dirname(file),'sidechat-child.json');
    const bytes=await fs.readFile(file);
    const changed=JSON.stringify({schemaVersion:1,ephemeral:true,agentId:'other',topicId:d.topicId,parentTopicId:'default'});
    await fs.writeFile(marker,changed);
    const config=path.join(a.data,'Agents',d.itemId,'config.json');
    const owner=JSON.parse(await fs.readFile(config,'utf8'));
    const ordinary={...descriptor,topicId:'offline_history'};
    owner.topics.push({id:ordinary.topicId,name:'offline'});
    await fs.writeFile(config,JSON.stringify(owner));
    const original=a.queue.getHistoryPath(ordinary.itemId,ordinary.topicId);
    await fs.mkdir(path.dirname(original),{recursive:true});
    await fs.writeFile(original,bytes);
    const view=await windowFixture(t,input);
    for(let i=0;i<2;i++){
        assert.equal((await view.api.getTopicExecutionAuthority(d)).success,false);
        const snapshot=await view.api.getNativeHistorySnapshot(d.itemId,'agent',d.topicId);
        assert.equal(snapshot.error,'SIDE_CHAT_CHILD_UNVERIFIED');
        assert.equal(snapshot.history,undefined);
        await assert.rejects(a.runtime.coreSingle.defineTopic(ordinary),{code:'CORE_OFFLINE_HISTORY_IMPORT_REQUIRED'});
        assert.equal((await a.runtime.prepareSharedSend({descriptor:d,message:{id:'legacy-send',content:'PRIVATE'}})).handled,false);
    }
    assert.deepEqual(await fs.readFile(file),bytes);
    assert.deepEqual(await fs.readFile(original),bytes);
    assert.equal(await fs.readFile(marker,'utf8'),changed);
    assert.equal(db.prepare('SELECT count(*) n FROM core_topics').get().n,1);
    assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,0);
    assert.equal(provider.calls.length,0);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM messages').get().n,0);
});

test('S6b reserved child cannot enter deletion, activation or commitment review via a paired main window',async t=>{
    const input=await setup(t);
    const {f,a,d,key,descriptor,db,file,provider}=input;
    seed(input);
    const collision=installLegacyCollision(input);
    const fork=await (await f.mobile()).call('/core/personal/topic-creation',{
        sourceKey:key,branchFrom:{messageId:'anchor',revision:1},requestId:'control-fork-01',name:'T2'
    });
    const original=await fs.readFile(file);
    const formal=f.core.store.compactionHistory(collision);
    await a.close();
    const {createCommitmentReview}=require(CHAT+'/modules/services/trustedConversation/commitments.cjs');
    const {prepareNativeDeletion}=await import(CHAT+'/modules/chat/nativeDirectoryActions.mjs');
    const calls=[];
    const review=createCommitmentReview({
        identityFor:async()=>({}),
        transportFor:()=>({authenticate:async()=>({
            session:{sessionId:'synthetic'},client:{implementationProfileId:'vcp_chat.c2.r3',productionAdmission:'DENIED'}
        })}),
        confirm:async()=>assert.fail('no signing in a routing test')
    });
    const grant=await f.pair('desktop',['read','execute','config']);
    const b=await f.desktop('left',grant,CHAT,(target,intent)=>{
        calls.push(['review',target.topic]);
        return review(target,intent);
    });
    const {invoke}=await windowFixture(t,input,b);
    const outgoing=[];
    const send=b.runtime.send;
    t.mock.method(b.runtime,'send',(route,options)=>{
        if(/\/(activity|responsibilities)$/.test(route))outgoing.push(route);
        return send(route,options);
    });
    const api={getNativeDeletionContext:scope=>invoke('native-sync:directory-context',scope)};
    const control=(descriptor,kind)=>invoke('native-sync:commitment',{descriptor,
        intent:{kind,operationId:require('node:crypto').randomUUID(),enabled:false,expected:0}});
    const run=async descriptor=>{
        const deletion=await prepareNativeDeletion(api,descriptor).catch(e=>({error:e.message}));
        const activity=await control(descriptor,'activityToggle');
        const responsibility=await control(descriptor,'pause');
        return {deletion,activity,responsibility};
    };
    // The normal HTTPS routes enforce session, topic, storage and config checks.
    // Replace only the targets after authorization. Never start a real activity
    // or create, change or sign a responsibility.
    const prior=f.core.commitments;
    f.core.commitments={
        progress:{activity:{toggle(actor,topic,body){
            assert.equal(actor.deviceId,grant.deviceId);
            calls.push(['activity',topic.key]);
            return {operationId:body.operationId,version:1,state:'paused'};
        }}},
        handle(actor,topic,body){
            assert.equal(actor.deviceId,grant.deviceId);
            assert.equal(body.sessionId,'synthetic');
            calls.push(['responsibilities',topic.key]);
            return {choice:'defer'};
        }
    };
    try{
        const owner=await prepareNativeDeletion(api,{itemType:'agent',itemId:d.itemId});
        assert.deepEqual(owner,{success:true,core:true,kind:'shared'});
        const ordinary=async (descriptor,id)=>{
            const {deletion,activity,responsibility}=await run(descriptor);
            assert.equal(deletion.sharedId,id);
            assert.equal(activity.receipt?.state,'paused',JSON.stringify(activity));
            assert.equal(responsibility.choice,'defer',JSON.stringify(responsibility));
            assert.deepEqual(calls.splice(0),[['activity',id],['review',id],['responsibilities',id]]);
            assert.deepEqual(outgoing.splice(0),['activity','responsibilities'].map(action=>
                b.runtime.base+'/'+f.workspace+'/'+id+'/'+action));
        };
        await ordinary(descriptor,key);
        await ordinary({...descriptor,topicId:fork.topicId},fork.key);
        const bad=await run(d);
        t.diagnostic(JSON.stringify({sharedDeletion:bad.deletion.sharedId===collision,outgoing:outgoing.length,
            reached:calls.filter(([,id])=>id===collision).map(([stage])=>stage),
            errors:Object.values(bad).map(r=>r.error||null)}));
        assert.deepEqual(await fs.readFile(file),original);
        assert.deepEqual(f.core.store.compactionHistory(collision),formal);
        assert.equal(db.prepare('SELECT count(*) n FROM works').get().n,0);
        assert.equal(provider.calls.length,0);
        assert.deepEqual(calls,[]);
        assert.deepEqual(outgoing,[]);
        for(const result of Object.values(bad)){
            assert.equal(result.error,'LEGACY_SIDE_CHAT_LOCAL_ONLY');
            assert.equal(result.sharedId,undefined);
        }
        await ordinary(descriptor,key);
    }finally{f.core.commitments=prior;}
});
