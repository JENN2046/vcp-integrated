'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const Manager=require('../TDBKnowledge').constructor;
const LightMemo=require('../Plugin/LightMemo/LightMemo').constructor;
const Placeholder=require('../Plugin/RAGDiaryPlugin/TDBPlaceholderProcessor');
test('optional native cold hybrid weight validates config and preserves historical defaults',async()=>{
 const old=process.env.TDB_KNOWLEDGE_HYBRID_ALPHA;
 try{
  delete process.env.TDB_KNOWLEDGE_HYBRID_ALPHA;
  assert.equal(new Manager().config.hybridAlpha,undefined);
  process.env.TDB_KNOWLEDGE_HYBRID_ALPHA='0.75';
  assert.equal(new Manager().config.hybridAlpha,0.75);
  assert.equal(new Manager({hybridAlpha:0}).config.hybridAlpha,0);
  assert.equal(new Manager({hybridAlpha:1}).config.hybridAlpha,1);
  for(const v of ['-0.1','1.01','NaN','Infinity','abc']){process.env.TDB_KNOWLEDGE_HYBRID_ALPHA=v;assert.throws(()=>new Manager(),RangeError)}
  process.env.TDB_KNOWLEDGE_HYBRID_ALPHA='';
  assert.equal(new Manager().config.hybridAlpha,undefined);
 }finally{if(old===undefined)delete process.env.TDB_KNOWLEDGE_HYBRID_ALPHA;else process.env.TDB_KNOWLEDGE_HYBRID_ALPHA=old}
});
test('LightMemo and native cold placeholder forward one configured weight, preserving K and legacy defaults',async()=>{
 for(const [config,expected] of [[{},.65],[{hybridAlpha:.75},.75],[{hybridAlpha:0},0]]){
  const observations=[];
  const manager={config,async search(q,o){observations.push(o);return []},async searchWithVector(v,q,o){observations.push(o);return []}};
  const light=new LightMemo();light.tdbKnowledgeManager=manager;
  await light._handleColdKnowledgeSearch({query:'synthetic',libraries:['Fixture'],k:8,rerank:false,jev:false});
  const rag=new Placeholder({});rag.setTdbKnowledgeManager(manager);
  await rag._retrieve([1,0],'synthetic',['Fixture'],{k:8,useRerank:false,useExpand:false});
  assert.equal(observations.length,2);
  for(const o of observations){assert.equal(o.hybridAlpha,expected);assert.equal(o.topK,8);assert.equal(o.expandDepth,1);assert.equal(o.minScore,.1)}
 }
});
test('native manager honors explicit per-query weight before host config and retains base default',async()=>{
 for(const [config,requested,expected] of [[{},undefined,.7],[{hybridAlpha:.75},undefined,.75],[{hybridAlpha:.75},.2,.2]]){
  const manager=new Manager(config);let seen;
  manager.getOrOpenLibrary=()=>({db:{searchHybrid(v,q,k,d,m,alpha){seen=alpha;return []}}});
  manager._beginLibraryUse=()=>{};manager._endLibraryUse=()=>{};
  await manager._searchLibraryUnlocked('Fixture','query',[1,0],{hybridAlpha:requested});
  assert.equal(seen,expected);
 }
});
