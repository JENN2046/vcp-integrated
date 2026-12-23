'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {createSigner,fromParent,HEADER,routeProxy}=require('../../apps/server/modules/modelConnections/adminIngress.cjs');
const {beginPairedAdmin}=require('../../apps/desktop/modules/services/pairedAdminHandoff.cjs');
const origin='https://cloud.example.test:1443';
const peer='127.0.0.1';
test('Dedicated TLS origin: require explicit configuration, private key, loopback hop, exact path and one-use proof',{skip:process.platform!=='linux'},t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'r3-admin-test-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const secret=require('node:crypto').randomBytes(32), file=path.join(dir,'paired-ingress.key');
 const env={VCP_LOCAL_TRUST_DIR:dir,VCP_R3_ADMIN_ORIGIN:origin};
 assert.throws(()=>createSigner({origin,secret}),/PRIVATE_ORIGIN/);
 assert.throws(()=>fromParent({env},origin+'1'),/PRIVATE_ORIGIN/);
 fs.writeFileSync(file,secret,{mode:0o600});fs.chmodSync(file,0o644);
 assert.throws(()=>fromParent({env},origin),/UNBOUND/);
 fs.chmodSync(file,0o600);
 const sign=createSigner({origin,pairedOrigin:origin,secret}), verify=fromParent({env},origin);
 const req={socket:{remoteAddress:peer,encrypted:true},headers:{host:new URL(origin).host,origin},method:'POST',url:'/core/api/r3-admin/handoff'};
 assert.equal(sign({...req,socket:{remoteAddress:peer}}),null);
 assert.equal(sign({...req,socket:{remoteAddress:'198.51.100.7',encrypted:true}}),null);
 const headers={...req.headers,[HEADER]:'spoofed'};
 assert.equal(routeProxy(req,new URL(req.url,origin),headers,{sign}),'core');
 assert.notEqual(headers[HEADER],'spoofed');
 const hop={...req,headers,socket:{remoteAddress:peer}};
 assert.equal(verify({...hop,url:'/core/api/r3-admin/session/exchange'}),null);
 assert.equal(verify({...hop,socket:{remoteAddress:'192.0.2.1'}}),null);
 assert.equal(verify(hop).hostOrigin,origin);
 assert.equal(verify(hop),null);
});
test('Cloud handoff checks operator origin, expected database and workspace before contacting Core',async()=>{
 const storageId='11111111-1111-1111-1111-111111111111',deviceId='22222222-2222-2222-2222-222222222222';
 const identity={workspace:'personal',deviceId,storageId,origin};
 const options={identity,assertCurrent(){},certificate(){throw Object.assign(Error(),{code:'R3_ADMIN_TLS_UNVERIFIED'})}};
 const vars={VCPCHAT_R3_ADMIN_ORIGIN:origin,VCPCHAT_CORE_REMOTE_ORIGIN:origin,VCPCHAT_CORE_EXPECTED_STORAGE_ID:storageId,VCPCHAT_LOCAL_CORE_WORKSPACE:'personal'};
 const previous={...process.env};
 try{
  delete process.env.VCPCHAT_R3_ADMIN_ORIGIN;
  await assert.rejects(beginPairedAdmin(options),{code:'R3_ADMIN_PAIR_REQUIRED'});
  Object.assign(process.env,vars);
  await assert.rejects(beginPairedAdmin(options),{code:'R3_ADMIN_TLS_UNVERIFIED'});
  for(const patch of [{storageId:deviceId},{origin:origin+'1'},{workspace:'other'}])
   await assert.rejects(beginPairedAdmin({...options,identity:{...identity,...patch}}),{code:'R3_ADMIN_PAIR_REQUIRED'});
 }finally{for(const name of Object.keys(vars))if(previous[name]===undefined)delete process.env[name];else process.env[name]=previous[name]}
});
