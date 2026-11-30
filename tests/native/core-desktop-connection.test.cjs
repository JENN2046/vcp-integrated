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
    return { setAvailable: value => { available = value; } };
}

function desktop(t, root) {
    const url = pathToFileURL(path.join(CHAT, 'main.html')).href;
    const frame = { url };
    const contents = { mainFrame: frame, isDestroyed: () => false, getType: () => 'window', getURL: () => url };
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
        agentConfigManager:{
            readAgentConfig:id=>read('agent',id),writeAgentConfig:(id,value)=>write('agent',id,value),
            updateAgentConfig:async(id,change)=>write('agent',id,change(await read('agent',id)))
        },
        groupChat:{getAgentGroupConfig:id=>read('group',id)},fileManager:{}
    });
    t.after(async()=>{await lifecycle.close();await queue.dispose();});
    const status = handlers.get('native-sync:desktop-status');
    const configure = handlers.get('native-sync:configure-core-connection');
    return {root,event,handlers,lifecycle,queue,status:(sender=event)=>status(sender),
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
        configured:false,origin:null,workspace:null,authenticated:false,read:false,config:false,error:null
    });
    assert.equal((await client.configure({origin:f.endpoint,pairCode:''})).error,'CORE_REMOTE_PAIR_REQUIRED');
    await assert.rejects(fs.stat(path.join(client.root,'.vcp-core/profile.json')),{code:'ENOENT'});
    const pairCode=code();
    ring.setAvailable(false);
    assert.equal((await client.configure({origin:f.endpoint,pairCode})).error,'CORE_REMOTE_KEYRING_REQUIRED');
    assert.equal(f.core.store.db.prepare('SELECT count(*) n FROM mobile_sessions').get().n,0);
    ring.setAvailable(true);
    const result=await client.configure({origin:f.endpoint+'/',pairCode});
    assert.deepEqual(result,{success:true,restartRequired:false,connection:{
        configured:true,origin:f.endpoint,workspace:'personal',authenticated:true,read:true,config:true,error:null
    }});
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

test('same-origin pairing recovers revoked credentials and reopens only the native observation stream',async t=>{
    const {f,code,files,counts}=await fixture(t);
    const topic=await f.define({});
    const before=counts(),client=desktop(t,path.join(f.root,'recover'));
    assert.equal((await client.configure({origin:f.endpoint,pairCode:code()})).success,true);
    const runtime=client.lifecycle.getRuntime();
    await runtime.coreSingle.status(topic.descriptor);
    const oldObserver=runtime.coreSingle.observer;
    assert(oldObserver);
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
