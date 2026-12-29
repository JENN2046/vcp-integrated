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
    const routeSecret=randomUUID();
    fs.appendFileSync(path.join(app,'config.env'),'JEV_PROXY_URL=http://fixture:'+routeSecret+'@proxy.invalid:8123\n');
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
            options.httpsAgent.proxy?.hostname==='proxy.invalid' && options.httpsAgent.proxy.password===routeSecret &&
            !JSON.stringify(body).includes(key)});
        if(calls.length===3)throw Object.assign(Error(key),{response:{status:403,data:key}});
        return {data:{answers:{continue:{type:'noul',noul:0.2}},extra:calls.length===4?key:undefined}};
    }}));
    t.mock.method(axios,'post',()=>assert.fail('private transport cannot fall back to global axios'));
    const env=process.env;
    t.after(()=>{process.env=env;native.destroy();});
    process.env={...env,JEV_API_URL:'https://other.invalid',HTTPS_PROXY:'http://global.invalid',
        VCP_CORE_JEV_API_KEY:'legacy',JEV_THIRD_PARTY_EXP:'false',VCP_CORE_JEV_TOOL_ALLOWLIST:''};
    delete process.env.JEV_PROXY_URL;
    trust.bootstrapTrust(app);
    assert.equal(process.env.JEV_PROXY_URL,undefined);
    assert.equal(process.env.HTTPS_PROXY,'http://global.invalid');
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
        assert(status.configured && status.url===url && status.proxyEnabled===true);
        const visible=JSON.stringify([client,status,native._resolveConfig(),process.env]);
        assert(!visible.includes(key) && !visible.includes(routeSecret));
        const response=await client.decide('synthetic',question);
        assert.equal(response.answers.continue.noul,0.2);
    }
    assert.deepEqual(calls,[{ok:true},{ok:true}]);
    for(const options of [{model:'gemini-decision-2'},{url:'https://other.invalid'},{headers:{Host:'other.invalid'}},{proxyUrl:'http://proxy.invalid'},{provider:'openrouter'}]){
        await assert.rejects(native.decide('synthetic',question,options),{code:'JEV_ENDPOINT_MISMATCH'});
    }
    assert.equal(calls.length,2);
    for(const code of ['JEV_HTTP_403','JEV_INVALID_RESPONSE']){
        await assert.rejects(group.decide('synthetic',question,{maxRetries:0}),e=>
            e.code===code && !JSON.stringify([e,e.stack]).includes(key));
    }
});

// Use an independent module instance so each case gets the same one-time
// binding as a fresh host. Never issue requests to a real provider here.
function freshClient(t) {
    const id=require.resolve(root+'/modules/jevClient');
    const prior=require.cache[id];
    delete require.cache[id];
    const client=require(id);
    t.after(()=>{client.destroy();require.cache[id]=prior;});
    return client;
}
const fixture={VCP_CORE_JEV_PROVIDER:'typesafe',VCP_CORE_JEV_MODEL:'jev-latest',
    VCP_CORE_JEV_URL:'https://api.typesafe.ai/v1/systemone',VCP_CORE_JEV_API_KEY:'synthetic-only'};

test('private JEV uses no proxy by default and rejects invalid routes without falling back',t=>{
    const client=freshClient(t);
    for(const proxy of ['socks5://127.0.0.1:9000','not-a-proxy']){
        assert.throws(()=>client.bindPrivateJev(fixture,proxy),e=>/^JEV_(INVALID_PROXY_URL|UNSUPPORTED_PROXY_PROTOCOL)$/.test(e.code));
        assert.equal(client.isConfigured(),false);
    }
    client.bindPrivateJev(fixture,'');
    assert.equal(client.getStatus().proxyEnabled,false);
    assert.throws(()=>client.getStatus({proxyUrl:'http://127.0.0.1:1234'}),{code:'JEV_ENDPOINT_MISMATCH'});
});

test('private JEV uses the startup route only and an unsuccessful CONNECT never forwards authorization',async t=>{
    const client=freshClient(t);
    const proxy=require('node:http').createServer();
    t.after(()=>proxy.close());
    const seen=[];
    proxy.on('connect',(req,socket)=>{
        seen.push([req.url,!!req.headers.authorization,!!req.headers['proxy-authorization']]);
        socket.on('error',()=>{});
        socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    });
    await new Promise((ok,fail)=>proxy.once('error',fail).listen(0,'127.0.0.1',ok));
    const env=process.env;
    t.after(()=>{process.env=env;});
    process.env={...env,JEV_PROXY_URL:'http://127.0.0.1:'+proxy.address().port};
    client.bindPrivateJev(fixture);
    delete process.env.JEV_PROXY_URL;
    assert.equal(client.getStatus().proxyEnabled,true);
    await assert.rejects(client.decide('synthetic',{check:{type:'noul',instructions:'Check the fixture.'}},
        {timeoutMs:3000,maxRetries:0}),{code:'JEV_HTTP_403'});
    assert.deepEqual(seen,[['api.typesafe.ai:443',false,false]]);
    assert.equal(client.proxyAgents.size,0);
    assert.equal(client.directAgents.size,0);
});

test('private images retain the pinned host and cannot carry caller headers after asynchronous encoding',async t=>{
    const client=freshClient(t);
    const axios=require(root+'/node_modules/axios');
    const sharp=require(root+'/node_modules/sharp');
    const screenImage=(await sharp({create:{width:512,height:512,channels:3,background:'red'}}).png().toBuffer()).toString('base64');
    let calls=0;
    t.mock.method(axios,'create',()=>({async post(url,body,{headers,httpsAgent,proxy}){
        calls++;
        assert.equal(url,fixture.VCP_CORE_JEV_URL);
        assert.equal(headers.Host,undefined);
        assert.equal(headers['TypeSafe-Danger-Zone-Images'],'true');
        assert.equal(headers.Authorization,'Bearer '+fixture.VCP_CORE_JEV_API_KEY);
        assert.equal(body.assets[body.state.photo].format,'png');
        assert.equal(body.input,undefined);
        assert.equal(httpsAgent.options.rejectUnauthorized,true);
        assert.equal(proxy,false);
        return {data:{answers:{color:{choice:'red'}}}};
    }}));
    client.bindPrivateJev(fixture,'');
    const options={screenImage,maxRetries:0};
    const q={color:{type:'choice',instructions:'Which color?',criteria:{red:'red',blue:'blue'}}};
    const sent=client.decide('synthetic',q,options);
    options.headers={Host:'not-the-provider.invalid'};
    assert.equal((await sent).answers.color.choice,'red');
    assert.equal(calls,1);
});
