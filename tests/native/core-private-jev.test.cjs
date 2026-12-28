'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = process.env.VCP_TEST_SERVER || path.resolve(__dirname,'../../apps/server');
const {initializeLocalTrust} = require(root+'/modules/localTrustVault');
const {configuredJev} = require(root+'/core/jev');
const native = require(root+'/modules/jevClient');
const trust = require(root+'/modules/trustRuntime');

test('private JEV profile shared by group and native decisions stays bound and out of ordinary settings', {
    skip: process.platform==='win32' || fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')
        ? 'requires POSIX private fixture without a separate container mount' : false
}, async t => {
    const tmp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'private-jev-')));
    t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
    const vaultDir=path.join(tmp,'vault'), app=path.join(tmp,'app');
    fs.mkdirSync(vaultDir,{mode:0o700});
    fs.mkdirSync(app,{mode:0o700});
    initializeLocalTrust({vaultDir,password:'synthetic-admin',
        fields:{API_URL:'https://example.invalid',API_Key:'synthetic-upstream',AdminUsername:'fixture',Key:'fixture',VCP_Key:'synthetic-websocket'}});
    fs.writeFileSync(path.join(app,'config.env'),'VCP_LOCAL_TRUST_DIR='+vaultDir+'\n',{mode:0o600});
    const file=path.join(vaultDir,'jev.env'), key='synthetic-'+randomUUID();
    const url='https://api.typesafe.ai/v1/systemone';
    const input=['VCP_CORE_JEV_PROVIDER=typesafe','VCP_CORE_JEV_URL='+url,'VCP_CORE_JEV_MODEL=jev-latest','VCP_CORE_JEV_API_KEY='+key,''].join('\n');
    const reject=()=>assert.throws(()=>trust.bootstrapTrust(app),e=>
        e.code==='INVALID_PRIVATE_JEV' && !String(e.stack).includes(key));
    for(const content of [input.replace(url,url+'?next=other'),input.replace('typesafe','openrouter'),
        input.replace('jev-latest','other'),input+'VCP_CORE_JEV_API_KEY=duplicate',input.replace(key,'')]){
        fs.writeFileSync(file,content,{mode:0o600});
        reject();
    }
    fs.writeFileSync(file,input);
    fs.chmodSync(file,0o644);reject();
    fs.chmodSync(file,0o600);
    const alias=file+'.alias';
    fs.linkSync(file,alias);reject();
    fs.unlinkSync(file);fs.symlinkSync(alias,file);reject();
    fs.unlinkSync(file);fs.renameSync(alias,file);
    const axios=require(root+'/node_modules/axios');
    const calls=[];
    // The transport is intercepted prior to any network access.
    t.mock.method(axios,'create',opts=>({async post(target,body,options) {
        calls.push({ok:target===url && body.model==='jev-latest' &&
            options.headers.Authorization==='Bearer '+key && options.proxy===false && opts.proxy===false &&
            options.maxRedirects===0 && options.httpsAgent.options.rejectUnauthorized===true &&
            !JSON.stringify(body).includes(key)});
        if(calls.length===3)throw Object.assign(Error(key),{response:{status:403,data:key}});
        return {data:{answers:{continue:{type:'noul',noul:0.2}},extra:calls.length===4?key:undefined}};
    }}));
    t.mock.method(axios,'post',()=>assert.fail('private transport cannot fall back to global axios'));
    const env=process.env;
    t.after(()=>{process.env=env;native.destroy();});
    process.env={...env,JEV_API_URL:'https://other.invalid',JEV_PROXY_URL:'http://proxy.invalid',
        VCP_CORE_JEV_API_KEY:'legacy',JEV_THIRD_PARTY_EXP:'false',VCP_CORE_JEV_TOOL_ALLOWLIST:''};
    trust.bootstrapTrust(app);
    assert.equal(process.env.JEV_THIRD_PARTY_EXP,'false');
    assert.equal(process.env.VCP_CORE_JEV_TOOL_ALLOWLIST,'');
    assert.equal(process.env.VCP_CORE_JEV_API_KEY,undefined);
    assert(trust.containsVaultMarker({nested:key}));
    const group=configuredJev();
    assert(group && native.isConfigured());
    const child=execFileSync(process.execPath,['-e','process.stdout.write(String(Object.keys(process.env).some(k=>/JEV_API_KEY/i.test(k))))'],{encoding:'utf8'});
    assert.equal(child,'false');
    const question={continue:{type:'noul',instructions:'Continue the synthetic discussion?'}};
    for(const client of [group,native]){
        const status=await client.getStatus();
        assert(status.configured && status.url===url && status.proxyEnabled===false);
        assert(!JSON.stringify([client,status,native._resolveConfig(),process.env]).includes(key));
        const response=await client.decide('synthetic',question);
        assert.equal(response.answers.continue.noul,0.2);
    }
    assert.deepEqual(calls,[{ok:true},{ok:true}]);
    for(const options of [{url:'https://other.invalid'},{headers:{Host:'other.invalid'}},{proxyUrl:'http://proxy.invalid'},{provider:'openrouter'}]){
        await assert.rejects(native.decide('synthetic',question,options),{code:'JEV_ENDPOINT_MISMATCH'});
    }
    assert.equal(calls.length,2);
    for(const code of ['JEV_HTTP_403','JEV_INVALID_RESPONSE']){
        await assert.rejects(group.decide('synthetic',question,{maxRetries:0}),e=>
            e.code===code && !JSON.stringify([e,e.stack]).includes(key));
    }
});
