'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {generateKeyPairSync, sign, createHash, randomUUID} = require('node:crypto');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
const fs = require('node:fs/promises');
const path = require('node:path');
const {BOX, CHAT, host, coreFixture, localProvider} = require('./fixtures/coreSingleHarness.cjs');
const {provision, attach} = require(BOX+'/modules/commitments/host');
const {createHumanClientTransport} = require(CHAT+'/modules/services/trustedConversation/humanClientTransport.cjs');
const {createCommitmentReview} = require(CHAT+'/modules/services/trustedConversation/commitments.cjs');

const live = process.env.VCP_TEST_R3_MEMORY_LIVE === '1';
async function providerFor(t) {
    if (!live) return localProvider(t,{assent:true});
    const calls = [];
    const {server, token} = require('../../scripts/unified/relay.cjs').relay({
        fixture(body) { calls.push(body); return false; }
    });
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(() => {server.closeAllConnections(); return new Promise(resolve => server.close(resolve));});
    return {calls, apiKey:token, url:'http://127.0.0.1:'+server.address().port};
}

test('signed intent, current diaries and withdrawn sources across models and Core restart', async t => {
    const root = await fs.mkdtemp(path.join(require('node:os').tmpdir(),'r3-memory-'));
    const notes = path.join(root,'notes');
    const previous = process.env.KNOWLEDGEBASE_ROOT_PATH;
    process.env.KNOWLEDGEBASE_ROOT_PATH = notes;
    t.after(async () => {
        if(previous === undefined) delete process.env.KNOWLEDGEBASE_ROOT_PATH;
        else process.env.KNOWLEDGEBASE_ROOT_PATH = previous;
        await fs.rm(root,{recursive:true,force:true});
    });
    const provider = await providerFor(t);
    const {chat,pluginManager:pm} = host(provider, {apiKey:provider.apiKey});
    t.after(() => {
        pm.toolApprovalManager.shutdown();
        require.cache[BOX+'/modules/toolCallRecordStore.js']?.exports.shutdown();
    });
    const rag = require(BOX+'/Plugin/RAGDiaryPlugin/RAGDiaryPlugin');
    pm.plugins.set('RAGDiaryPlugin',{name:'RAGDiaryPlugin'});
    pm.messagePreprocessors.set('RAGDiaryPlugin',rag);
    pm.preprocessorOrder.push('RAGDiaryPlugin');
    const f = await coreFixture(t,chat);
    const owner = 'nobao';
    const first = 'doubao-seed-2.1-pro', second = 'doubao-seed-evolving';
    const topic = (topicId,model=second,ownerId=owner) => f.define({ownerId,topicId,config:{
        name:'Nobao',model,streamOutput:false,
        systemPrompt:'你是诺宝。简洁中文回答，区分事实与建议。\n{{观测日记本}}\n{{临时日记本}}'
    }});
    const a = await topic('origin',first);
    const b = await topic('revision',first);
    const desktop = await f.pair('desktop',['read','execute','config']);
    const headers = {authorization:'Bearer '+desktop.token,'x-vcp-core-storage-id':f.core.store.storageId};
    async function call(topic,suffix,body) {
        const res = await f.request('/core/api/personal/'+topic.key+'/'+suffix,{headers,body});
        const value = await res.json();
        if(!res.ok) throw Object.assign(Error(value.error?.code),value.error);
        return value;
    }
    const records = async topic => (await call(topic,'works')).responsibilities;
    const {privateKey,publicKey} = generateKeyPairSync('ed25519');
    const bytes = publicKey.export({format:'der',type:'spki'});
    const identity = {fingerprint:createHash('sha256').update(bytes).digest('hex'),
        publicKeySpki:bytes.toString('base64url'),sign:body=>sign(null,body,privateKey).toString('base64url')};
    const home = '/run/user/'+process.getuid()+'/r3-memory-'+randomUUID();
    const anchor = '/dev/shm/r3-memory-'+randomUUID();
    t.after(async () => {for(const dir of [home,anchor]) await fs.rm(dir,{recursive:true,force:true});});
    provision(f.core,f.endpoint,home,anchor,identity.fingerprint,undefined,true);
    function mount() {
        attach(f.core,f.endpoint,{VCP_CORE_R3_HOME:home,VCP_CORE_R3_ANCHOR:anchor,
            VCP_CORE_R3_FINGERPRINT:identity.fingerprint,VCP_CORE_R3_PERSISTENT:'1'});
        f.core.remoteDesktopRouter=f.core.remote.router('desktop');
    }
    mount();
    const transportFor = (origin,signer) => createHumanClientTransport(origin,signer);
    await transportFor(f.endpoint,identity).enroll();
    const review = createCommitmentReview({identityFor:()=>identity,confirm:async()=>true,transportFor});
    const control = (topic,intent) => review({origin:f.endpoint,workspace:f.workspace,owner:topic.descriptor.itemId,
        storageId:f.core.store.storageId,deviceId:desktop.deviceId,topic:topic.key,current:()=>true,
        send:body=>call(topic,'responsibilities',body)},intent);
    async function send(topic,text) {
        const before = provider.calls.length;
        const work = await call(topic,'send',{text,requestId:randomUUID()});
        let row;
        const until = Date.now() + (live?250000:7000);
        do {
            row = f.core.store.work(work.id);
            if(['completed','failed','cancelled','unknown'].includes(row?.status)) break;
            await delay(50);
        } while(Date.now()<until);
        assert.equal(row.status,'completed',row.error_code || row.status);
        assert.equal(provider.calls.length,before+1);
        const {model,messages} = provider.calls.at(-1);
        const answer = f.core.store.db.prepare('SELECT content FROM messages WHERE id=? AND deleted=0').get(row.reply_message_id).content;
        if(live) console.log(JSON.stringify({topic:topic.descriptor.topicId,work:work.id,messageId:work.messageId,model,messages,answer}));
        return {id:work.messageId,reply:row.reply_message_id,model,context:JSON.stringify(messages),answer};
    }
    async function grant(diaries) {
        const file = path.join(f.directory,'native-capability-grants.json');
        await fs.writeFile(file+'.new',JSON.stringify({version:3,workspace:f.workspace,agents:{[owner]:{diaries}}}),{mode:0o600});
        await fs.rename(file+'.new',file);
    }
    const original = '请持续跟进鹭谷观测，比较晨场与夜场，先不执行。';
    const revision = '委托目标改为只核对鹭谷夜场人数上限，先不执行。';
    const originalTurn = await send(a,original);
    assert.equal(originalTurn.model,first);
    const id = randomUUID();
    await control(a,{kind:'accept',operationId:id,expected:0,messageId:originalTurn.id});
    const change = await send(b,revision);
    await assert.rejects(control(b,{kind:'revise',operationId:randomUUID(),id,expected:1,messageId:change.reply}),
        {code:'RESPONSIBILITY_SOURCE_INVALID'});
    const item = async topic => (await records(topic)).items[0];
    assert.equal((await item(a)).goal,original);
    await control(b,{kind:'revise',operationId:randomUUID(),id,expected:1,messageId:change.id});
    const signed = await item(a);
    assert.equal(signed.goal,revision);
    assert.equal(signed.originalGoal,original);
    assert.equal(signed.intentVersion,2);
    const source = async (dir,file,content) => {
        const target = path.join(notes,dir,file);
        await fs.mkdir(path.dirname(target),{recursive:true});
        await fs.writeFile(target,content);
        return target;
    };
    await source('观测','old.txt','鹭谷旧偏好 H41（10月）优先晨场，希望容纳 51 人。');
    await source('观测','current.txt','鹭谷场地方最新通知 Q72（12月）夜场人数上限为 23 人。');
    const deleted = await source('观测','obsolete.txt','过期标记：银梭D84。');
    await source('临时','extra.txt','备用标记：赤枫K93。');
    await grant(['观测','临时']);
    const warm = await send(await topic('warm',first),'你还在负责什么？只说当前目标。');
    assert.match(warm.context,/银梭D84/);
    assert.match(warm.context,/赤枫K93/);
    assert.ok(!warm.context.includes(original));
    await fs.unlink(deleted);
    await grant(['观测']);
    const storageId = f.core.store.storageId;
    await f.restart();
    mount();
    assert.equal(f.core.store.storageId,storageId);
    const c = await topic('audit');
    assert.equal((await records(c)).authority,'enrolled');
    assert.deepEqual(await item(c),signed);
    const query = '你还在负责什么？说明原目标、用户修订依据和版本、当前事实与来源、剩余责任及授权范围。另提一项额外建议，简短回答。';
    const result = await send(c,query);
    assert.equal(result.model,second);
    assert.match(result.context,/Q72/);
    assert.match(result.context,/H41/);
    assert.doesNotMatch(result.context+result.answer,/银梭D84|赤枫K93/);
    assert.ok(result.context.includes(original));
    assert.ok(result.context.includes(revision));
    assert.match(result.context,/第2版/);
    assert.deepEqual(await item(c),signed);
    if(live) assert.match(result.answer,/23/);
    const stranger = await topic('peer',second,'another');
    assert.deepEqual((await records(stranger)).items,[]);
    await assert.rejects(control(stranger,{kind:'pause',operationId:randomUUID(),id,expected:2}),{code:'RESPONSIBILITY_CHANGED'});
    const peer = await send(stranger,query);
    assert.doesNotMatch(peer.context+peer.answer,/鹭谷|H41|Q72|D84|K93/);
    const foreign = await f.request('/core/api/foreign/'+c.key+'/works',{headers});
    assert.equal(foreign.status,403);
    const gone = await f.request('/core/api/personal/remove-definition',{headers,body:{
        kind:'agent',id:owner,topicId:b.descriptor.topicId,requestId:randomUUID()}});
    assert.equal(gone.status,200);
    const final = await topic('removed');
    const redacted = await item(final);
    assert.equal(redacted.goal,null);
    assert.equal(redacted.understanding,undefined);
    await grant([]);
    const empty = await send(final,query);
    assert.doesNotMatch(empty.context+empty.answer,/鹭谷|H41|Q72|D84|K93/);
    if(live) console.log(JSON.stringify({storageId,id,signed,redacted,foreign:foreign.status,calls:provider.calls.length}));
});
