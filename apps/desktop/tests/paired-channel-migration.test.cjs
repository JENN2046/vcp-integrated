'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {restorePairedChannels}=require('../modules/services/restorePairedChannels.cjs');
const core={authenticated:true,deviceId:'fixture',version:1,origin:'https://core.invalid',
    openSocket(){throw Error('should not connect')},distributed:true,notifications:true};
const saved={nativeWsAuthMode:'legacy',vcpLogKey:'',vcpLogUrl:'wss://core.invalid',enableDistributedServer:true,enableVcpNotifications:true};
test('only stale direct settings migrate, once, through the settings manager',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'paired-upgrade-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const Manager=require('../modules/utils/appSettingsManager.js');
    const file=path.join(dir,'settings.json');
    await fs.writeFile(file,JSON.stringify(saved),{mode:0o600});
    const manager=new Manager(file);
    assert.equal(await restorePairedChannels(manager,async()=>core),true);
    assert.equal(JSON.parse(await fs.readFile(file)).nativeWsAuthMode,'core');
    assert.equal(await restorePairedChannels(manager,async()=>core),false);
});
test('no cross-host fallback, missing opt-in, live key or permission expansion',async t=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'paired-guard-'));
    t.after(()=>fs.rm(dir,{recursive:true,force:true}));
    const settingsPath=path.join(dir,'settings.json');
    for(const [patch,access] of [[{vcpLogKey:'fixture'}],[{vcpLogUrl:'wss://other.invalid'}],
        [{vcpLogUrl:'wss://core.invalid/log'}],[{enableDistributedServer:undefined}],
        [{enableDistributedServer:false,enableVcpNotifications:false}],[{},{distributed:false}],
        [{},{notifications:false}],[{},{authenticated:false}]]){
        const settings={...saved,...patch};
        await fs.writeFile(settingsPath,JSON.stringify(settings));
        const manager={settingsPath,readSettings:async()=>settings,updateSettings(){assert.fail()}};
        assert.equal(await restorePairedChannels(manager,async()=>({...core,...access})),false);
    }
});
