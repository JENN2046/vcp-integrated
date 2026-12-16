'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const failure=require('../../apps/server/modules/providerFailure');
const {Readable}=require('node:stream');
const error=(code)=>Object.assign(Error('raw private message https://private.example'),{code});
test('provider evidence keeps only categories, minimal timing and actual safe tracking values',async()=>{
    const {Response}=await import(require('node:module').createRequire(require.resolve('../../apps/server/package.json')).resolve('node-fetch'));
    for(const [status,code,expected] of [
        [429,'insufficient_quota','upstream_quota'],[429,'rate_limit_exceeded','upstream_rate_limit'],
        [429,'unrecognized','upstream_429_unspecified'],[408,'unrecognized','upstream_timeout'],
        [504,'unrecognized','upstream_timeout'],[502,'unrecognized','upstream_http_error']
    ]){
        const response=new Response(JSON.stringify({error:{code,message:'raw private contents'}}),{
            status,headers:{'x-request-id':'req-model-1234'}});
        const receipt=await failure.upstream(response,313);
        assert.equal(receipt.category,expected);
        assert.equal(receipt.status,status);
        assert.equal(receipt.elapsedMs,313);
        assert.equal(receipt.requestId,'req-model-1234');
        assert(!JSON.stringify(receipt).includes('raw private contents'));
        assert.match(failure.explain(receipt),/req-model-1234/);
    }
    const wrongHeader=new Response('no structured code',{status:429,headers:{'x-request-id':'sk-example-long-secret'}});
    const receipt=await failure.upstream(wrongHeader,100);
    assert.equal(receipt.requestId,null);
    assert.equal(receipt.category,'upstream_429_unspecified');
    assert.match(failure.explain(receipt),/无上游请求号/);
    assert.doesNotMatch(failure.explain(receipt),/sk-example|明确返回额度不足/);
});
test('classified transport errors never export messages, hostname or an invented diagnosis',()=>{
    for(const [code,kind,label] of [
        ['EAI_AGAIN','network_dns','DNS 解析错误'],['CERT_HAS_EXPIRED','network_tls','TLS 校验错误'],
        ['ECONNRESET','network_connection','网络连接错误'],['UNKNOWN_INTERNAL_CODE','upstream_unconfirmed','上游原因未知']
    ]){
        const receipt=failure.transport(error(code),{timeout:false,elapsedMs:41,limitMs:71});
        assert.equal(receipt.category,kind);
        assert.equal(receipt.layer,'provider_transport');
        assert.equal(receipt.limitMs,null);
        assert.equal(receipt.requestId,null);
        assert.match(failure.explain(receipt),new RegExp(label));
        assert.doesNotMatch(failure.explain(receipt)+JSON.stringify(receipt),/raw private|private\.example|UNKNOWN_INTERNAL_CODE/);
    }
});
test('local header, signed deadline and local token budget remain different layers',()=>{
    const header=failure.transport(error('UNRECOGNIZED'),{timeout:true,elapsedMs:2900,limitMs:2800});
    assert.equal(header.category,'local_headers_timeout');
    assert.equal(header.layer,'core_provider_headers');
    assert.match(failure.explain(header),/本地等待模型响应头.*时限 2800 ms.*无上游请求号/);
    const signed=failure.deadline(10000,9900);
    assert.equal(signed.category,'local_grant_deadline');
    assert.equal(signed.layer,'r3_signed_deadline');
    assert.match(failure.explain(signed),/签署的执行期限.*时限 9900 ms/);
    const budget=failure.localBudget({observedTokens:7000,limitTokens:5000});
    assert.equal(budget.category,'local_context_budget');
    assert.equal(budget.layer,'vcp_context_budget');
    assert.match(failure.explain(budget),/本地上下文预算超限.*7000 \/ 5000 token/);
});
test('a hanging or oversized provider-body peek cannot become a retry or leak body contents',async()=>{
    const {Response}=await import(require('node:module').createRequire(require.resolve('../../apps/server/package.json')).resolve('node-fetch'));
    const stall=new Readable({read(){}});
    try {
        const body=new Response(stall,{status:429});
        assert.equal((await failure.upstream(body,170)).category,'upstream_429_unspecified');
    }finally{stall.destroy();}
    const oversized=new Response(JSON.stringify({error:{code:'insufficient_quota',message:'x'.repeat(5000)}}),{status:429});
    assert.equal((await failure.upstream(oversized,150)).category,'upstream_429_unspecified');
});
