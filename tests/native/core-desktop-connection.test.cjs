'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const Module = require('node:module');
const { pathToFileURL } = require('node:url');
const { randomBytes, randomUUID, createCipheriv, createDecipheriv } = require('node:crypto');
const test = require('node:test');
const { CHAT, coreFixture, wait } = require('./fixtures/coreSingleHarness.cjs');
const { register } = require(CHAT + '/modules/nativeSyncDesktopRuntime');
const { HistoryMutationQueue } = require(CHAT + '/modules/services/historyMutationQueue');

function environment(t) {
    const keys = ['VCPCHAT_CORE_REMOTE_ORIGIN','VCPCHAT_LOCAL_CORE_WORKSPACE','VCPCHAT_CORE_DEVICE_TOKEN',
        'VCPCHAT_CORE_PAIR_CODE','VCPCHAT_CORE_EXPECTED_STORAGE_ID'];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    t.after(() => { for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    } });
}

function keyring(t) {
    // Only the Electron/OS keyring boundary is replaced. Native pair/session/identity HTTP is real.
    const key = randomBytes(32);
    let available = true;
    const storage = {
        isEncryptionAvailable: () => available,
        getSelectedStorageBackend: () => available ? 'test-keyring' : 'basic_text',
        encryptString(value) {
            const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
            const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
            return Buffer.concat([iv, cipher.getAuthTag(), data]);
        },
        decryptString(value) {
            const decipher = createDecipheriv('aes-256-gcm', key, value.subarray(0,12));
            decipher.setAuthTag(value.subarray(12,28));
            return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
        }
    };
    const original = Module._load;
    t.mock.method(Module, '_load', function (request, ...args) {
        return request === 'electron' ? { safeStorage: storage } : original.call(this, request, ...args);
    });
    return { storage, setAvailable: value => { available = value; } };
}

function desktop(t, root, { agentManager, tavernHandlers } = {}) {
    const events = [];
    const url = pathToFileURL(path.join(CHAT, 'main.html')).href;
    const frame = { url };
    const contents = { mainFrame: frame, isDestroyed: () => false, getType: () => 'window', getURL: () => url,
        send: (channel, value) => events.push({ channel, value }) };
    const window = { webContents: contents, isDestroyed: () => false };
    const event = { sender: contents, senderFrame: frame }, handlers = new Map();
    const ipcMain = {
        handle(name, handler) { assert.equal(handlers.has(name), false); handlers.set(name, handler); },
        removeHandler(name) { handlers.delete(name); }
    };
    const queue = new HistoryMutationQueue({ userDataDir: path.join(root, 'UserData') });
    const ownerFile = (kind,id) => path.join(root,kind === 'group' ? 'AgentGroups' : 'Agents',id,'config.json');
    const read = async (kind,id) => JSON.parse(await fs.readFile(ownerFile(kind,id),'utf8'));
    const write = async (kind,id,value) => {
        await fs.mkdir(path.dirname(ownerFile(kind,id)),{recursive:true});
        await fs.writeFile(ownerFile(kind,id),JSON.stringify(value));
        return {success:true};
    };
    const lifecycle = register({projectRoot:CHAT,appDataRoot:root,readSettings:async()=>({}),
        historyQueue:()=>queue,mainWindow:window},{
        ipcMain,getMainWindow:()=>window,isolated:true,waitForHistory:async()=>{},
        BrowserWindow:{getAllWindows:()=>[]},invalidateAgentCaches(){},
        agentConfigManager:agentManager || {
            readAgentConfig:id=>read('agent',id),writeAgentConfig:(id,value)=>write('agent',id,value),
            updateAgentConfig:async(id,change)=>write('agent',id,change(await read('agent',id)))
        },
        groupChat:{getAgentGroupConfig:id=>read('group',id)},fileManager:{},tavernHandlers
    });
    t.after(async()=>{await lifecycle.close();await queue.dispose();});
    const status = handlers.get('native-sync:desktop-status');
    const configure = handlers.get('native-sync:configure-core-connection');
    return {root,event,events,handlers,lifecycle,queue,status:(sender=event)=>status(sender),
        configure:(input,sender=event)=>configure(sender,input)};
}
async function fixture(t) {
    environment(t);
    const ring = keyring(t);
    const forbidden = () => { throw Error('Connection tests must not call a model'); };
    const f = await coreFixture(t,{config:{},executeTurn:forbidden},{jevService:null,modelCatalog:forbidden});
    const code = (permissions=['read','execute','config']) =>
        f.core.remote.sessions.createCode(['desktop',...permissions.map(value=>'shared:personal:'+value)]).pairingCode;
    const files = async client => ({
        profile:await fs.readFile(path.join(client.root,'.vcp-core/profile.json'),'utf8'),
        device:await fs.readFile(path.join(client.root,'.vcp-core/device.json'),'utf8')
    });
    const counts = () => Object.fromEntries(['core_owners','core_topics','messages','works']
        .map(table=>[table,f.core.store.db.prepare('SELECT count(*) n FROM '+table).get().n]));
    return {f,ring,code,files,counts};
}

test('GUI pairs an empty profile and a second independent device through real native remote routes',async t=>{
    const {f,ring,code,files,counts}=await fixture(t);
    const before=counts(), client=desktop(t,path.join(f.root,'gui-A'));
    assert.deepEqual((await client.status()).connection,{
        configured:false,origin:null,workspace:null,authenticated:false,read:false,config:false,error:null,
        state:'unconfigured',observation:'idle',revision:0,observedAt:null
    });
    assert.equal((await client.configure({origin:f.endpoint,pairCode:''})).error,'CORE_REMOTE_PAIR_REQUIRED');
    assert.equal((await client.status()).connection.state,'unconfigured');
    assert(!client.events.some(event=>event.value?.state==='pair_required'),'first connection is not a revoked binding');
    await assert.rejects(fs.stat(path.join(client.root,'.vcp-core/profile.json')),{code:'ENOENT'});
    const pairCode=code();
    ring.setAvailable(false);
    assert.equal((await client.configure({origin:f.endpoint,pairCode})).error,'CORE_REMOTE_KEYRING_REQUIRED');
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM mobile_sessions').get().n,0);
    ring.setAvailable(true);
    const result=await client.configure({origin:f.endpoint+'/',pairCode});
    assert.deepEqual(result,{success:true,restartRequired:false,connection:{
        configured:true,origin:f.endpoint,workspace:'personal',authenticated:true,read:true,config:true,error:null,
        state:'connected',observation:'idle',revision:result.connection.revision,observedAt:result.connection.observedAt
    }});
    assert(result.connection.revision > 0);
    assert(Number.isFinite(Date.parse(result.connection.observedAt)));
    assert.equal(JSON.stringify(result).includes(pairCode),false);
    const saved=await files(client);
    assert.deepEqual(Object.keys(JSON.parse(saved.device)),['encrypted']);
    assert.equal(saved.device.includes(pairCode),false);
    assert.equal(JSON.parse(saved.profile).storageId,f.core.store.storageId);
    assert.equal(client.lifecycle.getRuntime(),await client.lifecycle.ready);
    assert.equal(client.queue.coreClient,client.lifecycle.getRuntime().coreSingle);

    const other=desktop(t,path.join(f.root,'gui-B'));
    assert.equal((await other.configure({origin:f.endpoint,pairCode:code(['read','execute'])})).connection.config,false);
    const second=await files(other);
    assert.notEqual(second.device,saved.device);
    assert.equal(JSON.parse(second.profile).storageId,JSON.parse(saved.profile).storageId);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM mobile_sessions').get().n,2);

    await client.lifecycle.close();
    const reopened=desktop(t,client.root);
    assert.equal((await reopened.status()).connection.authenticated,true);
    assert.equal((await reopened.configure({origin:f.endpoint,pairCode:''})).success,true);
    assert.deepEqual(await files(reopened),saved);
    assert.deepEqual(counts(),before,'pairing must not create messages, Works or definitions');
});

test('a bound profile with unavailable keyring retains its identity and reports the real failure',async t=>{
    const {f,ring,code,files,counts}=await fixture(t);
    const client=desktop(t,path.join(f.root,'bound-keyring'));
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code(['read','execute','notifications','distributed-node'])})).success,true);
    const saved=await files(client), before=counts();
    const sessions=f.core.store.db.prepare('SELECT count(*) n FROM mobile_sessions').get().n;
    await client.lifecycle.close();
    ring.setAvailable(false);
    const locked=desktop(t,client.root);
    const status=await locked.status();
    assert.equal(status.connection.configured,true);
    assert.equal(status.connection.authenticated,false);
    assert.equal(status.connection.error,'CORE_REMOTE_KEYRING_REQUIRED');
    assert.equal(status.connection.state,'error');
    const access=await locked.lifecycle.getNativeWsAccess();
    assert.equal(access.error,'CORE_REMOTE_KEYRING_REQUIRED');
    assert.deepEqual(await files(locked),saved);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM mobile_sessions').get().n,sessions);
    await locked.lifecycle.close();
    ring.setAvailable(true);
    const recovered=desktop(t,client.root);
    assert.equal((await recovered.status()).connection.authenticated,true);
    assert.deepEqual(await files(recovered),saved);
    assert.deepEqual(counts(),before);
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM mobile_sessions').get().n,sessions);
});

test('same-origin pairing recovers revoked credentials and reopens only the native observation stream',async t=>{
    const {f,code,files,counts}=await fixture(t);
    const topic=await f.define({});
    const before=counts(),client=desktop(t,path.join(f.root,'recover'));
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).success,true);
    const runtime=client.lifecycle.getRuntime();
    await runtime.coreSingle.status(topic.descriptor);
    const oldObserver=runtime.coreSingle.observer;
    assert(oldObserver);
    await wait(()=>runtime.connectionStatus.snapshot().observation==='open','initial observation state');
    const old=await files(client);
    const id=f.core.store.db.prepare('SELECT id FROM mobile_sessions').get().id;
    f.core.store.db.prepare('DELETE FROM mobile_sessions WHERE id=?').run(id);
    const revoked=await client.status();
    assert.equal(revoked.error,'PAIR_REQUIRED');
    assert.equal(revoked.connection.authenticated,false);
    assert.equal(revoked.connection.origin,f.endpoint);
    assert.equal((await client.configure({origin:f.endpoint,pairCode:''})).error,'PAIR_REQUIRED');
    assert.deepEqual(await files(client),old);

    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).success,true);
    assert.equal(client.lifecycle.getRuntime(),runtime);
    assert.equal(oldObserver.controller.signal.aborted,true);
    await wait(()=>runtime.coreSingle.observer && runtime.coreSingle.observer!==oldObserver,'new native observation');
    assert.equal(runtime.coreSingle.observer.key,oldObserver.key);
    await wait(()=>runtime.connectionStatus.snapshot().observation==='open','repaired observation state');
    assert.equal((await client.status()).connection.authenticated,true);
    const repaired=await files(client);
    assert.equal(repaired.profile,old.profile);
    assert.notEqual(repaired.device,old.device);

    await client.lifecycle.close();
    f.core.store.db.prepare('UPDATE mobile_sessions SET expires=?').run(Date.now()-1);
    const reopened=desktop(t,client.root);
    assert.equal((await reopened.status()).error,'PAIR_REQUIRED');
    assert.equal(reopened.lifecycle.getRuntime(),null);
    assert.equal((await reopened.configure({origin:f.endpoint,pairCode:code()})).success,true);
    assert.equal((await reopened.status()).connection.authenticated,true);
    assert.equal((await files(reopened)).profile,repaired.profile);
    assert.deepEqual(counts(),before,'recovery must not replay Work or redefine the topic');
});

test('Core pushes current request/auth edges while candidate failures and retired requests preserve the binding', async t => {
    const {f,code,counts}=await fixture(t), before=counts();
    const client=desktop(t,path.join(f.root,'status-edges'));
    await client.configure({origin:f.endpoint,pairCode:code()});
    const runtime=client.lifecycle.getRuntime(), nativeFetch=globalThis.fetch;
    const pushes=()=>client.events.filter(event=>event.channel==='native-sync:core-connection-status').map(event=>event.value);
    assert.equal(pushes().at(-1).state,'connected');
    assert.equal(runtime.coreSingle.observer,undefined,'opening Core does not add an observation/probe');
    let releaseOld;
    t.mock.method(globalThis,'fetch',(url,options)=>{
        const pathname=new URL(url).pathname;
        if(pathname==='/synthetic-offline')throw Error('Synthetic unavailable transport');
        if(pathname==='/synthetic-old-401')return new Promise(resolve=>{releaseOld=resolve;});
        const status=pathname==='/synthetic-forbidden'?403:pathname==='/synthetic-missing'?404:null;
        if(status)return Promise.resolve(new Response(JSON.stringify({error:{code:'SYNTHETIC_BUSINESS_ERROR'}}),{status}));
        return nativeFetch(url,options);
    });
    const connectedRevision=runtime.connectionStatus.snapshot().revision;
    for(const route of ['/synthetic-forbidden','/synthetic-missing']) {
        await assert.rejects(runtime.send(route),{code:'SYNTHETIC_BUSINESS_ERROR'});
    }
    await assert.rejects(runtime.observeRequest('/synthetic-offline',new AbortController().signal),{code:'NETWORK_UNAVAILABLE'});
    assert.equal(runtime.connectionStatus.snapshot().revision,connectedRevision,'business/SSE failure does not mark Core offline');
    await assert.rejects(runtime.send('/synthetic-offline'),{code:'NETWORK_UNAVAILABLE'});
    assert.equal(pushes().at(-1).state,'offline');
    await runtime.send('/core/api/session');
    assert.equal(pushes().at(-1).state,'connected');

    const id=f.core.store.db.prepare('SELECT id FROM mobile_sessions').get().id;
    f.core.store.db.prepare('UPDATE mobile_sessions SET scopes=? WHERE id=?').run(JSON.stringify(['desktop']),id);
    assert.equal((await client.status()).error,'CORE_WORKSPACE_FORBIDDEN');
    assert.equal(pushes().at(-1).state,'forbidden');
    f.core.store.db.prepare('UPDATE mobile_sessions SET scopes=? WHERE id=?')
        .run(JSON.stringify(['desktop','shared:personal:read','shared:personal:config']),id);
    assert.equal((await client.status()).connection.state,'connected');
    f.core.store.db.prepare('DELETE FROM mobile_sessions WHERE id=?').run(id);
    assert.equal((await client.configure({origin:f.endpoint,pairCode:''})).error,'PAIR_REQUIRED');
    assert.equal(pushes().at(-1).state,'pair_required','empty-code reconnect checks the current binding');
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).connection.state,'connected');
    f.core.store.db.prepare('DELETE FROM mobile_sessions').run();
    await assert.rejects(runtime.send('/core/api/session'),{code:'PAIR_REQUIRED'});
    assert.equal(pushes().at(-1).state,'pair_required','request detects revocation without reopening settings');
    const revision=runtime.connectionStatus.snapshot().revision;
    assert.equal((await client.configure({origin:f.endpoint,pairCode:'synthetic-invalid-code'})).success,false);
    assert.equal(runtime.connectionStatus.snapshot().revision,revision,'candidate validation cannot change current status');
    const retired=runtime.send('/synthetic-old-401');
    await wait(()=>releaseOld,'old request in flight');
    const repaired=await client.configure({origin:f.endpoint,pairCode:code(['read'])});
    assert.equal(repaired.connection.state,'connected');
    assert.equal(repaired.connection.config,false);
    releaseOld(new Response(JSON.stringify({error:{code:'PAIR_REQUIRED'}}),{status:401}));
    await assert.rejects(retired,{code:'PAIR_REQUIRED'});
    assert.equal(runtime.connectionStatus.snapshot().state,'connected');
    const latest=await client.status();
    assert.equal(latest.connection.revision,pushes().at(-1).revision);
    assert.equal(latest.connection.read,true);
    const afterClose=pushes().length;
    await client.lifecycle.close();
    assert.equal(pushes().length,afterClose);
    assert.deepEqual(counts(),before,'health projection creates no Work or formal data');
    assert(pushes().every((value,index)=>!index||value.revision>pushes()[index-1].revision));
});

test('bad code, wrong origin, storage replacement and save failure retain the usable prior binding',async t=>{
    const {f,code,files}=await fixture(t);
    const client=desktop(t,path.join(f.root,'preserve'));
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).success,true);
    const runtime=client.lifecycle.getRuntime(),before=await files(client);
    assert.equal((await client.configure({origin:f.endpoint,pairCode:'invalid'})).error,'INVALID_PAIRING');
    assert.deepEqual(await files(client),before);
    const sessions=f.core.store.db.prepare('SELECT count(*) n FROM mobile_sessions').get().n;
    assert.equal((await client.configure({origin:'https://different.invalid',pairCode:code()})).error,'CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED');
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM mobile_sessions').get().n,sessions);
    assert.deepEqual(await files(client),before);

    const originalId=f.core.store.storageId;
    f.core.store.storageId=randomUUID();
    try {
        assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).error,'CORE_DATABASE_IDENTITY_MISMATCH');
    } finally {f.core.store.storageId=originalId;}
    assert.deepEqual(await files(client),before);

    const rename=fs.rename;let rejectNext=true;
    t.mock.method(fs,'rename',async(from,to)=>{
        if(rejectNext && to===path.join(client.root,'.vcp-core/device.json')){
            rejectNext=false;throw Object.assign(Error('Synthetic atomic replace failure'),{code:'EIO'});
        }
        return rename(from,to);
    });
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).error,'EIO');
    assert.deepEqual(await files(client),before);
    assert.equal(client.lifecycle.getRuntime(),runtime);
    assert.equal((await client.status()).connection.authenticated,true);
});

test('configure rejects foreign senders and stops an in-flight re-pair before saving during shutdown',async t=>{
    const {f,code,files}=await fixture(t);
    const client=desktop(t,path.join(f.root,'closing'));
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).success,true);
    const before=await files(client);
    const nativeFetch=globalThis.fetch;
    const entered=Promise.withResolvers(),release=Promise.withResolvers();
    let pairRequests=0;
    t.mock.method(globalThis,'fetch',async(url,options)=>{
        if(new URL(url).pathname==='/core/api/pair'){
            pairRequests++;entered.resolve();await release.promise;
        }
        return nativeFetch(url,options);
    });
    const payload={origin:f.endpoint,pairCode:code()};
    assert.deepEqual(await client.configure(payload,{...client.event,senderFrame:{url:client.event.senderFrame.url}}),
        {success:false,error:'MAIN_WINDOW_REQUIRED'});
    assert.equal(pairRequests,0);
    assert.equal((await client.configure({...payload,token:'not-an-accepted-field'})).error,'INVALID_CORE_CONNECTION');
    assert.equal((await client.configure({origin:'http://127.0.0.1',pairCode:''})).error,'CORE_REMOTE_HTTPS_ORIGIN_REQUIRED');
    assert.equal(pairRequests,0);
    const pending=client.configure(payload);
    await entered.promise;
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).error,'CORE_CONNECTION_BUSY');
    assert.equal(pairRequests,1);
    const closing=client.lifecycle.close();
    release.resolve();
    const result=await pending;
    assert.equal(result.success,false);
    assert(['HOST_DRAINING','APPLICATION_SHUTTING_DOWN'].includes(result.error));
    await closing;
    assert.equal(client.lifecycle.getRuntime(),null);
    assert.equal(client.handlers.has('native-sync:configure-core-connection'),false);
    assert.deepEqual(await files(client),before);
});


test('read-only Core desktop preserves mixed-case owner identity through the actual Windows writer and agent list', async t => {
    const {f,code,counts}=await fixture(t);
    const {windowsAgentConfigManager}=require(CHAT+'/tests/helpers/windows-agent-config-fixture.cjs');
    const {actualIpcCallback}=require(CHAT+'/tests/helpers/ipc-source-fixture.cjs');
    const Manager=windowsAgentConfigManager();
    const ownerId='Core_MixedCaseAgent', topicId='MixedCase_Topic';
    const topic=await f.define({ownerId,topicId}), before=counts();
    const root=path.join(f.root,'mixed-case-reader');
    const agentDir=path.join(root,'Agents');
    const list=async manager=>{
        const getAgents=actualIpcCallback(CHAT+'/modules/ipc/agentHandlers.js','get-agents',{
            AGENT_DIR:agentDir,agentConfigManager:manager,cachedAgents:null,path,
            fs:require(CHAT+'/node_modules/fs-extra'),findAvatarUrl:async()=>null,
            settingsManager:{readSettings:async()=>({})}
        });
        const agents=await getAgents({});
        assert.equal(agents.length,1);
        assert.equal(agents[0].id,ownerId);
        assert.equal(agents[0].config.id,ownerId);
        assert.equal(agents[0].topics[0].id,topicId);
        return {itemType:'agent',itemId:agents[0].id,topicId:agents[0].topics[0].id};
    };
    let manager=new Manager(agentDir);
    const client=desktop(t,root,{agentManager:manager});
    const result=await client.configure({origin:f.endpoint,pairCode:code(['read','execute'])});
    assert.equal(result.success,true);
    assert.equal(result.connection.config,false);
    const check=async (client,manager)=>{
        const runtime=client.lifecycle.getRuntime();
        const descriptor=await list(manager);
        assert.deepEqual(await fs.readdir(agentDir),[ownerId]);
        assert.equal(runtime.coreSingle.mapping(descriptor).sharedId,topic.key);
        assert.throws(()=>runtime.assertCanConfigure(),{code:'CORE_WORKSPACE_FORBIDDEN'});
        assert.deepEqual((await runtime.coreSingle.history(descriptor)).history,[]);
        assert.deepEqual(counts(),before,'reading must not create or redefine Core data');
    };
    await check(client,manager);
    await client.lifecycle.close();
    manager=new Manager(agentDir);
    const reopened=desktop(t,root,{agentManager:manager});
    assert.equal((await reopened.status()).connection.authenticated,true);
    await check(reopened,manager);
});


test('NCC04 real runtime installs the managed rule provider after pairing and detaches it on shutdown',async t=>{
    const {f,code,counts}=await fixture(t);
    await f.define({ownerId:'ManagedRuleOwner',topicId:'rule'});
    const before=counts(),root=path.join(f.root,'rule-provider-runtime');
    let provider=null,installs=0,clears=0;
    const tavernHandlers={
        setRuleProvider(actualRoot,value){assert.equal(actualRoot,root);assert.equal(provider,null);assert.equal(value.managedCore,true);provider=value;installs++;},
        clearRuleProvider(actualRoot,value){assert.equal(actualRoot,root);assert.equal(value,provider);provider=null;clears++;}
    };
    const client=desktop(t,root,{tavernHandlers});
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code(['read','execute'])})).success,true);
    assert.equal(installs,1);
    const attached=provider;
    const store=await provider.readRules();
    assert.equal(store.__coreRuleState.editable,false);
    assert.equal(store.__coreRuleState.reason,'CORE_WORKSPACE_FORBIDDEN');
    assert.equal((await provider.saveRules({version:3,rules:[]})).error,'CORE_WORKSPACE_FORBIDDEN');
    assert.deepEqual(counts(),before);
    await client.lifecycle.close();
    assert.equal(provider,null);assert.equal(clears,1);
    await assert.rejects(attached.readRules(),{code:'HOST_DRAINING'});
});

test('Core deletion closes only the removed topic observation, and normal selection opens the next one', async t => {
    const {f,code}=await fixture(t);
    const current=await f.define({ ownerId:'observation-owner', topicId:'current' });
    const next=await f.define({ ownerId:'observation-owner', topicId:'next' });
    const other=await f.define({ ownerId:'other-owner', topicId:'other' });
    const client=desktop(t,path.join(f.root,'delete-observation'));
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).success,true);
    const runtime=client.lifecycle.getRuntime(), single=runtime.coreSingle;
    const status=()=>runtime.connectionStatus.snapshot().observation;

    await runtime.getExecutionStatus(current.descriptor);
    await wait(()=>status()==='open','current topic observation opened');
    const original=single.observer;

    assert.equal((await runtime.removeDefinition(other.descriptor)).success,true);
    assert.equal(single.observer,original);
    assert.equal(status(),'open');

    assert.equal((await runtime.removeDefinition(current.descriptor)).success,true);
    assert.equal(original.controller.signal.aborted,true);
    assert.equal(single.observer,null);
    assert.equal(status(),'idle');

    await runtime.getExecutionStatus(next.descriptor);
    await wait(()=>status()==='open','next topic observation opened');
    const replacement=single.observer;
    assert.equal(replacement.key,next.key);

    assert.equal((await runtime.removeDefinition({itemType:'agent',itemId:next.descriptor.itemId})).success,true);
    assert.equal(replacement.controller.signal.aborted,true);
    assert.equal(single.observer,null);
    assert.equal(status(),'idle');
    assert.equal(runtime.connectionStatus.snapshot().authenticated,true);
});

test('a confirmed missing Core topic stops observing while a transport failure keeps reconnecting', async t => {
    const {f,code}=await fixture(t);
    const topic=await f.define({});
    const client=desktop(t,path.join(f.root,'missing-observation'));
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).success,true);
    const runtime=client.lifecycle.getRuntime(), single=runtime.coreSingle;
    const status=()=>runtime.connectionStatus.snapshot().observation;
    const observeRequest=runtime.observeRequest;
    let calls=0;
    t.mock.method(runtime,'observeRequest',async (...args)=>{
        if (++calls===1) throw Object.assign(new Error('Network unavailable'),{code:'NETWORK_UNAVAILABLE'});
        return observeRequest(...args);
    });

    const mapping=single.mapping(topic.descriptor);
    single.observe(mapping);
    await wait(()=>status()==='reconnecting','transport error was visible');
    await wait(()=>status()==='open','observation recovered through the existing retry');
    await single.close();
    await runtime.send('/core/api/personal/remove-definition',{body:{
        kind:topic.descriptor.itemType,id:topic.descriptor.itemId,topicId:topic.descriptor.topicId,requestId:randomUUID()
    }});
    single.observe(mapping);
    await wait(()=>status()==='idle','removed topic finished observing');
    assert.equal(calls,3);
    assert.equal(single.observer,null);
    assert.equal(runtime.connectionStatus.snapshot().authenticated,true);
});

test('bound desktop renews after offline expiry, keeps current rights and cannot return after revoke',async t=>{
    const {f,ring,code,files,counts}=await fixture(t);
    const {administer}=require('../../apps/server/core/pairDevice');
    const {createBinding}=require(CHAT+'/modules/services/desktopRenewal.cjs');
    const env={VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint};
    const client=desktop(t,path.join(f.root,'daily'));
    await client.configure({origin:f.endpoint,pairCode:code()});
    await client.lifecycle.close();
    const saved=JSON.parse((await files(client)).device);
    const readToken=d=>ring.storage.decryptString(Buffer.from(d.encrypted,'base64'));
    const session=token=>f.core.remote.sessions.sessionForToken(token);
    const old=readToken(saved),deviceId=session(old).id,storageId=f.core.store.storageId;
    const binding=createBinding(ring.storage,{origin:f.endpoint,deviceId,storageId});
    const args=['desktop-renewal',deviceId,f.endpoint,storageId,binding.recoveryPublicKey];
    assert.deepEqual(administer(env,args),{enrolled:true});
    assert.throws(()=>administer(env,args));
    await fs.writeFile(path.join(client.root,'.vcp-core/device.json'),JSON.stringify({...saved,desktopRenewal:binding}));
    const before=counts();
    const mobile=await f.request('/mobile/api/pair/challenge',{body:{recoveryPublicKey:binding.recoveryPublicKey}});
    assert.equal(mobile.status,401);
    f.core.store.db.prepare('UPDATE mobile_sessions SET expires=?,scopes=? WHERE id=?')
        .run(Date.now()-8*86400000,JSON.stringify(['desktop','shared:personal:read']),deviceId);
    await f.restart();
    const next=desktop(t,client.root);
    await next.lifecycle.ready;
    const current=JSON.parse((await files(next)).device);
    assert.ok(current.desktopRenewal.renewAt>Date.now());
    assert.equal(session(old),null);
    assert.equal(session(readToken(current)).id,deviceId);
    assert.equal((await next.status()).connection.config,false);
    assert.deepEqual(counts(),before);
    await next.lifecycle.close();
    assert.equal(administer(env,['revoke',deviceId]).revoked,true);
    const revoked=desktop(t,client.root);
    assert.equal((await revoked.status()).error,'PAIR_REQUIRED');
    assert.deepEqual(counts(),before);
});

test('concurrent desktop proofs coalesce, rotate online, and recover from a lost reply without replaying work',async t=>{
    const {f,ring,counts}=await fixture(t);
    const {administer}=require('../../apps/server/core/pairDevice');
    const {createBinding,desktopRenewal}=require(CHAT+'/modules/services/desktopRenewal.cjs');
    const {deviceId}=await f.pair('desktop',['read']);
    const storageId=f.core.store.storageId;
    const binding=createBinding(ring.storage,{origin:f.endpoint,deviceId,storageId});
    administer({VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint},
        ['desktop-renewal',deviceId,f.endpoint,storageId,binding.recoveryPublicKey]);
    const headers={'x-vcp-core-storage-id':storageId};
    let at=Date.now(),calls=0,latest,lost=true,proof;
    const before=counts();
    const renewal=desktopRenewal({binding,storage:ring.storage,now:()=>at,commit:async token=>{latest=token;},
        request:async(route,{body})=>{
            const res=await f.request(route,{body,headers});
            assert.equal(res.status,200);
            if(route.endsWith('recover')){
                calls++; proof=body;
                if(lost){lost=false;await res.text();throw Error('connection lost');}
            }
            return res;
        }});
    await assert.rejects(renewal.ensure(),/connection lost/);
    await Promise.all(Array.from({length:8},()=>renewal.ensure()));
    assert.equal(calls,2);
    const old=latest;
    assert.equal((await f.request('/core/api/pair/recover',{body:proof,headers})).status,401);
    assert.equal((await f.request('/core/api/pair/challenge',{body:proof,headers:{'x-vcp-core-storage-id':randomUUID()}})).status,409);
    at+=2800000;
    await renewal.ensure();
    assert.equal(calls,3);
    assert.equal(f.core.remote.sessions.sessionForToken(old),null);
    assert.equal(f.core.remote.sessions.sessionForToken(latest).id,deviceId);
    assert.deepEqual(counts(),before);
});

test('idle desktop rotates on its own timer and stops scheduling on shutdown',async t=>{
    const {f,ring}=await fixture(t);
    const {administer}=require('../../apps/server/core/pairDevice');
    const {createBinding,desktopRenewal}=require(CHAT+'/modules/services/desktopRenewal.cjs');
    const {deviceId}=await f.pair('desktop',['read']);
    const storageId=f.core.store.storageId;
    const binding=createBinding(ring.storage,{origin:f.endpoint,deviceId,storageId});
    administer({VCP_CORE_DATA_DIR:f.directory,VCP_CORE_REMOTE_ORIGIN:f.endpoint},
        ['desktop-renewal',deviceId,f.endpoint,storageId,binding.recoveryPublicKey]);
    let at=Date.now(),timer,count=0;
    const renewal=desktopRenewal({binding,storage:ring.storage,now:()=>at,commit:async()=>{count++;},
        request:(route,{body})=>f.request(route,{body,headers:{'x-vcp-core-storage-id':storageId}})});
    await renewal.ensure();
    const original=global.setTimeout;
    const fake=t.mock.method(global,'setTimeout',(fn,delay,...args)=>{
        if (delay>2600000 && delay<=2700000) { timer={fn,delay};return original(()=>{},delay).unref(); }
        return original(fn,delay,...args);
    });
    renewal.arm();
    assert.ok(timer);
    at+=timer.delay;
    await timer.fn();
    assert.equal(count,2);
    renewal.stop();
    fake.mock.restore();
});
