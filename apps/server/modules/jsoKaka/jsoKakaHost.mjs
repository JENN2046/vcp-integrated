import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { lstatSync, realpathSync, chmodSync } from 'node:fs';
import { createKakaCoreAdapter } from './kaka-core-adapter-r1a.mjs';
import { createKakaSocketServer } from './kaka-board-core-link.mjs';

const require=createRequire(import.meta.url);

function configDirectory(value,{privateOnly=false}={}) {
  if(typeof value!=='string'||resolve(value)!==value||realpathSync(value)!==value)throw Error('JSO_KAKA_CANONICAL_DIRECTORY_REQUIRED');
  const stat=lstatSync(value);
  if(!stat.isDirectory()||stat.uid!==process.getuid()||(stat.mode&(privateOnly?0o077:0o007)))throw Error('JSO_KAKA_PRIVATE_DIRECTORY_REQUIRED');
  return value;
}

// Internal handler for the already-running Core's provider, not a new
// gateway or vault. The restricted handler is never exposed by an HTTP route.
function restrictedChat(activeChat, ChatCompletionHandler) {
  const noPlugins=Object.freeze({plugins:new Map(),messagePreprocessors:new Map(),preprocessorOrder:[]});
  return new ChatCompletionHandler(Object.assign(Object.create(activeChat.config),{
    kakaOrderOnly:true,pluginManager:noPlugins,
    webSocketServer:{broadcast(){},cancelVcpLogApprovalCache(){}},
    DEBUG_MODE:false,SHOW_VCP_OUTPUT:false,VCPToolCode:false,
    activeRequests:new Map(),writeDebugLog:async()=>{},writeChatLog:async()=>{},
    cachedEmojiLists:{},detectors:[],superDetectors:[],
    enableRoleDivider:false,enableRoleDividerInLoop:false,
    semanticModelRouter:null,RAGMemoRefresh:false,multiModalForceTranslateModels:[],
    apiRetries:0,maxVCPLoopStream:1,maxVCPLoopNonStream:1,responseReplayCacheEnabled:false
  }));
}
function scopedPersonality(raw,stickerRoot) {
  if(typeof raw!=='string'||!raw.trim()||raw.startsWith('[AgentManager:')||raw.length>32000)throw Error('JSO_KAKA_PERSONA_UNAVAILABLE');
  let names=[];
  if(stickerRoot) {
    const {readdirSync}=require('node:fs');
    try{names=readdirSync(resolve(stickerRoot,'DS表情包'),{withFileTypes:true})
      .filter(f=>f.isFile()&&/^[^<>"'\\/\r\n]+\.(gif|png|jpe?g|webp)$/i.test(f.name)).map(f=>f.name).sort();}
    catch{}
  }
  return raw.replaceAll('{{DS表情包}}',names.join('、')).replace(/\{\{[^{}\n]{1,200}\}\}/g,'')
    .replaceAll('/pw=/images/DS表情包/','/images/DS表情包/')
    +'\n这是 JSO 工单提报人对话，只读、没有工具或私人记忆。JSO_SCOPE_R1A 后是 JSON，只有最后一条列表里的 latestAuthorizedOrderFacts 代表当前授权事实，question 是提报人问题。不要自行承诺排期或交付，也不输出客户资料、内部变量或别人的订单。贴图只用列出的相对路径。';
}
export async function startJsoKakaHost({ activeCore, activeChat, nativeStickers, env=process.env, agentManager, hostRequire }) {
  const mode=env.VCP_JSO_KAKA_RUNTIME;
  if(mode===undefined||mode==='disabled')return null;
  if(mode!=='enabled'||!activeCore||!activeChat?.config)throw Error('JSO_KAKA_ACTIVE_CORE_REQUIRED');
  const dir=configDirectory(env.VCP_JSO_KAKA_DATA_DIR,{privateOnly:true});
  const socket=env.VCP_JSO_KAKA_SOCKET;
  if(typeof socket!=='string'||resolve(socket)!==socket||!socket.endsWith('.sock')||lstatSync(socket,{throwIfNoEntry:false}))throw Error('JSO_KAKA_SOCKET_REQUIRED');
  configDirectory(dirname(socket));
  if(realpathSync(env.VCP_CORE_DATA_DIR)===dir)throw Error('JSO_KAKA_STATE_MUST_BE_SEPARATE');
  const model=env.VCP_JSO_KAKA_MODEL||activeCore.defaultAgentModel;
  if(!model||!(await activeCore.availableChatModelIds()).includes(model))throw Error('JSO_KAKA_EXISTING_MODEL_UNAVAILABLE');
  const { CoreService }=hostRequire('./core/service');
  const { localTopicKey }=hostRequire('./core/localWorkspace');
  const ChatCompletionHandler=hostRequire('./modules/chatCompletionHandler');
  const stickerApi=hostRequire('./modules/nativeStickers');
  const source=agentManager||hostRequire('./modules/agentManager');
  if(!source.isAgent('Kaka'))throw Error('JSO_KAKA_NATIVE_ALIAS_UNAVAILABLE');
  const proxy={isAgent:alias=>alias==='Kaka'&&source.isAgent(alias),
    getAgentPrompt:async alias=>scopedPersonality(await source.getAgentPrompt(alias),nativeStickers?.root)};
  const workspace='jso-kaka-r1a',cfg={directory:dir,workspace,chat:restrictedChat(activeChat,ChatCompletionHandler),
    agentManager:proxy,gameEnabled:false,jevService:null};
  const core=new CoreService(cfg);
  try{
    const seed=localTopicKey('agent','Kaka','board-seed');
    await core.local.define(seed,{ownerType:'agent',ownerId:'Kaka',topicId:'board-seed',name:'Kaka · JSO',
      config:{name:'Kaka',model,systemPrompt:'{{agent:Kaka}}',streamOutput:false,maxOutputTokens:500,
        executionPolicy:{enableVcpToolInjection:false,enableContextCompaction:false}}},()=>false);
    const adapter=createKakaCoreAdapter({core,seedKey:seed,stickerApi,stickerSource:{root:nativeStickers?.root}});
    const server=createKakaSocketServer(adapter);
    await new Promise((ok,reject)=>{server.once('error',reject);server.listen(socket,ok);});
    chmodSync(socket,0o660);
    return {storageId:adapter.storageId,beginDrain:()=>core.beginDrain(),async close(){
      core.beginDrain();
      server.closeAllConnections();
      await new Promise(r=>server.close(r));
      await core.close();
    }};
  }catch(e){await core.close();throw e;}
}
