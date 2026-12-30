'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),{JSDOM}=require('jsdom');
const source=fs.readFileSync(process.env.NS_TOPIC_LIST_SOURCE || path.join(__dirname,'../modules/topicListManager.js'),'utf8'),turn=()=>new Promise(r=>setImmediate(r));
async function mount(kind='agent'){
 const dom=new JSDOM('<section id="tabContentTopics" class="active"><button id="topicSortMode"></button><ul class="topic-list" id="topicList"></ul></section>',{runScripts:'outside-only'}),w=dom.window;w.requestAnimationFrame=fn=>fn();w.cancelAnimationFrame=()=>{};
 w.IntersectionObserver=class{constructor(callback){this.callback=callback}observe(li){queueMicrotask(()=>this.callback([{target:li,isIntersecting:true}]))}unobserve(){}disconnect(){}};
 let listener,removed=0,reads=0,hold=null,topics=[{id:'old',name:'Old'}],selection={id:'local_owner',type:kind,name:'Synthetic',config:{__nativeSyncSharedBase:{sharedId:'shared_owner'}}};
 w.eval(fs.readFileSync(path.join(__dirname, '../modules/shared/topicOrder.js'), 'utf8'));
    w.eval(source);w.topicListManager.init({elements:{topicListContainer:w.document.querySelector('section')},electronAPI:{onSharedDirectoryChanged(fn){listener=fn;return()=>{removed++;listener=null}},getAgentConfig:load,getAgentGroupConfig:load},chatRepository:{getHistory:async()=>[]},refs:{currentSelectedItemRef:{get:()=>selection},currentTopicIdRef:{get:()=> 'old'}},uiHelper:{},mainRendererFunctions:{updateCurrentItemConfig(){}},topicSelectionReadiness:{isReady:()=>true,defer(){}}});
 async function load(){reads++;return hold?hold():{topics:structuredClone(topics)}}
 await w.topicListManager.loadTopicList();await turn();
 return {w,rows:()=>Array.from(w.document.querySelectorAll('.topic-item')).map(x=>x.dataset.topicId),reads:()=>reads,removed:()=>removed,topics:v=>topics=v,select:v=>selection=v,hold:v=>hold=v,emit(v){listener?.(v)},listener:()=>listener,close(){w.topicListManager.dispose();dom.window.close()}};
}
const notice={kind:'topic',id:'new',topicId:'new',ownerId:'local_owner',ownerType:'agent',ownerSharedId:'shared_owner',sharedId:'shared_new',sharedSpaceId:'shared_space',version:1};
test('a materialized remote topic automatically enters the already open list without reopening it',async()=>{const x=await mount();try{x.topics([{id:'old',name:'Old'},{id:'new',name:'New'}]);x.emit(notice);await turn();await turn();assert.deepEqual(x.rows(),['old','new'])}finally{x.close()}});
test('group directory event uses its actual owner and duplicate notices coalesce',async()=>{const x=await mount('group');try{x.topics([{id:'new',name:'New'}]);const before=x.reads();for(let i=0;i<8;i++)x.emit({...notice,ownerType:'group'});await turn();await turn();assert.deepEqual(x.rows(),['new']);assert.equal(x.reads()-before,1)}finally{x.close()}});
test('wrong owner, kind, shared owner and malformed topic identities cannot refresh this list',async()=>{const x=await mount();try{const before=x.reads();for(const patch of[{ownerId:'foreign'},{ownerType:'group'},{ownerSharedId:'foreign_shared'},{topicId:undefined},{id:'other'},{sharedId:undefined}])x.emit({...notice,...patch});await turn();assert.equal(x.reads(),before)}finally{x.close()}});
test('a delete notice rereads authoritative config and an old add notice cannot resurrect it',async()=>{const x=await mount();try{x.topics([{id:'new',name:'New'}]);x.emit(notice);await turn();await turn();x.topics([{id:'old',name:'Old'}]);x.emit({...notice,deleted:true,version:2});x.emit(notice);await turn();await turn();assert.deepEqual(x.rows(),['old'])}finally{x.close()}});
test('switching owners rejects an older in-flight list and disposal cancels queued callbacks',async()=>{const x=await mount();try{let resolve;x.hold(()=>new Promise(r=>resolve=r));x.emit(notice);await turn();x.select({id:'another',type:'agent'});resolve({topics:[{id:'stale',name:'Stale'}]});await turn();assert.ok(!x.rows().includes('stale'));const late=x.listener(),before=x.reads();x.w.topicListManager.dispose();late?.(notice);await turn();assert.equal(x.reads(),before);assert.equal(x.removed(),1)}finally{x.close()}});
test('a hidden topic list remains untouched until its normal reopen',async()=>{const x=await mount();try{x.w.document.querySelector('section').classList.remove('active');const before=x.reads();x.emit(notice);await turn();assert.equal(x.reads(),before)}finally{x.close()}});
test('a newly selected owner invalidation is not lost behind the previous owner read',async()=>{const x=await mount();try{let resolve;x.hold(()=>new Promise(r=>resolve=r));x.emit(notice);await turn();x.select({id:'another',type:'agent',config:{__nativeSyncSharedBase:{sharedId:'shared_other'}}});x.hold(null);x.topics([{id:'new-other',name:'New other'}]);x.emit({...notice,ownerId:'another',ownerSharedId:'shared_other'});resolve({topics:[{id:'stale',name:'Stale'}]});await turn();await turn();assert.deepEqual(x.rows(),['new-other'])}finally{x.close()}});

test('Core owner invalidation orders native IDs despite clock skew, never overwrites creation facts', async () => {
    const x = await mount();
    try {
        const now = Date.now();
        const id = 'topic_' + (now + 3500) + '_7b6f50b4-0d9b-4527-91e0-ca8d36b86ad2';
        const topics = [{ id:'old', name:'Old', createdAt:now-500 }, { id, name:'From Windows', createdAt:null }];
        x.topics(topics);
        const hint = {core:true,ownerType:'agent',ownerId:'local_owner'};
        await x.emit({...hint,ownerId:'not_selected'});
        assert.deepEqual(x.rows(),['old']);
        await x.emit(hint);
        await turn();
        assert.deepEqual(x.rows(),[id,'old']);
        assert.equal(topics[1].createdAt,null);
    } finally { x.close(); }
});
