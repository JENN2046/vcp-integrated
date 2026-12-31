'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {configureBuildAbout} = require('../modules/bootstrap/build-about.cjs');

async function fixture(t) {
    const resourcesPath = await fs.mkdtemp(path.join(os.tmpdir(), 'about-'));
    t.after(() => fs.rm(resourcesPath, {recursive:true, force:true}));
    const manifest = {schemaVersion:1, platform:'darwin', arch:'arm64', appVersion:'1.0.0', buildId:'a'.repeat(40)};
    const calls = [];
    const app = {isPackaged:true, getVersion:()=> '1.0.0', setAboutPanelOptions:options => calls.push(options)};
    const runtime = {resourcesPath, platform:'darwin', arch:'arm64', env:{VCPCHAT_BUILD_ID:'b'.repeat(40)}};
    const write = value => fs.writeFile(path.join(resourcesPath,'vcp-runtime-closure.json'),
        typeof value === 'string' ? value : JSON.stringify({...manifest,...value}));
    return {app, runtime, calls, write};
}

test('same app version, distinct native Mac build fields, no environment override', async t => {
    const {app,runtime,calls,write} = await fixture(t);
    for (const digit of ['a','c']) {
        await write({buildId:digit.repeat(40)});
        await configureBuildAbout(app,runtime);
    }
    assert.deepEqual(calls,[{version:'aaaaaaaaaaaa'},{version:'cccccccccccc'}]);
});

test('other packaged platforms retain the version and show a short ID', async t => {
    const {app,runtime,calls,write} = await fixture(t);
    for (const platform of ['win32','linux']) {
        await write({platform});
        await configureBuildAbout(app,{...runtime,platform});
    }
    assert.deepEqual(calls,Array(2).fill({applicationVersion:'1.0.0 · aaaaaaaaaaaa'}));
});

test('missing, malformed, mismatched or development builds preserve native defaults', async t => {
    const {app,runtime,calls,write} = await fixture(t);
    await configureBuildAbout(app,runtime);
    for (const value of ['{','null',{schemaVersion:2},{platform:'linux'},{arch:'x64'},
        {appVersion:'2.0.0'},{buildId:'not-an-id'},{buildId:['a'.repeat(40)]}]) {
        await write(value);
        await configureBuildAbout(app,runtime);
    }
    await write({});
    await configureBuildAbout({...app,isPackaged:false},runtime);
    await configureBuildAbout({...app,setAboutPanelOptions(){throw Error('unsupported')}},runtime);
    assert.deepEqual(calls,[]);
});

test('tool registration reports the installed About revision and drops it if unknown',async t=>{
    const {app,runtime,write,calls}=await fixture(t);
    const source=await fs.readFile(path.join(__dirname,'../VCPDistributedServer/VCPDistributedServer.js'),'utf8');
    const method=source.slice(source.indexOf('    registerTools() {'),source.indexOf('    async reportIPAddress('));
    const manager={getAllPluginManifests:()=>[{name:'Fixture'}],getServiceModule:()=>null};
    const register=Function('pluginManager','return ({'+method+'}).registerTools')(manager);
    const frames=[];
    for (const id of ['a'.repeat(40),'c'.repeat(40),'invalid']) {
        await write({buildId:id});
        const buildId=await configureBuildAbout(app,runtime);
        const owner={buildId,sendMessage:frame=>frames.push(frame.data.capabilities.buildId)};
        register.call(owner);
        register.call(owner);
    }
    assert.deepEqual(frames,[calls[0].version,calls[0].version,calls[1].version,calls[1].version,undefined,undefined]);
});
