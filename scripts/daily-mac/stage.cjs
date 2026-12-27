'use strict';
// The daily delta preserves unchanged ASAR files, unpacked components and bundle resources.
process.noAsar=true;
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),cp=require('node:child_process');
const sha=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
const {Pickle}=require('./pickle.cjs'),policy=require('./runtime-closure.cjs');
const {buildId,base,baseAsar,patch}=require('./patch.json');
const {signingPlan,signCandidate}=require('./signing.cjs');
assert.equal(process.platform,'darwin');
const source=path.resolve(process.argv[2]), dest=path.resolve(process.argv[3]);
assert(path.isAbsolute(source)&&!fs.existsSync(dest)&&!fs.lstatSync(source).isSymbolicLink());
assert(!dest.startsWith(source+path.sep) && !source.startsWith(dest+path.sep));
const root=app=>path.join(app,'Contents/Resources');
const manifest=app=>path.join(root(app),'vcp-runtime-closure.json');
const archive=app=>path.join(root(app),'app.asar');
const plist=app=>path.join(app,'Contents/Info.plist');
const exec=(cmd,args)=>cp.execFileSync(cmd,args,{encoding:'utf8',stdio:['ignore','pipe','inherit']}).trim();
const prev=JSON.parse(fs.readFileSync(manifest(source)));
assert.equal(prev.platform,process.platform);assert.equal(prev.arch,process.arch);
assert.equal(prev.buildId,base);
assert.deepEqual(policy.validateRuntimePolicy(prev).failures,[]);
const read=app=>{
 const data=fs.readFileSync(archive(app));
 const headerSize=Pickle.createFromBuffer(data.subarray(0,8)).createIterator().readUInt32();
 const start=8+headerSize;
 const raw=Pickle.createFromBuffer(data.subarray(8,start)).createIterator().readString();
 const header=JSON.parse(raw);
 function lookup(f) {return f.split('/').reduce((n,x)=>n?.files?.[x],header)}
 function bytes(f) {
  const n=lookup(f);assert(n&&!n.link&&!n.files,f);
  if(n.unpacked){
   const p=policy.resolveContainedPath(archive(app)+'.unpacked',f);assert(fs.lstatSync(p).isFile(),f);return fs.readFileSync(p);
  }
  const i=start+Number(n.offset);assert(i>=start && n.size>=0 && i+n.size<=data.length,f);
  return data.subarray(i,i+n.size);
 }
 return {header,lookup,bytes,headerDigest:sha(raw),digest:sha(data)}
}
const old=read(source);
assert.equal(old.digest,baseAsar);
 assert.equal(path.basename(dest),'VCPChat.app');
 exec('/usr/bin/codesign',['--verify','--strict','--deep',source]);
 assert.equal(exec('/usr/libexec/PlistBuddy',['-c','Print :CFBundleIdentifier',plist(source)]),'com.vcp.chatdesktop');
 assert.equal(exec('/usr/libexec/PlistBuddy',['-c','Print :ElectronAsarIntegrity:Resources/app.asar:hash',plist(source)]),old.headerDigest);
for(const e of prev.files){const b=old.bytes(e.path);assert.equal(b.length,e.size,e.path);assert.equal(sha(b),e.sha256,e.path)}
const changed=new Map();
for(const [f,[before,next]] of Object.entries(patch)){
 const b=fs.readFileSync(policy.resolveContainedPath(path.join(__dirname,'files'),f));assert.equal(sha(b),next,f)
 const n=old.lookup(f);
 if(before)assert(n&&[before,next].includes(sha(old.bytes(f))),'unexpected old content '+f);
 else if(n)assert.equal(sha(old.bytes(f)),next,'unexpected file '+f);
 assert(!n?.unpacked && !n?.link && !n?.files,f);
 if(!n || sha(old.bytes(f))!==next)changed.set(f,b);
}
if(!changed.size){
 console.log('Unchanged desktop. Keep the installed signature and running app.');
 process.exit(0);
}
if(process.argv.includes('--check')){console.log('matched old package',prev.buildId,changed.size);process.exit(0);}
const rehearsal=process.argv.includes('--rehearsal');
if(rehearsal)assert.equal(path.basename(path.dirname(dest)),'rehearsal');
const plan=signingPlan(source,{fingerprint:process.env.VCP_MAC_DAILY_SIGNER,rehearsal});
const header=structuredClone(old.header);
for(const f of changed.keys()){
 const parts=f.split('/'),base=parts.pop();let dir=header;
 for(const key of parts){dir=dir.files[key];assert(dir?.files&& !dir.unpacked,f);}
 if(!dir.files[base])dir.files[base]={size:0,offset:'0'};
}
let offset=0,count=0;
const blocks=[];
function pack(dir,prefix=''){
 for(const [part,n] of Object.entries(dir.files)){
  const f=prefix+part;
  if(n.files){pack(n,f+'/');continue}
  if(n.link||n.unpacked)continue;
  let buf=changed.get(f);
  if(buf){
   const blockSize=4194304,hashes=[];
   for(let k=0;k<buf.length;k+=blockSize)hashes.push(sha(buf.subarray(k,k+blockSize)));
   n.size=buf.length;n.integrity={algorithm:'SHA256',hash:sha(buf),blockSize,blocks:hashes};
  }else{
   buf=old.bytes(f);
   if(n.integrity)assert.equal(sha(buf),n.integrity.hash,'old packed digest '+f);
  }
  n.offset=String(offset);offset+=n.size;blocks.push(buf);count++;
 }
}
pack(header);
const h=Pickle.createEmpty();h.writeString(JSON.stringify(header));const p=Pickle.createEmpty();p.writeUInt32(h.toBuffer().length);
const expected=sha(JSON.stringify(header));
exec('/usr/bin/ditto',[source,dest]);
const app=archive(dest), mf=manifest(dest);
for(const file of [app,mf]){assert(fs.lstatSync(file).isFile());fs.unlinkSync(file);}
const fd=fs.openSync(app,'wx',0o600);
try{for(const b of [p.toBuffer(),h.toBuffer(),...blocks])assert.equal(fs.writeSync(fd,b),b.length);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
const current=read(dest);assert.equal(current.headerDigest,expected);
const names=new Set([...prev.files.map(e=>e.path), ...policy.CORE_FILES,...changed.keys()]);
const entries=[...names].sort().map(f=>{
 const buf=current.bytes(f);
 assert(buf.equals(changed.get(f)||old.bytes(f)),f);
 return {path:f,size:buf.length,sha256:sha(buf)};
});
const next={...prev,generatedAt:new Date().toISOString(),buildId,files:entries};
assert.deepEqual(policy.validateRuntimePolicy(next).failures,[]);
fs.writeFileSync(mf,JSON.stringify(next,null,2)+'\n',{flag:'wx',mode:0o600,flush:true});
let same=0,unpacked=0;
function audit(dir,prefix=''){
 for(const [key,n] of Object.entries(dir.files)){
  const f=prefix+key;
  if(n.files){audit(n,f+'/');continue;}
  if(n.link){assert.equal(old.lookup(f).link,n.link);continue;}
  const b=current.bytes(f);
  if(!changed.has(f)){assert(b.equals(old.bytes(f)),f);same++}
  else assert.equal(sha(b),patch[f][1],f);
  if(n.unpacked)unpacked++;
 }
}
audit(current.header);
exec('/usr/libexec/PlistBuddy',['-c','Set :ElectronAsarIntegrity:Resources/app.asar:hash '+expected,plist(dest)]);
signCandidate(source,dest,plan);
 assert.equal(exec('/usr/libexec/PlistBuddy',['-c','Print :ElectronAsarIntegrity:Resources/app.asar:hash',plist(dest)]),expected);
assert.equal(sha(fs.readFileSync(archive(source))),old.digest);
console.log(JSON.stringify({source:prev.buildId,signing:plan.mode,buildId,platform:prev.platform,changed:changed.size,packed:count,unpacked,preserved:same,closure:entries.length,originalAsar:old.digest,candidateAsar:current.digest}));
