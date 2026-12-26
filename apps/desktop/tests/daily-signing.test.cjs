'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {randomUUID} = require('node:crypto');
const {createRequire} = require('node:module');
const {actualNamedFunction} = require('./helpers/ipc-source-fixture.cjs');
const {openLocalCore} = require('../modules/services/localCoreRuntime');
const {createCommitmentReview} = require('../modules/services/trustedConversation/commitments.cjs');

const main = path.resolve(__dirname, '../main.js');
const load = createRequire(main);
const profile = 'vcp_chat.r3.daily';
const origin = 'https://desk.invalid';
const workspace = 'personal';
const ownerId = 'fixture';
const descriptor = {itemId:ownerId, itemType:'agent', topicId:'test'};
const fingerprint = 'b'.repeat(64);

async function desktop(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'daily-signature-'));
    t.after(()=>fs.rm(root,{recursive:true,force:true}));
    const deviceId = randomUUID(), storageId = randomUUID(), token = 't'.repeat(43);
    const session = {workspace,deviceId,permissions:['read','execute','config'],wsTicketVersion:1};
    const calls = [];
    t.mock.method(globalThis,'fetch',async (url,options)=>{
        const {origin:server,pathname} = new URL(url);
        assert.equal(server,origin);
        assert.equal(options.redirect,'error');
        assert.equal(options.headers.Authorization,'Bearer '+token);
        calls.push(pathname);
        if (pathname==='/core/api/session') return Response.json(session);
        if (pathname.endsWith('/identity')) return Response.json({workspace,storageId});
        if (pathname.endsWith('/desktop-directory')) return Response.json({agents:[],topics:[]});
        if (pathname.endsWith('/definition')) return Response.json({version:1});
        if (pathname.endsWith('/works')) return Response.json({works:[],responsibilities:{owner:ownerId,items:[]}});
        if (pathname==='/core/api/human-client/sessions/challenge') {
            assert.equal(options.headers['X-VCP-Core-Storage-Id'],storageId);
            return Response.json({error:{code:'TRUSTED_CLIENT_NOT_ENROLLED'}},{status:404});
        }
        assert.fail('Unexpected request '+pathname);
    });

    // Keep only synthetic material in the keyring, as in human-client-identity.test.
    const keys = new Map();
    const safeStorage = {
        isEncryptionAvailable:()=>true,
        encryptString(value) { const id=randomUUID();keys.set(id,value);return Buffer.from(id); },
        decryptString(token) { return keys.get(token.toString()); }
    };
    const dialogs=[];
    const mainContext = {
        APP_DATA_ROOT_IN_PROJECT:root, path, URL, process:{env:{},platform:process.platform},
        require:name=>name==='electron'?{safeStorage}:load(name),
        humanClientIdentity:null, dailyClient:null, dailyBusy:false, humanIdentityPromptOpen:false,
        mainWindow:{isDestroyed:()=>false}, signatureCloud:null, isolatedR3:false,
        isApprovalWindowForeground:()=>true, trustedApprovalDelivery:{foreground(){}},
        dialog:{async showMessageBox(win,msg){assert.equal(win,mainContext.mainWindow);dialogs.push(msg);
            return {response:dialogs.length===1?1:0};}},
        nativeSyncLifecycle:{getRuntime:()=>runtime}
    };
    const source = await fs.readFile(main,'utf8');
    assert.match(source,/reviewCommitment:\s*isolatedR3\s*\?[\s\S]*?:\s*dailyReview,/);
    assert.match(source,/const dailyRoot\s*=\s*path\.join\(APP_DATA_ROOT_IN_PROJECT,\s*['"]\.vcp-core['"]\)/);
    mainContext.dailyRoot = path.join(root,'.vcp-core');
    for (const name of ['getHumanClientIdentity','dailyIdentity','dailyTransport','prepareHumanClientIdentity','dailyReview']) {
        mainContext[name]=actualNamedFunction(main,name,mainContext);
    }
    mainContext.dailyReview.dailyOnly=true;
    const runtime=await openLocalCore({
        queue:{configureSync(){},inspect:async()=>({history:[]})},appDataRoot:root,
        readSettings:async()=>({}),readAgent:async()=>({name:'Test',model:'fixture',topics:[{id:'test'}]}),
        remoteOrigin:origin,remoteToken:token,workspace,reviewCommitment:mainContext.dailyReview
    });
    t.after(()=>runtime.close());
    t.mock.method(runtime.coreSingle,'observe',()=>{});
    async function update(signer) {
        session.responsibilitySigner=signer;
        await runtime.getSessionStatus();
    }
    return {runtime,update,session,calls,mainContext,dialogs,deviceId,storageId};
}

test('normal paired desktop follows its Core signer role without inheriting admin or isolated capabilities',async t=>{
    const {runtime,update,session,calls,mainContext,dialogs,deviceId,storageId}=await desktop(t);
    assert.equal(runtime.dailySigner(),null);
    assert.equal((await runtime.getExecutionStatus(descriptor)).commitmentIdentity,undefined);
    await assert.rejects(runtime.manageCommitment(descriptor,{kind:'identity'}),{code:'R3_IDENTITY_REQUIRED'});
    for(const role of ['vcp_chat.c2.r3','vcp_chat.c2']) {
        await update({profile:role,ownerId,fingerprint});
        assert.equal(runtime.dailySigner(),null);
    }
    await update({profile,ownerId,fingerprint:null});
    const status=await runtime.getExecutionStatus(descriptor);
    assert.equal(status.commitmentIdentity,true);
    assert.equal(status.responsibilities.signingOnly,true);
    const other={...descriptor,itemId:'else'};
    assert.equal((await runtime.getExecutionStatus(other)).commitmentIdentity,undefined);
    await assert.rejects(runtime.manageCommitment(other,{kind:'identity'}),{code:'R3_IDENTITY_REQUIRED'});
    await assert.rejects(runtime.beginPairedAdmin(),{code:'R3_ADMIN_PAIR_REQUIRED'});
    assert.equal(dialogs.length,0);

    const c2=await mainContext.getHumanClientIdentity().prepare(origin);
    await runtime.manageCommitment(descriptor,{kind:'identity'});
    assert.equal(dialogs.length,2);
    assert.equal(dialogs[1].buttons.length,1);
    assert.match(dialogs[1].message,/尚未登记/);
    assert.equal(calls.some(route=>route.includes('human-client')),false);
    const daily=await mainContext.dailyIdentity().existing(origin);
    assert.notEqual(daily.fingerprint,c2.fingerprint);
    const profileRoot=process.platform==='win32'?path.join(mainContext.dailyRoot,'.vcp-human-client'):mainContext.dailyRoot;
    const binding=JSON.parse(await fs.readFile(path.join(profileRoot,'enrollment.public.json'),'utf8'));
    assert.deepEqual(binding,{origin,deviceId,storageId,workspace,ownerId,fingerprint:daily.fingerprint});
    await update({profile,ownerId,fingerprint:daily.fingerprint});
    const transportFor=mainContext.dailyTransport(runtime.dailySigner());
    assert.throws(()=>transportFor(origin,c2),{code:'R3_IDENTITY_REQUIRED'});
    const transport=transportFor(origin,daily);
    await assert.rejects(transport.authenticate(),{code:'TRUSTED_CLIENT_NOT_ENROLLED'});
    const n=calls.length;
    session.permissions=['read','config'];
    await update({profile,ownerId,fingerprint:daily.fingerprint});
    assert.equal(runtime.dailySigner(),null);
    await assert.rejects(transport.authenticate(),{code:'CORE_CONNECTION_CHANGED'});
    assert.deepEqual(calls.slice(n),['/core/api/session']);
});

test('other-device, general approval and research identities cannot preview a daily decision',async()=>{
    const deviceId=randomUUID(),storageId=randomUUID();
    const binding={origin,workspace,ownerId,deviceId,storageId,daily:true,fingerprint};
    for(const invalid of [{implementationProfileId:'vcp_chat.c2.r3'}, {implementationProfileId:'vcp_chat.c2'},
        {productionAdmission:'ADMITTED'},{publicKeyFingerprint:'0'.repeat(64)},{r3DeviceId:randomUUID()}]){
        const client={implementationProfileId:profile,r3DeviceId:deviceId,productionAdmission:'DENIED',
            publicKeyFingerprint:fingerprint,...invalid};
        const review=createCommitmentReview({cloud:binding,identityFor:async()=>({fingerprint}),
            transportFor:()=>({authenticate:async()=>({session:{},client})}),confirm:()=>assert.fail('unexpected confirmation')});
        await assert.rejects(review({...binding,owner:ownerId,current:()=>true,send:()=>assert.fail('unexpected command')},
            {kind:'pause'}),{code:'R3_IDENTITY_REQUIRED'});
    }
});
