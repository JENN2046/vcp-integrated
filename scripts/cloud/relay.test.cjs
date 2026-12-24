'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {once}=require('node:events'),http=require('node:http');
const {relay}=require('../unified/relay.cjs');
const {models,endpoint}=require('./model.cjs');

test('cloud address selection gets a TCP budget, not another request',()=>{
    assert.equal(endpoint.autoSelectFamilyAttemptTimeout,2500);
    assert.equal(endpoint.autoSelectFamily,true);
    assert.equal(endpoint.port,443);
});

for(const mode of ['ok','drop','gateway'])test('cloud request '+mode+' is sent once and emits one bounded result',async t=>{
    let calls=0;
    const records=[];
    const origin=http.createServer((req,res)=>{
        calls++;
        req.resume();
        if(mode==='drop')return req.socket.destroy();
        if(mode==='gateway')return res.writeHead(502,{'Content-Type':'text/html'}).end('internal only');
        res.writeHead(200,{'Content-Type':'application/json'}).end('{"answer":true}');
    });
    origin.listen(0,'127.0.0.1');await once(origin,'listening');
    const {server,token}=relay({cloud:{models,record:x=>records.push(x),connect:()=>({
        request:http.request,key:'synthetic-read-test',endpoint:{...endpoint,hostname:'127.0.0.1',port:origin.address().port}
    })}});
    server.listen(0,'127.0.0.1');await once(server,'listening');
    t.after(()=>{server.close();origin.close()});
    const call=fetch('http://127.0.0.1:'+server.address().port+'/v1/chat/completions',{
        method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify({model:models[0],messages:[{role:'user',content:'synthetic-only'}]})
    });
    if(mode==='drop')await assert.rejects(call);
    else {const r=await call;assert.equal(r.status,mode==='ok'?200:502);await r.text()}
    assert.equal(calls,1);
    assert.equal(records.length,2);
    assert.equal(records[0].status,'sent');assert.equal(records[1].id,records[0].id);
    assert.equal(records[1].status,mode==='ok'?200:mode==='drop'?'unconfirmed':'unexpected response');
    if(mode==='gateway')assert.equal(records[1].upstreamStatus,502);
    assert.doesNotMatch(JSON.stringify(records),/synthetic|internal only|127\.0\.0\.1/);
});
