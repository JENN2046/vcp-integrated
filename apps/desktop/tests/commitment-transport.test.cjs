'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash, generateKeyPairSync, randomUUID, sign, verify} = require('node:crypto');
const {createHumanClientTransport} = require('../modules/services/trustedConversation/humanClientTransport.cjs');
const {createCommitmentReview} = require('../modules/services/trustedConversation/commitments.cjs');
const {digest} = require('../../server/modules/approvalReceiptAuthority');
const origin='https://127.0.0.1:24344';
const scope={origin, workspace:'sandbox', topic:'local_'+'c'.repeat(64), owner:'qa',storageId:randomUUID(),
    controller:'p'.repeat(43),deviceId:randomUUID()};
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
const fingerprint=createHash('sha256').update(publicKey.export({format:'der',type:'spki'})).digest('hex');
const identity={fingerprint,sign:bytes=>sign(null,bytes,privateKey).toString('base64url')};
const client=createHumanClientTransport(origin,identity);
const sessionId='s'.repeat(43), previous='持续跟进公开变化。';
const request={kind:'resume',id:randomUUID(),operationId:randomUUID(),expected:4};
const policy={method:'public-tree-v1',repository:'https://github.com/lioensky/VCPToolBox.git',branch:'main',
    capabilities:['TopicMemo','R3Source','MeasureTool','AgentAssistant'],reads:[{name:'MeasureTool',commands:['Measure']}],peers:[{name:'伙伴甲',baseName:'peerA'}],
    maxOutputTokens:14000,instruction:'c'.repeat(64),model:'primary',endpoint:'http://127.0.0.1:2222/v1/chat/completions',until:Date.now()+900000};
const {workspace,topic,owner,storageId,controller}=scope;
const decision={workspace,topic,owner,storageId,controller,domain:randomUUID(),principal:'desktop:'+scope.deviceId,
    ...request,scope:'agent-workspace-chat-only-v1',previousDigest:digest(previous),resumeScope:policy};
function challengeFor(body) {
    const nonceId='x'.repeat(43);
    const boundFields={protocolVersion:1,purpose:'http-request',hostBootId:origin,trustedHostOrigin:origin,
        nonceId,publicKeyFingerprint:fingerprint,method:'POST',path:'/core/api/'+workspace+'/'+topic+'/responsibilities',
        bodyDigest:digest(body),sessionId};
    return {expiresAt:Date.now()+60000,nonceId,publicKeyFingerprint:fingerprint,boundFields,boundFieldDigest:digest(boundFields)};
}

test('resume proof covers peer names and authorized public resources, without issuing a grant',()=>{
    const challenge=challengeFor(decision);
    const prepare=d=>client.commitmentProof(scope,sessionId,request,d,challenge,undefined,previous);
    const receipt=prepare(decision)();
    const data=Buffer.concat([Buffer.from('VCP-HUMAN-CLIENT\0v1\0http-request\0'),Buffer.from(challenge.boundFieldDigest,'hex')]);
    assert.ok(verify(null,data,publicKey,Buffer.from(receipt.signature,'base64url')));
    for(const change of [{maxOutputTokens:0},{maxOutputTokens:1.5},{maxOutputTokens:2000001},{reads:undefined},{reads:[{name:'R3Source',commands:['Measure']}]},
        {reads:[{name:'MeasureTool',commands:['<bad>']}]},{peers:[]},{peers:undefined},{peers:[...policy.peers,...policy.peers]},
        {peers:[{name:'<malformed>',baseName:'peer'}]},{capabilities:['R3Source']},{capabilities:['AgentAssistant']},
        {repository:'https://example.invalid/data'},{instruction:'invalid'}]){
        assert.throws(()=>prepare({...decision,resumeScope:{...policy,...change}}),{code:'R3_GRANT_INVALID'});
    }
    const changed={...policy,peers:[{name:'伙伴乙',baseName:'peerB'}]};
    assert.throws(()=>prepare({...decision,resumeScope:changed})(),{code:'TRUSTED_CLIENT_CHALLENGE_INVALID'});
    assert.throws(()=>prepare({...decision,background:policy}),{code:'R3_GRANT_INVALID'});
});

test('resume review shows the bound scope, and cancelling it posts no proof',async()=>{
    let calls=0;
    const review=createCommitmentReview({identityFor:async()=>identity,transportFor:()=>({
        ...client,authenticate:async()=>({session:{sessionId,clientEnrollmentId:controller},
            client:{implementationProfileId:'vcp_chat.c2.r3',productionAdmission:'DENIED'}})
    }),confirm:async({paragraphs})=>{
        const text=paragraphs.map(p=>p.text).join('\n');
        for(const expected of [previous,'伙伴甲','peerA',policy.endpoint,policy.repository,'14000','MeasureTool · Measure','临时咨询','暂停','撤销'])
            assert.ok(text.includes(expected),expected);
        assert.ok(paragraphs.find(p=>p.quote && p.text===previous));
        return false;
    }});
    const result=await review({...scope,current:()=>true,send:async body=>{
        assert.equal(body.proof,undefined);
        calls++;
        return {decision,previous,challenge:challengeFor(decision)};
    }},request);
    assert.equal(calls,1);
    assert.deepEqual(result,{cancelled:true});
});

test('cloud review binds the isolated owner and shows UTC, device and destination before signing', async()=>{
    const cloud={origin,workspace,ownerId:owner,storageId,title:'R3 隔离 · 腾讯开发机'};
    let count=0;
    const review=createCommitmentReview({cloud,identityFor:async()=>identity,transportFor:()=>({
        ...client,authenticate:async()=>({session:{sessionId,clientEnrollmentId:controller},
            client:{implementationProfileId:'vcp_chat.c2.r3',productionAdmission:'DENIED'}})
    }),confirm:async({paragraphs})=>{
        const text=paragraphs.map(p=>p.text).join('\n');
        for(const expected of [cloud.title,storageId,scope.deviceId,controller,policy.endpoint,
            new Date(policy.until).toISOString(),'退出 Mac 后']) assert.ok(text.includes(expected),expected);
        assert.ok(!text.includes('保持后台'));
        return false;
    }});
    const context={...scope,current:()=>true,send:async body=>{
        assert.equal(body.proof,undefined);count++;
        return {decision,previous,challenge:challengeFor(decision)};
    }};
    await assert.rejects(review({...context,owner:'other'},request),{code:'CORE_CONNECTION_CHANGED'});
    assert.deepEqual(await review(context,request),{cancelled:true});
    assert.equal(count,1);
});
