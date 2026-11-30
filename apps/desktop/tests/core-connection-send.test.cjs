'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const { parse } = require('acorn');
const desktop = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(desktop, 'modules/chatManager.js'), 'utf8');
const ast = parse(source, { ecmaVersion:'latest', sourceType:'module' });
const factory = ast.body.flatMap(node => node.declaration?.declarations || []).find(node => node.id.name === 'chatManager');
const send = factory.init.callee.body.body.find(node => node.type === 'FunctionDeclaration' && node.id.name === 'handleSendMessage');
const flow = send.body.body.find(node => node.type === 'TryStatement' && node.finalizer);
const boundary = flow.block.body.find(node => node.type === 'VariableDeclaration' && node.declarations.some(({id}) => id.name === 'optimisticHistory'));
assert(boundary);
// Existing native-send-fixture approach: execute the original renderer through
// admission, before unrelated history/model work, with its real finalizer.
const fragment = source.slice(send.start, boundary.start) + 'return "PREPARE_REACHED";\n} finally ' +
 source.slice(flow.finalizer.start, flow.finalizer.end) + '\n}';
async function runCase(itemType, core, url) {
 const input={value:'synthetic connection send',addEventListener(){},removeEventListener(){}};
 const calls={prepare:[],group:0,toasts:[],modals:[]};
 let history=[],attachments=[];
 const scope={
  elements:{messageInput:input},mainDrafts:null,window:{dispatchEvent(){}},
  currentSelectedItemRef:{get:()=>({id:'synthetic-owner',type:itemType,name:'Synthetic'})},
  currentTopicIdRef:{get:()=>'synthetic-topic'},
  currentChatHistoryRef:{get:()=>history,set:v=>{history=v;}},
  globalSettingsRef:{get:()=>({vcpServerUrl:url,userName:'Synthetic'})},
  attachedFilesRef:{get:()=>attachments,set:v=>{attachments=v;}},
  messageRenderer:{async renderMessage(){return null;}},
  uiHelper:{showToastNotification:(message,type)=>calls.toasts.push({message,type}),openModal:name=>calls.modals.push(name),autoResizeTextarea(){}},
  electronAPI:{
   async setTopicUnread(){return {success:true};},
   async prepareNativeConversation(){return {handled:false};},
   async prepareSharedSend(payload){calls.prepare.push(payload);return {success:true,handled:true,core:true,userMessage:{...payload.message},history:[{...payload.message}]};}
  },
  executionAuthority:async()=>core?{kind:'shared',core:true}:{kind:'local'},
  groupRenderer:{async handleSendGroupMessage(){calls.group++;}},
  notifySendStateChanged(){},setNextUiEmptyStateActive(){},isContextCompacting:()=>false,
  pendingSendContexts:new Set(),pendingSendControls:new Map(),pendingUserProjections:new Map(),
  itemListManager:null,restoredLocalInput:null,mainRendererFunctions:{},isCanvasWindowOpen:false,
  beginSharedProjection:()=>null,settleSharedProjection(){},observeSharedProjection(){},
  orderSharedHistory(){throw Error('Unexpected legacy shared history path');},sharedPendingUserIds:new Set(),historySyncGeneration:0
 };
 const fn=new Function(...Object.keys(scope),
  'let itemSelectionGeneration=0;let topicSelectionGeneration=0;\n'+fragment+'\nreturn handleSendMessage;')(...Object.values(scope));
 const returned=await fn();
 assert.equal(scope.pendingSendContexts.size,0);
 assert.equal(scope.pendingSendControls.size,0);
 assert.equal(input.value,'synthetic connection send');
 return {...calls,returned};
}
for(const itemType of ['agent','group']){
 test('Core '+itemType+' send does not require a second direct VCP URL',async()=>{
  const out=await runCase(itemType,true,'');
  assert.equal(out.prepare.length,itemType==='agent'?1:0);
  assert.equal(out.group,itemType==='group'?1:0);
  if(itemType==='agent')assert.equal(out.prepare[0].serverSession,true);
  assert.deepEqual(out.modals,[]);
 });
 test('direct '+itemType+' send still requires its endpoint',async()=>{
  const out=await runCase(itemType,false,'');
  assert.equal(out.prepare.length,0);assert.equal(out.group,0);
  assert.deepEqual(out.modals,['globalSettingsModal']);
 });
}
const groupSource=fs.readFileSync(path.join(desktop,'Groupmodules/grouprenderer.js'),'utf8');
const groupStart=groupSource.indexOf('    async function handleSendGroupMessage()');
const groupBoundary=groupSource.indexOf('        const sendKey = ',groupStart);
assert(groupStart>=0&&groupBoundary>groupStart);
const groupFragment=groupSource.slice(groupStart,groupBoundary)+'return "ADMITTED";\n}';
async function groupAdmission(core,url){
 const toasts=[],modals=[];
 const scope={
  mainRendererElements:{messageInput:{value:'synthetic group draft'}},
  mainRendererFunctions:{getAttachedFiles:()=>[]},
  currentSelectedItemRef:{get:()=>({id:'synthetic-group',type:'group'})},
  currentTopicIdRef:{get:()=>'synthetic-topic'},
  globalSettings:{get:()=>({vcpServerUrl:url})},
  electronAPI:{getTopicExecutionAuthority:async()=>({success:true,kind:core?'shared':'local',core})},
  uiHelper:{showToastNotification:m=>toasts.push(m),openModal:m=>modals.push(m)}
 };
 const fn=new Function(...Object.keys(scope),groupFragment+'\nreturn handleSendGroupMessage;')(...Object.values(scope));
 return {result:await fn(),toasts,modals};
}
test('native group renderer reaches admission without a VCP URL under Core authority',async()=>{
 const out=await groupAdmission(true,'');assert.equal(out.result,'ADMITTED');assert.deepEqual(out.modals,[]);
});
test('native group renderer preserves direct endpoint checks',async()=>{
 const empty=await groupAdmission(false,'');assert.equal(empty.result,undefined);assert.deepEqual(empty.modals,['globalSettingsModal']);
 const configured=await groupAdmission(false,'http://synthetic.invalid');assert.equal(configured.result,'ADMITTED');
});
