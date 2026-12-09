const prefix='JSO_SCOPE_R1A\n';
function originalUserText(content){
  if(typeof content!=='string'||!content.startsWith(prefix))return '';
  try {const value=JSON.parse(content.slice(prefix.length));return typeof value.question==='string'?value.question:'';}catch{return '';}
}
// Internal-only adapter for a dedicated Core instance and server-owned empty
// Kaka seed. Never hand its local actor or this adapter to the public router.
export function createKakaCoreAdapter({core,seedKey,stickerApi,stickerSource}) {
  const actor=core.local.actor, workspace=core.workspace;
  const resolve=(key,permission)=> {
    const topic=core.topic(actor,workspace,key,permission);
    if(topic.ownerType!=='agent'||topic.ownerId!=='Kaka')throw Error('KAKA_TOPIC_REQUIRED');
    return topic;
  };
  if(core.remote || workspace!=='jso-kaka-r1a')throw Error('DEDICATED_KAKA_CORE_REQUIRED');
  resolve(seedKey,'read');
  if(core.store.snapshot(seedKey,Number.MAX_SAFE_INTEGER,1).length)throw Error('KAKA_SEED_MUST_BE_EMPTY');
  function toView(message){
    if(message.role==='user')return {id:message.id,role:'user',text:originalUserText(message.content)};
    if(message.role!=='assistant'||typeof message.content!=='string')return null;
    const v=stickerApi.projectMessage(message);
    return {id:message.id,role:'assistant',text:v.content,parts:v.nativeStickerParts};
  }
  return {
    storageId:core.store.storageId,
    ensure(requestId,fence){
      fence();
      const result=core.createMobileTopic(actor,workspace,{requestId,name:'JSO Kaka',sourceKey:seedKey});
      resolve(result.key,'read');
      return result.key;
    },
    history(key){
      resolve(key,'read');
      return core.store.snapshot(key,Number.MAX_SAFE_INTEGER,50).map(toView).filter(x=>x&&x.text);
    },
    async send(key,requestId,text,facts,fence){
      fence();
      const t=resolve(key,'execute');
      const envelope={question:text,latestAuthorizedOrderFacts:facts};
      const outbound=prefix+JSON.stringify(envelope);
      await core.send(t,actor.principal,{requestId,text:outbound},()=>{fence();resolve(key,'execute');},actor);
    },
    receipt(key,requestId){
      const topic=resolve(key,'read');
      const r=core.receipt(topic,actor.principal,requestId);
      if(!r)return null;
      const result={state:r.state};
      if(r.state==='completed'){
        const w=core.store.work(r.id);
        const m=core.store.db.prepare("SELECT * FROM messages WHERE conversation_id=? AND id=? AND role='assistant'").get(key,w.reply_message_id);
        if(m)result.text=toView(core.store.message(m)).text;
      }
      return result;
    },
    sticker(key,messageId,index){
      resolve(key,'read');
      const m=core.store.db.prepare("SELECT * FROM messages WHERE conversation_id=? AND id=? AND role='assistant'").get(key,messageId);
      return m?stickerApi.readSticker(core.store.message(m).content,index,stickerSource,'assistant'):null;
    }
  };
}
