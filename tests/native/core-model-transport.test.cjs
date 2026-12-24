'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const tls = require('node:tls');
const https = require('node:https');
const { execFileSync } = require('node:child_process');
const { BOX } = require('./fixtures/coreSingleHarness.cjs');
const transport = require(BOX + '/modules/modelTransport');
const { getEmbeddingsBatch } = require(BOX + '/EmbeddingUtils');

test('direct model transport is bound to an exact HTTPS origin', () => {
    const t = transport.createTransport('https://fixture.invalid', '127.0.0.1');
    assert.ok(t.agentFor('https://fixture.invalid/v1/models'));
    for (const url of ['http://fixture.invalid','https://fixture.invalid:88','https://fixture.invalid.fake']) {
        assert.equal(t.agentFor(url), undefined);
        assert.equal(t.dispatcherFor(url), undefined);
    }
    assert.throws(() => transport.createTransport('http://fixture.invalid','127.0.0.1'));
    assert.throws(() => transport.createTransport('https://fixture.invalid','not-an-address'));
});

test('verified direct TLS, same-name DNS fallback before POST, no replay after send', async t => {
    const tmp = fs.mkdtempSync(require('node:os').tmpdir()+'/vcp-dial-');
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
        '-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost',
        '-keyout',tmp+'/key','-out',tmp+'/cert'], {stdio:'ignore'});
    const cert = fs.readFileSync(tmp+'/cert','utf8');
    const defaults = tls.getCACertificates('default');
    tls.setDefaultCACertificates([cert]);
    t.after(() => tls.setDefaultCACertificates(defaults));
    const seen = [];
    const server = https.createServer({ key:fs.readFileSync(tmp+'/key'), cert },async (req,res) => {
        let body = '';
        for await (const chunk of req) body += chunk;
        seen.push({host:req.headers.host,sni:req.socket.servername,path:req.url,body});
        if (req.url==='/reset') return req.socket.destroy();
        res.writeHead(req.url==='/reject'?503:200,{'content-type':'application/json'});
        res.end(JSON.stringify({data:[{index:0,embedding:[1,2]}]}));
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>{server.closeAllConnections();server.close();});
    const host='localhost:'+server.address().port, origin='https://'+host;
    const direct=transport.createTransport(origin,'127.0.0.1');
    const fallback=transport.createTransport(origin,'::1');
    const {default:request}=await import(BOX+'/node_modules/node-fetch/src/index.js');
    for (const route of [direct,fallback]) {
        const agent=route.agentFor(origin);
        const dispatcher=route.dispatcherFor(origin);
        t.after(async()=>{agent.destroy();await dispatcher.close();});
        const post={method:'POST',body:'one'};
        assert.equal((await request(origin+'/reject',{...post,agent})).status,503);
        const r=await fetch(origin+'/native',{...post,dispatcher});
        assert.equal(r.status,200);
        await r.text();
    }
    assert.equal(seen.length,4);
    assert.ok(seen.every(x=>x.host===host&&x.sni==='localhost'&&x.body==='one'));
    await assert.rejects(request(origin+'/reset',{method:'POST',body:'once',agent:direct.agentFor}));
    assert.equal(seen.length,5);
    const wrong='https://bad.invalid:'+server.address().port;
    await assert.rejects(request(wrong,{agent:transport.createTransport(wrong,'127.0.0.1').agentFor}),{code:'ERR_TLS_CERT_ALTNAME_INVALID'});
    assert.equal(seen.length,5);
    const old=[process.env.VCP_MODEL_DIRECT_ORIGIN,process.env.VCP_MODEL_DIRECT_IP];
    t.after(()=>['VCP_MODEL_DIRECT_ORIGIN','VCP_MODEL_DIRECT_IP'].forEach((key,i)=>{
        if(old[i]===undefined)delete process.env[key];else process.env[key]=old[i];
    }));
    process.env.VCP_MODEL_DIRECT_ORIGIN=origin;
    process.env.VCP_MODEL_DIRECT_IP='127.0.0.1';
    const vec=await getEmbeddingsBatch(['test'],{apiUrl:origin,apiKey:'synthetic',model:'test'});
    assert.deepEqual(vec,[[1,2]]);
    const axios=require(BOX+'/node_modules/axios').default;
    assert.equal((await axios.post(origin+'/axios',{},transport.axiosOptions(origin))).status,200);
    assert.deepEqual(seen.slice(5).map(x=>x.path),['/v1/embeddings','/axios']);
});
