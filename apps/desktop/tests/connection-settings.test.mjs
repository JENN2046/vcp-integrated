import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import nativeRoutes from '../modules/utils/vcpServerRoutes.js';
import { applySchemaSurface, schemaSurfaceSections } from '../modules/settings/schema-surface.js';
import { collectSettings } from '../modules/settings/value-semantics.js';
import { configureConnectionSettings, deriveWebSocketAddress, openConnectionSettingsIfUnconfigured } from '../modules/settings/connection-settings.js';
import { claimSaveCoordinator } from '../modules/ui-system/settings/save-coordinator.js';
import { mountSettingsAutosave, teardownLegacyAutosave } from '../modules/ui-system/settings/autosave.js';

const settle = async () => { for (let i=0;i<8;i++) await new Promise(resolve=>setImmediate(resolve)); };
async function fixture(t, options = {}) {
    const dom = new JSDOM('<!doctype html><html><body><form id="globalSettingsForm"><div id="section-server-connection"></div><div id="section-advanced-features"></div></form></body></html>', {url:'https://fixture.invalid'});
    const previous = {};
    for (const key of ['window','document','CustomEvent','HTMLElement','MutationObserver','localStorage']) {
        previous[key] = globalThis[key]; globalThis[key] = dom.window[key];
    }
    const calls = {configure:[],save:[],apply:0,order:[]};
    let settings = {vcpServerUrl:'',vcpLogUrl:'',enableDistributedServer:false,enableVcpNotifications:false,__vcpSettingsRevision:'r1',...options.settings};
    let core = options.core || {configured:false,origin:null,workspace:null,authenticated:false,read:false,config:false,error:null};
    let native = options.native || {success:true,needsApply:false,keyConfigured:Boolean(settings.vcpLogKey),
        notification:{enabled:settings.enableVcpNotifications!==false,configured:false,connected:false,state:'unconfigured'},
        distributed:{enabled:settings.enableDistributedServer!==false,configured:false,connected:false,state:'unconfigured'}};
    const owner = {get:()=>({...settings}),replace:value=>{settings={...settings,...value};}};
    const api = {
        async getNativeSyncDesktopStatus(){return {success:true,mode:'integrated',connection:{...core}};},
        async configureCoreConnection(payload){
            calls.configure.push({...payload});
            if (options.configure) return options.configure(payload,core);
            core={configured:true,origin:payload.origin,workspace:'personal',authenticated:true,read:true,config:true,error:null};
            return {success:true,connection:{...core},restartRequired:false};
        },
        async getNativeConnectionStatus(){return structuredClone(native);},
        async loadSettings(){return {...settings};},
        async saveSettings(payload){
            calls.save.push(structuredClone(payload));calls.order.push('save');
            if(options.save) return options.save(payload);
            const patch=payload.__vcpSettingsPatch || Object.fromEntries(payload.__vcpSettingsOps.map(op=>[op.path[0],op.value]));
            settings={...settings,...patch,__vcpSettingsRevision:'r2'};
            return {success:true,status:'success',currentRevision:'r2'};
        },
        async applyNativeConnections(){
            calls.apply++;calls.order.push('apply');
            if(options.apply)return options.apply();
            native={success:true,applied:true,restartRequired:false,needsApply:false,keyConfigured:Boolean(settings.vcpLogKey),
                notification:{enabled:settings.enableVcpNotifications,connected:settings.enableVcpNotifications,state:settings.enableVcpNotifications?'open':'disabled'},
                distributed:{enabled:settings.enableDistributedServer,connected:settings.enableDistributedServer,state:settings.enableDistributedServer?'open':'disabled'}};
            return native;
        },
    };
    dom.window.chatAPI=api;
    dom.window.vcpServerRoutes=nativeRoutes;
    configureConnectionSettings({windowRef:dom.window,settings:owner});
    const form=dom.window.document.querySelector('form'), coordinator=claimSaveCoordinator(form);
    applySchemaSurface(form,dom.window.document);
    await settle();
    t.after(async()=>{
        teardownLegacyAutosave();
        await coordinator.dispose();
        dom.window.close();
        for(const [key,value] of Object.entries(previous)) {
            if(value===undefined)delete globalThis[key];else globalThis[key]=value;
        }
    });
    return {dom,doc:dom.window.document,form,calls,api,owner,get:id=>dom.window.document.getElementById(id),
        input(id,value){const n=this.get(id);if(n.type==='checkbox')n.checked=value;else n.value=value;n.dispatchEvent(new dom.window.Event(n.type==='checkbox'?'change':'input',{bubbles:true}));},
        async click(id){this.get(id).click();await settle();}};
}

test('existing server page hosts Core and native cards, with one distributed switch and no required legacy URL',async t=>{
    const f=await fixture(t);
    for(const id of ['coreConnectionCardBody','vcpConnectionCardBody','coreServerUrl','corePairCode','coreConnectionStatus','nativeConnectionApply','nativeNotificationStatus','nativeToolsStatus'])assert(f.get(id),id);
    assert.equal(f.doc.querySelectorAll('#enableDistributedServer').length,1);
    assert.equal(f.get('enableDistributedServer').closest('#section-server-connection')!==null,true);
    assert.equal(f.get('vcpServerUrl').required,false);
    assert.equal(f.get('corePairCode').type,'password');
    assert.equal(f.get('vcpLogKey').type,'password');
    assert.equal(f.get('nativeConnectionAdvanced').open,false);
    for(const id of ['coreConnectionConnect','nativeConnectionApply']) {
        assert(f.get(id).classList.contains('vcp-uiux-button'));
        assert(f.get(id).classList.contains('primary'));
        assert(!f.get(id).classList.contains('sidebar-button'));
        assert.equal(f.get(id).style.width,'auto');
    }
    for(const id of ['coreConnectionRefresh','nativeConnectionRefresh']) assert(f.get(id).classList.contains('outline'));
});

test('Core pairing uses existing configure capability only and never saves or retains the code',async t=>{
    const f=await fixture(t);
    f.input('coreServerUrl','https://core.example.invalid');f.input('corePairCode','synthetic-one-time-code');
    await f.click('coreConnectionConnect');
    assert.deepEqual(f.calls.configure,[{origin:'https://core.example.invalid',pairCode:'synthetic-one-time-code'}]);
    assert.equal(f.calls.save.length,0);assert.equal(f.calls.apply,0);
    assert.equal(f.get('corePairCode').value,'');
    assert.match(f.get('coreConnectionStatus').textContent,/已连接/);
    assert.match(f.get('coreConnectionPermissions').textContent,/修改会话配置/);
    await f.click('coreConnectionConnect');
    assert.equal(f.calls.configure.at(-1).pairCode,'');
});

test('different-server rejection preserves original binding and is visible without a false connected result',async t=>{
    const core={configured:true,origin:'https://old.example.invalid',workspace:'personal',authenticated:true,read:true,config:false};
    const f=await fixture(t,{core,configure:async(_payload,connection)=>({success:false,error:'CORE_CONNECTION_SEPARATE_PROFILE_REQUIRED',connection})});
    f.input('coreServerUrl','https://new.example.invalid');f.input('corePairCode','synthetic-code');
    await f.click('coreConnectionConnect');
    assert.equal(f.get('coreConnectionControls').dataset.connectionState,'error');
    assert.match(f.get('coreConnectionStatus').textContent,/原连接已保留/);
    assert.match(f.get('coreConnectionStatus').textContent,/old\.example\.invalid/);
    assert.equal(f.get('corePairCode').value,'');
    assert.equal(f.calls.save.length,0);
});

test('typing connection fields does not enter ordinary autosave or apply transports',async t=>{
    const f=await fixture(t);
    let submissions=0;f.form.addEventListener('submit',e=>{e.preventDefault();submissions++;});
    mountSettingsAutosave(f.form,f.form);
    f.input('coreServerUrl','https://core.example.invalid');
    f.input('corePairCode','synthetic-code');f.input('vcpLogKey','synthetic-ws-key');f.input('enableDistributedServer',true);
    await new Promise(resolve=>setTimeout(resolve,700));
    assert.equal(submissions,0);assert.equal(f.calls.save.length,0);assert.equal(f.calls.apply,0);
    const payload=collectSettings(schemaSurfaceSections(),{doc:f.doc,currentSettings:{},settingsManager:{completeVcpUrl:x=>x},
        normalizeChatPresentationMode:()=> 'bubble',getAppearance:()=>({normalize:x=>x})});
    for(const key of ['coreServerUrl','corePairCode','vcpLogKey','vcpLogUrl','vcpServerUrl','vcpApiKey','enableDistributedServer','enableVcpNotifications'])assert(!Object.hasOwn(payload,key),key);
});

test('native explicit apply derives same-origin WS and saves before applying without clearing unrelated settings',async t=>{
    const f=await fixture(t,{core:{configured:true,origin:'https://core.example.invalid',authenticated:true,read:true,config:true},
        settings:{userName:'Synthetic user'}});
    f.input('enableVcpNotifications',true);f.input('enableDistributedServer',true);f.input('vcpLogKey','synthetic-ws-key');
    await f.click('nativeConnectionApply');
    assert.deepEqual(f.calls.order,['save','apply']);
    const patch=Object.fromEntries(f.calls.save[0].__vcpSettingsOps.map(op=>[op.path[0],op.value]));
    assert.equal(patch.vcpLogUrl,'wss://core.example.invalid');
    assert.equal(patch.vcpLogKey,'synthetic-ws-key');
    assert.equal(patch.enableVcpNotifications,true);assert.equal(patch.enableDistributedServer,true);
    assert.equal(f.owner.get().userName,'Synthetic user');
    assert.equal(f.get('vcpLogKey').value,'');
    assert.match(f.get('nativeNotificationStatus').textContent,/已连接/);
    assert.match(f.get('nativeToolsStatus').textContent,/已连接/);
});

test('existing WS Key is never filled into the input and empty input preserves it',async t=>{
    const f=await fixture(t,{settings:{vcpLogUrl:'wss://native.example.invalid',vcpLogKey:'synthetic-existing-key',enableVcpNotifications:true}});
    assert.equal(f.get('vcpLogKey').value,'');
    assert.match(f.get('vcpLogKey').placeholder,/已配置/);
    await f.click('nativeConnectionApply');
    const patch=Object.fromEntries(f.calls.save[0].__vcpSettingsOps.map(op=>[op.path[0],op.value]));
    assert(!Object.hasOwn(patch,'vcpLogKey'));
    assert.equal(f.owner.get().vcpLogKey,'synthetic-existing-key');
    assert.equal(f.get('nativeWsUseSameServer').checked,false);
});

test('failed save cannot apply and busy apply remains visibly pending instead of reporting success',async t=>{
    const f=await fixture(t,{settings:{vcpLogUrl:'wss://native.example.invalid',vcpLogKey:'synthetic-existing-key',enableDistributedServer:true},
        save:async()=>({success:false,code:'SETTINGS_CONFLICT',status:'conflict'})});
    await f.click('nativeConnectionApply');
    assert.equal(f.calls.apply,0);assert.match(f.get('nativeConnectionStatus').textContent,/重新应用/);
    f.api.saveSettings=async()=>({success:true,currentRevision:'r2'});
    f.api.applyNativeConnections=async()=>({success:false,applied:false,code:'NATIVE_CONNECTIONS_BUSY',needsApply:true,restartRequired:false,
        notification:{state:'disabled',enabled:false,connected:false},
        distributed:{state:'pending_apply',enabled:true,connected:false,needsApply:true,activeConnected:true}});
    await f.click('nativeConnectionApply');
    assert.match(f.get('nativeConnectionStatus').textContent,/本机工具正在运行/);
    assert.match(f.get('nativeToolsStatus').textContent,/旧连接仍在运行/);
    assert.equal(f.get('nativeConnectionControls').dataset.connectionState,'pending_apply');
});

test('first-run connection page opens only for an unconfigured client and only once per window',async t=>{
    const f=await fixture(t);let opened=0;
    assert.equal(await openConnectionSettingsIfUnconfigured({windowRef:f.dom.window,open:()=>opened++}),true);
    assert.equal(await openConnectionSettingsIfUnconfigured({windowRef:f.dom.window,open:()=>opened++}),false);
    assert.equal(opened,1);
});

test('configured Core and existing native clients are not interrupted by first-run hint',async t=>{
    const f=await fixture(t,{core:{configured:true,origin:'https://core.example.invalid',authenticated:false,read:false,config:false}});
    assert.equal(await openConnectionSettingsIfUnconfigured({windowRef:f.dom.window,open:()=>assert.fail('unexpected hint')}),false);
    f.api.getNativeSyncDesktopStatus=async()=>({success:true,connection:{configured:false}});
    f.owner.replace({vcpServerUrl:'http://native.example.invalid'});
    assert.equal(await openConnectionSettingsIfUnconfigured({windowRef:f.dom.window,open:()=>assert.fail('unexpected hint')}),false);
});

test('same-origin address derivation preserves scheme and port without copying credentials',()=>{
    assert.equal(deriveWebSocketAddress('https://core.example.invalid:18443'),'wss://core.example.invalid:18443');
    assert.equal(deriveWebSocketAddress('http://127.0.0.1:18445/v1/chat/completions'),'ws://127.0.0.1:18445');
    assert.throws(()=>deriveWebSocketAddress('https://synthetic:password@core.example.invalid'),/INVALID_CONNECTION_URL/);
});


test('undefined distributed setting stays disabled even with a saved native Key',async t=>{
    const f=await fixture(t,{settings:{vcpLogUrl:'wss://native.example.invalid',vcpLogKey:'synthetic-existing-key',enableDistributedServer:undefined,enableVcpNotifications:true}});
    assert.equal(f.get('enableDistributedServer').checked,false);
    await f.click('nativeConnectionApply');
    const patch=Object.fromEntries(f.calls.save[0].__vcpSettingsOps.map(op=>[op.path[0],op.value]));
    assert.equal(patch.enableDistributedServer,false);
});

test('revoked device and expired pairing code show recovery instructions and never false success',async t=>{
    const core={configured:true,origin:'https://core.example.invalid',authenticated:false,read:false,config:false,error:'PAIR_REQUIRED'};
    const f=await fixture(t,{core,configure:async(_payload,connection)=>({success:false,error:'INVALID_PAIRING',connection})});
    assert.match(f.get('coreConnectionStatus').textContent,/被撤销/);
    f.input('corePairCode','synthetic-expired-code');
    await f.click('coreConnectionConnect');
    assert.match(f.get('coreConnectionStatus').textContent,/已过期/);
    assert.equal(f.get('coreConnectionControls').dataset.connectionState,'error');
    assert.equal(f.get('corePairCode').value,'');
});

test('apply transport exception remains explicitly saved without exposing the error payload',async t=>{
    const f=await fixture(t,{settings:{vcpLogUrl:'wss://native.example.invalid',vcpLogKey:'synthetic-existing-key'},
        apply:async()=>{throw Error('synthetic-internal-error');}});
    await f.click('nativeConnectionApply');
    assert.equal(f.calls.save.length,1);
    assert.match(f.get('nativeConnectionStatus').textContent,/已保存，但连接应用失败/);
    assert.doesNotMatch(f.get('nativeConnectionStatus').textContent,/synthetic-internal-error/);
});


test('saved native switches remain visible as enabled even when the Key is missing',async t=>{
    const f=await fixture(t,{settings:{enableDistributedServer:true,enableVcpNotifications:true,vcpLogUrl:'wss://native.example.invalid'}});
    assert.equal(f.get('enableDistributedServer').checked,true);
    assert.equal(f.get('enableVcpNotifications').checked,true);
    await f.click('nativeConnectionApply');
    assert.equal(f.calls.save.length,0);
    assert.match(f.get('nativeConnectionStatus').textContent,/WebSocket Key/);
});


test('native explicit save keeps legacy root, API-path and bare-host address compatibility',async t=>{
    const f=await fixture(t);
    const origin='http://127.0.0.1:5890';
    for(const input of [origin,origin+'/',origin+'/v1',origin+'/v1/chat/completions',origin+'/v1/chatvcp/completions/?old=1#old',' 127.0.0.1:5890 ']){
        f.input('vcpServerUrl',input);
        assert.match(f.get('nativeConnectionAddress').textContent,/ws:\/\/127\.0\.0\.1:5890/);
        await f.click('nativeConnectionApply');
        const patch=Object.fromEntries(f.calls.save.at(-1).__vcpSettingsOps.map(op=>[op.path[0],op.value]));
        assert.equal(patch.vcpServerUrl,origin,input);
        assert.equal(patch.vcpLogUrl,'ws://127.0.0.1:5890',input);
        assert.equal(nativeRoutes.vcpChatUrl(patch.vcpServerUrl),origin+'/v1/chat/completions');
        assert.equal(nativeRoutes.vcpChatUrl(patch.vcpServerUrl,true),origin+'/v1/chatvcp/completions');
    }
    assert.equal(f.calls.save.length,6);
});
