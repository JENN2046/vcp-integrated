'use strict';
const fs=require('node:fs'),path=require('node:path'),{createHash,randomUUID}=require('node:crypto');
const {identity,canonicalMessage}=require('../sync/protocol');
const {attachmentImages}=require('@vcp/core-rules/attachment-images');
const fail=(code,status=409)=>Object.assign(new Error(code),{code,status});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const CHUNK=65536,MAX_FILE=20*1024*1024,MAX_STORAGE=512*1024*1024,TTL=24*3600000;
const MAX_IMAGE_PIXELS=32000000,MAX_REQUEST_IMAGE_FRAMES=128;
const byIdentity=t=>JSON.stringify([t.ownerType,t.ownerId,t.topicId]);
function regular(file){const s=fs.lstatSync(file);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1)throw fail('ATTACHMENT_PATH_ALIAS');return s;}
function directory(target){
 let current=path.parse(target).root;
 for(const part of target.slice(current.length).split(path.sep).filter(Boolean)){current=path.join(current,part);if(fs.existsSync(current)){const s=fs.lstatSync(current);if(!s.isDirectory()||s.isSymbolicLink())throw fail('ATTACHMENT_PATH_ALIAS');}else fs.mkdirSync(current,{mode:0o700});}
}
function isPlaybackMedia(type){
 return type==='audio/wav'||type==='video/mp4';
}
function wavPlayback(bytes){
 if(bytes.length<44||bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WAVE'||bytes.readUInt32LE(4)!==bytes.length-8)return false;
 let format=false,data=false,offset=12;
 while(offset+8<=bytes.length){
  const kind=bytes.toString('ascii',offset,offset+4),size=bytes.readUInt32LE(offset+4);
  const start=offset+8,end=start+size;
  if(end>bytes.length)return false;
  if(kind==='fmt ')format=size>=16&&bytes.readUInt16LE(start)===1;
  if(kind==='data')data=size>0;
  offset=end+(size&1);
 }
 return offset===bytes.length&&format&&data;
}
function mp4Playback(bytes){
 if(bytes.length<32||bytes.toString('ascii',4,8)!=='ftyp'||
  !['isom','iso2','mp41','mp42','avc1'].includes(bytes.toString('ascii',8,12)))return false;
 let offset=0,media=false,metadata=false;
 while(offset+8<=bytes.length){
  const size=bytes.readUInt32BE(offset),kind=bytes.toString('ascii',offset+4,offset+8);
  if(size<8||offset+size>bytes.length)return false;
  if(kind==='ftyp'&&size<16)return false;
  if(kind==='mdat')media=size>8;
  if(kind==='moov')metadata=size>8;
  offset+=size;
 }
 return offset===bytes.length&&media&&metadata;
}
function detect(bytes,name){
 let type;
 if(bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))type='image/png';
 else if(bytes[0]===255&&bytes[1]===216&&bytes[2]===255)type='image/jpeg';
 else if(bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')type='image/webp';
 else if(['GIF87a','GIF89a'].includes(bytes.toString('latin1',0,6)))type='image/gif';
 else if(bytes.toString('ascii',0,5)==='%PDF-')type='application/pdf';
 else if(/\.wav$/i.test(name)&&wavPlayback(bytes))type='audio/wav';
 else if(/\.mp4$/i.test(name)&&mp4Playback(bytes))type='video/mp4';
 else {try{new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw fail('ATTACHMENT_TYPE_REJECTED',415);}if(bytes.includes(0))throw fail('ATTACHMENT_TYPE_REJECTED',415);type='text/plain';}
 const extensions={'image/png':['.png'],'image/jpeg':['.jpg','.jpeg'],'image/webp':['.webp'],'image/gif':['.gif'],'application/pdf':['.pdf'],'audio/wav':['.wav'],'video/mp4':['.mp4'],'text/plain':['.txt','.md','.csv','.json']};
 if(!extensions[type].includes(path.extname(name).toLowerCase()))throw fail('ATTACHMENT_TYPE_REJECTED',415);
 return type;
}
class AttachmentStore{
 constructor({store,root,topics,extractPdf}){
  if(!path.isAbsolute(root))throw fail('ATTACHMENT_DEDICATED_ROOT_REQUIRED');
  this.store=store;this.db=store.db;this.root=path.join(root,'attachments');this.topics=new Map(topics.map(t=>[t.key,t]));this.extractPdf=extractPdf||require('./pdfText').extractPdfText;this.finishing=new Map();this.closing=false;this.requestBudgets=new Map();
  directory(this.root);directory(path.join(this.root,'temporary'));
  this.db.exec(`CREATE TABLE IF NOT EXISTS attachment_uploads(id TEXT PRIMARY KEY,principal TEXT NOT NULL,topic_key TEXT NOT NULL,request_id TEXT NOT NULL,name TEXT NOT NULL,declared_type TEXT,size INTEGER NOT NULL,expected_hash TEXT,offset INTEGER NOT NULL DEFAULT 0,expires INTEGER NOT NULL,state TEXT NOT NULL,hash TEXT,actual_type TEXT,extracted_text TEXT,parse_error TEXT,msg_id TEXT,attachment_id TEXT,UNIQUE(principal,topic_key,request_id));
   CREATE TABLE IF NOT EXISTS attachment_blobs(hash TEXT PRIMARY KEY,size INTEGER NOT NULL,type TEXT NOT NULL,state TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS attachment_links(topic_identity TEXT NOT NULL,msg_id TEXT NOT NULL,attachment_id TEXT NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(topic_identity,msg_id,attachment_id));`);
  if(!this.db.prepare('PRAGMA table_info(attachment_uploads)').all().some(c=>c.name==='frame_index'))this.db.exec('ALTER TABLE attachment_uploads ADD COLUMN frame_index INTEGER');
  if(!this.db.prepare('PRAGMA table_info(attachment_uploads)').all().some(c=>c.name==='execution_id'))this.db.exec('ALTER TABLE attachment_uploads ADD COLUMN execution_id TEXT');
  this.db.exec('CREATE TABLE IF NOT EXISTS attachment_frames(topic_identity TEXT NOT NULL,msg_id TEXT NOT NULL,attachment_id TEXT NOT NULL,frame_index INTEGER NOT NULL,hash TEXT NOT NULL,PRIMARY KEY(topic_identity,msg_id,attachment_id,frame_index))');
  store.attachments=this;
 }
 topic(key){const t=this.topics.get(key);if(!t)throw fail('TOPIC_NOT_ALLOWED',403);return t;}
 temporary(id){if(!/^[a-f0-9-]{36}$/.test(id))throw fail('UPLOAD_NOT_FOUND',404);return path.join(this.root,'temporary',id);}
 blobPath(value){if(!/^[a-f0-9]{64}$/.test(value))throw fail('INVALID_ATTACHMENT_HASH',400);return path.join(this.root,value.slice(0,2),value);}
 begin(principal,key,input){
  if(this.closing)throw fail('ATTACHMENT_SERVICE_DRAINING',503);
  this.expire();
  this.topic(key);
  const keys=['requestId','name','type','size','expectedHash','messageId','attachmentId','frameIndex'];
  if(!input||Object.keys(input).some(k=>!keys.includes(k))||typeof input.requestId!=='string'||!/^[a-zA-Z0-9_-]{8,100}$/.test(input.requestId)||typeof input.name!=='string'||!input.name||input.name.length>200||/[\\/:\x00-\x1f]/.test(input.name)||!Number.isSafeInteger(input.size)||input.size<1||input.size>MAX_FILE||(input.expectedHash!==undefined&&!/^[a-f0-9]{64}$/.test(input.expectedHash))||(input.type!==undefined&&(typeof input.type!=='string'||input.type.length>100)))throw fail('INVALID_ATTACHMENT_UPLOAD',400);
  for(const k of ['messageId','attachmentId'])if(input[k]!==undefined&&(typeof input[k]!=='string'||!input[k]||input[k].length>200))throw fail('INVALID_ATTACHMENT_UPLOAD',400);
  if(input.frameIndex!==undefined&&(!Number.isSafeInteger(input.frameIndex)||input.frameIndex<0||input.frameIndex>=10||!input.messageId||!input.attachmentId))throw fail('INVALID_ATTACHMENT_UPLOAD',400);
  const previous=this.db.prepare('SELECT * FROM attachment_uploads WHERE principal=? AND topic_key=? AND request_id=?').get(principal,key,input.requestId);
  if(previous){if(previous.expires<=Date.now())throw fail('UPLOAD_EXPIRED',410);if(previous.name!==input.name||previous.size!==input.size||previous.expected_hash!==(input.expectedHash||null)||(input.messageId!==undefined&&previous.msg_id!==input.messageId)||(input.attachmentId!==undefined&&previous.attachment_id!==input.attachmentId)||previous.frame_index!==(input.frameIndex??null))throw fail('UPLOAD_ID_REUSED');return this.public(previous);}
  if(this.db.prepare("SELECT count(*) AS n FROM attachment_uploads WHERE principal=? AND state!='ready' AND coalesce(parse_error,'') NOT LIKE 'UPLOAD_REJECTED:%' AND expires>?").get(principal,Date.now()).n>=16||this.db.prepare('SELECT count(*) AS n FROM attachment_uploads WHERE principal=? AND expires>?').get(principal,Date.now()+TTL-3600000).n>=200)throw fail('ATTACHMENT_UPLOAD_BUDGET',429);
  const used=this.db.prepare("SELECT (SELECT coalesce(sum(size),0) FROM attachment_blobs)+(SELECT coalesce(sum(size),0) FROM attachment_uploads WHERE state!='ready' AND coalesce(parse_error,'') NOT LIKE 'UPLOAD_REJECTED:%') AS n").get().n;
  if(used+input.size>MAX_STORAGE)throw fail('ATTACHMENT_STORAGE_BUDGET',413);
  const id=randomUUID(),file=this.temporary(id);const fd=fs.openSync(file,'wx',0o600);fs.fsyncSync(fd);fs.closeSync(fd);
  try{this.db.prepare("INSERT INTO attachment_uploads(id,principal,topic_key,request_id,name,declared_type,size,expected_hash,expires,state,msg_id,attachment_id,frame_index) VALUES(?,?,?,?,?,?,?,?,?,'uploading',?,?,?)").run(id,principal,key,input.requestId,input.name,input.type||null,input.size,input.expectedHash||null,Date.now()+TTL,input.messageId||null,input.attachmentId||null,input.frameIndex??null);}catch(e){fs.unlinkSync(file);throw e;}
  return this.public(this.get(principal,key,id));
 }
 get(principal,key,id,admittedAt){this.topic(key);const r=this.db.prepare('SELECT * FROM attachment_uploads WHERE id=? AND principal=? AND topic_key=?').get(id,principal,key);if(!r)throw fail('UPLOAD_NOT_FOUND',404);if(r.expires<=(admittedAt??Date.now())&&r.state!=='ready')throw fail('UPLOAD_EXPIRED',410);return r;}
 public(r){return {uploadId:r.id,offset:r.offset,size:r.size,chunkSize:CHUNK,state:r.state,hash:r.hash||null,type:r.actual_type||null,parseError:r.parse_error||null};}
 chunk(principal,key,id,input){
  if(this.closing)throw fail('ATTACHMENT_SERVICE_DRAINING',503);
  const r=this.get(principal,key,id);if(r.state!=='uploading')return this.public(r);
  if(!input||Object.keys(input).some(k=>!['offset','data'].includes(k))||!Number.isSafeInteger(input.offset)||input.offset<0||typeof input.data!=='string'||input.data.length>Math.ceil(CHUNK/3)*4||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.data))throw fail('INVALID_UPLOAD_CHUNK',400);
  const bytes=Buffer.from(input.data,'base64');if(!bytes.length||bytes.length>CHUNK||input.offset+bytes.length>r.size)throw fail('INVALID_UPLOAD_CHUNK',400);
  const file=this.temporary(id);regular(file);const fd=fs.openSync(file,fs.constants.O_RDWR|fs.constants.O_NOFOLLOW);
  try{
   if(input.offset<r.offset){const previous=Buffer.alloc(bytes.length);fs.readSync(fd,previous,0,bytes.length,input.offset);if(input.offset+bytes.length>r.offset||!previous.equals(bytes))throw fail('UPLOAD_OFFSET_CONFLICT');return this.public(r);}
   if(input.offset!==r.offset)throw fail('UPLOAD_OFFSET_CONFLICT');
   fs.writeSync(fd,bytes,0,bytes.length,input.offset);fs.ftruncateSync(fd,input.offset+bytes.length);fs.fsyncSync(fd);
   this.db.prepare('UPDATE attachment_uploads SET offset=? WHERE id=?').run(input.offset+bytes.length,id);
  }finally{fs.closeSync(fd);}
  return this.public(this.get(principal,key,id));
 }
 finish(principal,key,id){
  if(this.closing)return Promise.reject(fail('ATTACHMENT_SERVICE_DRAINING',503));
  const existing=this.finishing.get(id);if(existing){this.get(principal,key,id);return existing;}
  const work=this.complete(principal,key,id).catch(error=>{
   if(error.code==='ATTACHMENT_TYPE_REJECTED'){
    const row=this.get(principal,key,id);
    if(row.state==='uploading'&&!row.execution_id){
     const file=this.temporary(id);try{regular(file);fs.unlinkSync(file);}catch(e){if(e.code!=='ENOENT')throw e;}
     this.db.prepare('UPDATE attachment_uploads SET parse_error=? WHERE id=?').run('UPLOAD_REJECTED:ATTACHMENT_TYPE_REJECTED',id);
    }
   }
   throw error;
  }).finally(()=>this.finishing.delete(id));this.finishing.set(id,work);return work;
 }
 async complete(principal,key,id){
  const r=this.get(principal,key,id);if(r.state==='ready'){this.readBlob(r.hash);this.linkExisting(r);return this.public(r);}
  if(r.parse_error==='UPLOAD_REJECTED:ATTACHMENT_TYPE_REJECTED')throw fail('ATTACHMENT_TYPE_REJECTED',415);
  if(r.offset!==r.size)throw fail('UPLOAD_INCOMPLETE');
  const temp=this.temporary(id);let bytes;if(fs.existsSync(temp)){regular(temp);bytes=fs.readFileSync(temp);}else if(r.state==='finalizing'&&r.hash)bytes=this.readBlob(r.hash);else throw fail('UPLOAD_BINARY_MISSING');const digest=hash(bytes);
  if(bytes.length!==r.size||(r.expected_hash&&digest!==r.expected_hash))throw fail('ATTACHMENT_HASH_MISMATCH');
  const type=detect(bytes,r.name);if(r.declared_type&&r.declared_type!==type&&!(type==='audio/wav'&&['audio/x-wav','audio/wave'].includes(r.declared_type))&&!(type==='text/plain'&&['text/markdown','text/csv','application/json'].includes(r.declared_type)))throw fail('ATTACHMENT_TYPE_REJECTED',415);
  if(type.startsWith('image/')){try{const info=await require('sharp')(bytes,{limitInputPixels:MAX_IMAGE_PIXELS}).metadata();if(!info.width||!info.height)throw Error();}catch{throw fail('ATTACHMENT_TYPE_REJECTED',415);}}
  this.db.prepare("UPDATE attachment_uploads SET state='finalizing',hash=?,actual_type=? WHERE id=?").run(digest,type,id);
  const file=this.blobPath(digest);directory(path.dirname(file));
  this.db.prepare("INSERT INTO attachment_blobs(hash,size,type,state) VALUES(?,?,?,'staging') ON CONFLICT(hash) DO NOTHING").run(digest,bytes.length,type);
  if(fs.existsSync(file)){const present=this.readBlob(digest);if(!present.equals(bytes))throw fail('ATTACHMENT_BLOB_CORRUPT');}
  else {fs.renameSync(temp,file);if(process.platform!=='win32'){const fd=fs.openSync(path.dirname(file),'r');try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}}}
  this.db.prepare("UPDATE attachment_blobs SET state='ready' WHERE hash=?").run(digest);
  let text=null,parseError=null;
  try{if(type==='text/plain')text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);else if(type==='application/pdf')text=await this.extractPdf(bytes);if(text!==null&&(typeof text!=='string'||Buffer.byteLength(text)>512000))throw fail('ATTACHMENT_TEXT_TOO_LARGE');}
  catch(e){text=null;parseError=e.code==='ATTACHMENT_TEXT_TOO_LARGE'?e.code:'ATTACHMENT_TEXT_UNAVAILABLE';}
  this.db.prepare("UPDATE attachment_uploads SET state='ready',hash=?,actual_type=?,extracted_text=?,parse_error=? WHERE id=?").run(digest,type,text,parseError,id);
  if(fs.existsSync(temp)){regular(temp);fs.unlinkSync(temp);}
  const completed=this.get(principal,key,id);this.linkExisting(completed);return this.public(completed);
 }
 readBlob(digest){
  const file=this.blobPath(digest);directory(path.dirname(file));let stat;try{stat=regular(file);}catch(e){if(e.code==='ENOENT')throw fail('ATTACHMENT_BLOB_MISSING',404);throw e;}
  if(stat.size>MAX_FILE)throw fail('ATTACHMENT_BLOB_CORRUPT');const bytes=fs.readFileSync(file);if(hash(bytes)!==digest)throw fail('ATTACHMENT_BLOB_CORRUPT');return bytes;
 }
 linkExisting(upload){
   if(upload.expires<=Date.now()&&(!upload.execution_id||!this.hasExecutions()||!this.db.prepare('SELECT 1 FROM mobile_executions WHERE id=? AND topic_key=? AND user_message_id=? AND ?=\'mobile:\'||session_id').get(upload.execution_id,upload.topic_key,upload.msg_id,upload.principal)))return;
  if(!upload.msg_id||!upload.attachment_id)return;
  const topic=this.topic(upload.topic_key),entry=this.store.readProjected(()=>{const row=this.store.findMessage.get(topic.ownerType,topic.ownerId,topic.topicId,upload.msg_id);return row?[row]:[];})[0];
  if(!entry||entry.row.deleted)return;const message=entry.message,a=message.attachments?.find(a=>a.id===upload.attachment_id);
  if(upload.frame_index!==null){if(a?.frameHashes?.[upload.frame_index]===upload.hash)this.db.prepare('INSERT INTO attachment_frames VALUES(?,?,?,?,?) ON CONFLICT(topic_identity,msg_id,attachment_id,frame_index) DO UPDATE SET hash=excluded.hash').run(byIdentity(topic),upload.msg_id,a.id,upload.frame_index,upload.hash);return;}
  if(a&&(a.hash===upload.hash||a.blobHash===upload.hash))this.db.prepare('INSERT INTO attachment_links(topic_identity,msg_id,attachment_id,hash) VALUES(?,?,?,?) ON CONFLICT(topic_identity,msg_id,attachment_id) DO UPDATE SET hash=excluded.hash').run(byIdentity(topic),upload.msg_id,a.id,upload.hash);
 }
 associate(id,message,principal){
  if(!message?.attachments?.length)return;const topic=[...this.topics.values()].find(t=>byIdentity(t)===byIdentity(id));if(!topic)return;
  for(const a of message.attachments){const digest=a.blobHash||a.hash;if(!/^[a-f0-9]{64}$/.test(digest||''))continue;
   let grant=this.db.prepare("SELECT id FROM attachment_uploads WHERE principal=? AND topic_key=? AND hash=? AND state='ready' AND expires>? LIMIT 1").get(principal||'',topic.key,digest,Date.now());
   if(!grant&&this.hasExecutions())grant=this.db.prepare("SELECT id FROM attachment_uploads WHERE principal=? AND topic_key=? AND hash=? AND state='ready' AND execution_id IN (SELECT id FROM mobile_executions WHERE user_message_id=? AND topic_key=?) LIMIT 1").get(principal||'',topic.key,digest,id.msgId,topic.key);
   if(grant)this.db.prepare('INSERT INTO attachment_links(topic_identity,msg_id,attachment_id,hash) VALUES(?,?,?,?) ON CONFLICT(topic_identity,msg_id,attachment_id) DO UPDATE SET hash=excluded.hash').run(byIdentity(id),id.msgId,a.id,digest);
   for(const [index,frame]of(a.frameHashes||[]).entries()){const grant=this.db.prepare("SELECT 1 FROM attachment_uploads WHERE principal=? AND topic_key=? AND hash=? AND state='ready' AND expires>? LIMIT 1").get(principal||'',topic.key,frame,Date.now());if(grant)this.db.prepare('INSERT INTO attachment_frames VALUES(?,?,?,?,?) ON CONFLICT(topic_identity,msg_id,attachment_id,frame_index) DO UPDATE SET hash=excluded.hash').run(byIdentity(id),id.msgId,a.id,index,frame);}
  }
 }
 claim(principal,key,ids,admittedAt){
  if(!Array.isArray(ids)||ids.length>8||new Set(ids).size!==ids.length)throw fail('INVALID_ATTACHMENT_SUBMISSION',400);
  return ids.map(id=>{const r=this.get(principal,key,id,admittedAt);if(r.state!=='ready'||r.expires<=(admittedAt??Date.now()))throw fail('UPLOAD_NOT_READY');this.readBlob(r.hash);return {id:'attachment_'+r.hash,name:r.name,type:r.actual_type,size:r.size,hash:r.hash,...(r.extracted_text!==null?{extractedText:r.extracted_text}:{}),blobHash:r.hash};});
 }
 // Ordinary Core image sends require every claimed attachment to be
 // linked before their message and receipt transaction can commit.
 linkClaimedUpload(principal,key,uploadId,messageId,attachment,admittedAt){
  if(!this.db.isTransaction||!Number.isSafeInteger(admittedAt))throw fail('ATTACHMENT_LINK_FAILED',500);
  const identity=byIdentity(this.topic(key));
  const inserted=this.db.prepare(`
   INSERT INTO attachment_links(topic_identity,msg_id,attachment_id,hash)
   SELECT ?,?,?,u.hash FROM attachment_uploads u
    JOIN attachment_blobs b ON b.hash=u.hash AND b.state='ready'
   WHERE u.id=? AND u.principal=? AND u.topic_key=? AND u.hash=? AND u.state='ready' AND u.expires>?
   ON CONFLICT(topic_identity,msg_id,attachment_id) DO UPDATE SET hash=excluded.hash
  `).run(identity,messageId,attachment.id,uploadId,principal,key,attachment.hash,admittedAt);
  const linked=inserted.changes===1&&this.db.prepare(`
   SELECT 1 FROM attachment_links WHERE topic_identity=? AND msg_id=? AND attachment_id=? AND hash=?
  `).get(identity,messageId,attachment.id,attachment.hash);
  if(!linked)throw fail('ATTACHMENT_LINK_FAILED',500);
 }
 copyMessageLinks(sourceKey,sourceId,target,targetId,attachments){
  if(!this.db.isTransaction)throw fail('ATTACHMENT_LINK_FAILED',500);
  const identity=byIdentity(target);
  for(const attachment of attachments){
   const item=this.locate(sourceKey,sourceId,attachment.id,false);
   this.db.prepare('INSERT INTO attachment_links VALUES(?,?,?,?)').run(identity,targetId,attachment.id,item.blob.hash);
   for(const index of (attachment.frameHashes||[]).keys()){
    const frame=this.frame(sourceKey,sourceId,attachment.id,index);
    this.db.prepare('INSERT INTO attachment_frames VALUES(?,?,?,?,?)').run(identity,targetId,attachment.id,index,frame.blob.hash);
   }
  }
 }
 hasExecutions(){return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mobile_executions'").get());}
 bindExecution(principal,key,ids,executionId,messageId){
  const job=this.db.prepare('SELECT session_id,topic_key,user_message_id FROM mobile_executions WHERE id=?').get(executionId);
  if(!job||'mobile:'+job.session_id!==principal||job.topic_key!==key||job.user_message_id!==messageId)throw fail('ATTACHMENT_NOT_ALLOWED',403);
  for(const id of ids){const r=this.get(principal,key,id);if(r.state!=='ready')throw fail('UPLOAD_NOT_READY');this.db.prepare('UPDATE attachment_uploads SET execution_id=?,msg_id=?,attachment_id=? WHERE id=?').run(executionId,messageId,'attachment_'+r.hash,id);}
 }
 locate(key,messageId,attachmentId,read=true){
  const t=this.topic(key);identity({...t,msgId:messageId});
  const metadata=this.store.readSnapshot(()=>{
  const r=this.store.findMessage.get(t.ownerType,t.ownerId,t.topicId,messageId);if(!r||r.deleted)throw fail('ATTACHMENT_NOT_ALLOWED',403);
  const m=this.store.projectMessage(r),a=m.attachments?.find(a=>a.id===attachmentId);if(!a)throw fail('ATTACHMENT_NOT_ALLOWED',403);
  return this.#descriptor(t,messageId,a);
  });
  if(!read)this.#assertPresent(metadata);
  return {attachment:metadata.attachment,blob:metadata.blob,...(read?{bytes:this.readBlob(metadata.hash)}:{})};
 }
 // Both callers have projected the owning message in the same read snapshot.
 // Reuse that checked attachment; never re-decode its whole body per file.
 #descriptor(t,messageId,a){
  const link=this.db.prepare('SELECT hash FROM attachment_links WHERE topic_identity=? AND msg_id=? AND attachment_id=?').get(byIdentity(t),messageId,a.id);
  if(!link||![a.hash,a.blobHash].includes(link.hash))throw fail('ATTACHMENT_BLOB_MISSING',404);
  const blob=this.db.prepare("SELECT * FROM attachment_blobs WHERE hash=? AND state='ready'").get(link.hash);if(!blob)throw fail('ATTACHMENT_BLOB_MISSING',404);
  return {attachment:a,blob,hash:link.hash};
 }
 #assertPresent(metadata){
  let s;try{s=regular(this.blobPath(metadata.hash));}catch(e){if(e.code==='ENOENT')throw fail('ATTACHMENT_BLOB_MISSING',404);throw e;}if(s.size!==metadata.blob.size)throw fail('ATTACHMENT_BLOB_CORRUPT');
 }

 frame(key,messageId,attachmentId,index){
  if(!Number.isSafeInteger(index)||index<0||index>=10)throw fail('ATTACHMENT_NOT_ALLOWED',403);
  const main=this.locate(key,messageId,attachmentId,false),digest=main.attachment.frameHashes?.[index],topic=this.topic(key);
  const link=this.db.prepare('SELECT hash FROM attachment_frames WHERE topic_identity=? AND msg_id=? AND attachment_id=? AND frame_index=?').get(byIdentity(topic),messageId,attachmentId,index);
  if(!digest||link?.hash!==digest)throw fail('ATTACHMENT_BLOB_MISSING',404);
  const blob=this.db.prepare("SELECT * FROM attachment_blobs WHERE hash=? AND state='ready'").get(digest);if(!blob||!blob.type.startsWith('image/'))throw fail('ATTACHMENT_BLOB_MISSING',404);
  return {attachment:main.attachment,blob,bytes:this.readBlob(digest)};
 }
 status(key,messageIds){
  if(!Array.isArray(messageIds)||messageIds.length>100||messageIds.some(id=>typeof id!=='string'||id.length>200))throw fail('INVALID_ATTACHMENT_STATUS',400);
  return this.store.readSnapshot(()=>{
  const topic=this.topic(key),result=[],entries=this.store.readProjected(()=>this.db.prepare('SELECT * FROM messages WHERE owner_type=? AND owner_id=? AND topic_id=? AND msg_id IN (SELECT value FROM json_each(?))').all(topic.ownerType,topic.ownerId,topic.topicId,JSON.stringify(messageIds)));
  for(const {row,message} of entries){const messageId=row.msg_id;if(row.deleted)continue;
   for(const a of message.attachments||[]){try{const value=this.#descriptor(topic,messageId,a);this.#assertPresent(value);result.push({messageId,attachmentId:a.id,state:'available',type:value.blob.type});}catch(e){const rejected=this.db.prepare("SELECT 1 FROM attachment_uploads WHERE topic_key=? AND msg_id=? AND attachment_id=? AND expected_hash IN (?,?) AND name=? AND parse_error='UPLOAD_REJECTED:ATTACHMENT_TYPE_REJECTED' LIMIT 1").get(key,messageId,a.id,a.hash,a.blobHash||a.hash,a.name);result.push({messageId,attachmentId:a.id,state:rejected?'unsupported':e.code==='ATTACHMENT_BLOB_CORRUPT'?'corrupt':'missing',errorCode:rejected?'ATTACHMENT_TYPE_REJECTED':e.code});}}
  }return result;
  });
 }
 async content(key,message,imageSupported,budget={bytes:0},{nativeImages=false,omitUnsupportedImages=false}={}){
  const imagePart=(type,base64)=>({type:'image_url',image_url:{url:`data:${type};base64,${base64}`}});
  const parts=[{type:'text',text:message.content||''}];
  for(const a of message.attachments||[]){
   const metadata=this.locate(key,message.id,a.id,false);
   // The shared worker selected this attachment from a frozen Journal window.
   if(nativeImages&&(a.type?.startsWith('image/')||metadata.blob.type.startsWith('image/'))&&metadata.blob.hash!==(a.blobHash||a.hash))throw fail('ATTACHMENT_BLOB_MISSING',404);
   const type=metadata.blob.type;
   if(isPlaybackMedia(type)){parts[0].text+=`\n\n[附件：${a.name}，仅供客户端播放]`;continue;}
   if(omitUnsupportedImages&&!imageSupported&&(type.startsWith('image/')||a.frameHashes?.length||a.imageFrames?.length)){
    if(a.extractedText?.trim())parts[0].text+=`\n\n[附加文件: ${a.name}]\n${a.extractedText}`;
    else parts[0].text+=`\n\n[附件：${a.name}，当前模型不支持查看图像]`;
    continue;
   }
   budget.bytes+=metadata.blob.size;if(budget.bytes>MAX_FILE)throw fail('ATTACHMENT_REQUEST_BUDGET',413);
   const bytes=this.readBlob(metadata.blob.hash);
   if(type.startsWith('image/')){
    if(!imageSupported)throw fail('MODEL_IMAGE_UNSUPPORTED');
    if(!nativeImages){
     parts.push(imagePart(type,bytes.toString('base64')));
     continue;
    }
    const {frames}=await attachmentImages(require('sharp'),bytes,{
     gif:type==='image/gif',
     limitInputPixels:MAX_IMAGE_PIXELS,
     maxOutputBytes:MAX_FILE-(budget.imageBytes||0),
     maxFrames:MAX_REQUEST_IMAGE_FRAMES-(budget.imageFrames||0),
    }).catch(error=>{
     if(error.code==='ATTACHMENT_REQUEST_BUDGET')throw error;
     throw fail('ATTACHMENT_TYPE_REJECTED',415);
    });
    budget.imageFrames=(budget.imageFrames||0)+frames.length;
    for(const frame of frames){
     budget.imageBytes=(budget.imageBytes||0)+frame.length;
     parts.push(imagePart('image/jpeg',frame.toString('base64')));
    }
   }
   else if(a.frameHashes?.length){if(!imageSupported)throw fail('MODEL_IMAGE_UNSUPPORTED');if(a.extractedText)parts[0].text+=`\n\n[附加文件: ${a.name}]\n${a.extractedText}`;for(let i=0;i<a.frameHashes.length;i++){const frame=this.frame(key,message.id,a.id,i);budget.bytes+=frame.bytes.length;if(budget.bytes>MAX_FILE)throw fail('ATTACHMENT_REQUEST_BUDGET',413);parts.push({type:'image_url',image_url:{url:`data:${frame.blob.type};base64,${frame.bytes.toString('base64')}`}});}}
   else if(a.imageFrames?.length){if(!imageSupported)throw fail('MODEL_IMAGE_UNSUPPORTED');for(const frame of a.imageFrames){const binary=Buffer.from(frame,'base64'),type=detect(binary,binary[0]===137?'frame.png':'frame.jpg');if(!type.startsWith('image/'))throw fail('ATTACHMENT_TYPE_REJECTED');budget.bytes+=binary.length;if(budget.bytes>MAX_FILE)throw fail('ATTACHMENT_REQUEST_BUDGET',413);parts.push({type:'image_url',image_url:{url:`data:${type};base64,${frame}`}});}}
   else if(typeof a.extractedText==='string'&&a.extractedText.trim())parts[0].text+=`\n\n[附加文件: ${a.name}]\n${a.extractedText}\n[/附加文件结束: ${a.name}]`;
   else throw fail('ATTACHMENT_TEXT_UNAVAILABLE');
  }return parts;
 }
 async close(){this.closing=true;await Promise.allSettled([...this.finishing.values()]);}
 spend(principal,bytes=0){
  const now=Date.now();for(const [key,r]of this.requestBudgets)if(r.until<now)this.requestBudgets.delete(key);
  if(!this.requestBudgets.has(principal)&&this.requestBudgets.size>=1000)throw fail('ATTACHMENT_REQUEST_BUDGET',429);
  const r=this.requestBudgets.get(principal)||{until:now+60000,requests:0,bytes:0};r.requests++;r.bytes+=bytes;this.requestBudgets.set(principal,r);
  if(r.requests>1200||r.bytes>96*1024*1024)throw fail('ATTACHMENT_REQUEST_BUDGET',429);
 }
 expire(){
  const rows=this.db.prepare('SELECT * FROM attachment_uploads WHERE expires<=? LIMIT 100').all(Date.now());
  for(const r of rows){if(this.finishing.has(r.id))continue;
   if(r.execution_id){const job=this.db.prepare('SELECT state,pending_operation FROM mobile_executions WHERE id=?').get(r.execution_id);if(job?.pending_operation)continue;this.linkExisting(r);}
   const temp=this.temporary(r.id);try{regular(temp);fs.unlinkSync(temp);}catch(e){if(e.code!=='ENOENT')throw e;}
   this.db.prepare('DELETE FROM attachment_uploads WHERE id=?').run(r.id);
   if(!r.hash||this.db.prepare('SELECT 1 FROM attachment_links WHERE hash=? LIMIT 1').get(r.hash)||this.db.prepare('SELECT 1 FROM attachment_frames WHERE hash=? LIMIT 1').get(r.hash)||this.db.prepare('SELECT 1 FROM attachment_uploads WHERE hash=? LIMIT 1').get(r.hash))continue;
   const file=this.blobPath(r.hash);try{regular(file);fs.unlinkSync(file);}catch(e){if(e.code!=='ENOENT')throw e;}
   this.db.prepare('DELETE FROM attachment_blobs WHERE hash=?').run(r.hash);
  }
 }
}
module.exports={AttachmentStore,CHUNK,MAX_FILE,detect,hash,isPlaybackMedia};
