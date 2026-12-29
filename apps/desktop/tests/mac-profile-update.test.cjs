'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { desktopProfile } = require('../modules/bootstrap/mac-profile.cjs');
const { stage, parseDigest, sha256 } = require('../modules/bootstrap/mac-update.cjs');
const { promote } = require('../modules/bootstrap/mac-update-worker.cjs');

function fixture(t) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-mac-test-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const app = { isPackaged: true, commandLine: { hasSwitch: () => false },
        getPath: name => name === 'appData' ? home : path.join(home, 'old-user-data') };
    const profile = path.join(home, 'VCPChat', 'profile');
    const core = path.join(profile, '.vcp-core');
    const read = (env = {}) => desktopProfile({ app, env, platform: 'darwin' });
    return { home, app, core, profile, read };
}
const marker = { workspace: 'personal', remote: true, origin: 'https://example.invalid',
    storageId: 'b9c6a8f3-517f-4d62-a74a-8ed1e31f43f1' };
function bind(core) {
    fs.mkdirSync(core, { recursive: true });
    fs.writeFileSync(path.join(core, 'profile.json'), JSON.stringify(marker));
    fs.writeFileSync(path.join(core, 'device.json'), 'opaque-test-only');
}

test('Finder uses one established profile, without changing explicit, source, or non-Mac launches', t => {
    const { app, profile, core, read } = fixture(t);
    assert.equal(read(), undefined);
    assert.equal(fs.existsSync(profile), false);
    bind(core);
    assert.equal(read(), profile);
    assert.equal(read({ VCPCHAT_APP_DATA_DIR: ' /tmp/test-profile ' }), '/tmp/test-profile');
    assert.equal(desktopProfile({ app, env: {}, platform: 'linux' }), undefined);
    assert.equal(desktopProfile({ app, env: {}, platform: 'win32' }), undefined);
    app.commandLine.hasSwitch = () => true;
    assert.equal(read(), undefined);
    app.commandLine.hasSwitch = () => false;
    app.isPackaged = false;
    assert.equal(read(), undefined);
});

test('ambiguous profiles, missing devices, aliases and mismatched authorities cannot silently change identity', t => {
    const { app, core, read } = fixture(t);
    bind(core);
    for (const env of [{ VCPCHAT_CORE_REMOTE_ORIGIN: 'https://other.invalid' }, { VCPCHAT_CORE_PAIR_CODE: 'test' },
        { VCPCHAT_CORE_DEVICE_TOKEN: 'test' }, { VCPCHAT_LOCAL_CORE_WORKSPACE: 'other' }]) {
        assert.throws(() => read(env), { code: 'MAC_PROFILE_UNVERIFIED' });
    }
    const device = path.join(core, 'device.json');
    fs.unlinkSync(device);
    assert.throws(read, { code: 'MAC_PROFILE_UNVERIFIED' });
    fs.symlinkSync(path.join(core, 'profile.json'), device);
    assert.throws(read, { code: 'MAC_PROFILE_UNVERIFIED' });
    fs.unlinkSync(device);
    bind(core);
    fs.mkdirSync(path.join(app.getPath('userData'), '.vcp-core'), { recursive: true });
    assert.throws(read, { code: 'MAC_PROFILE_UNVERIFIED' });
});

test('a corrupt local archive never reaches ditto and does not alter the active installation', async t => {
    const { home } = fixture(t);
    const archive = path.join(home, 'test.zip');
    const installed = path.join(home, 'Current.app');
    fs.mkdirSync(installed);
    fs.writeFileSync(archive, 'pre-verified');
    const sum = await sha256(archive);
    assert.equal(parseDigest(sum + '  test.zip', 'test.zip'), sum);
    assert.throws(() => parseDigest(sum + '  wrong.zip', 'test.zip'));
    assert.throws(() => parseDigest((sum + '  test.zip\n').repeat(2), 'test.zip'));
    fs.appendFileSync(archive, 'corrupt');
    let called = false;
    await assert.rejects(stage({ installed, archive, digest: sum, unpack: () => { called = true; } }), /ZIP/);
    assert.equal(called, false);
    assert.deepEqual(fs.readdirSync(home).sort(), ['Current.app', 'test.zip']);
});

test('Mac upgrade runs the candidate once, restores the old program only after verified exit', async () => {
    const log = [];
    const plan = { installed: 'live', candidate: 'staged', next: 'B', current: 'A' };
    const ops = { vacant: () => true, swap: () => log.push('swap'),
        open: async (_, version) => { log.push(version); return { ok: true }; } };
    await promote(plan, ops);
    assert.deepEqual(log.splice(0), ['swap', 'B']);
    await assert.rejects(promote(plan, { ...ops, open: async (_, version) => {
        log.push(version); return version === 'A' ? { ok: true } : { ok: false, code: 'MAC_UPDATE_EXIT_BEFORE_READY' };
    }}), e => e.rollback.ok);
    assert.deepEqual(log.splice(0), ['swap', 'B', 'swap', 'A']);
    await assert.rejects(promote(plan, { ...ops, vacant: () => false }), /BUSY/);
    assert.deepEqual(log, []);
    await assert.rejects(promote(plan, { ...ops, open: async () => { throw new Error('unknown'); } }), /unknown/);
    assert.deepEqual(log, ['swap']);
});

test('quit-to-launch handoff rejects device loss, silent rebinding or credentials from the environment', t => {
    const { app, core, profile } = fixture(t);
    const { profileProof, resolveDesktopProfile } = require('../modules/bootstrap/mac-profile.cjs');
    bind(core);
    const env = { VCPCHAT_APP_DATA_DIR: profile, VCPCHAT_UPDATE_PROFILE_PROOF: profileProof(profile) };
    const read = () => resolveDesktopProfile({ app, env, platform: 'darwin' });
    assert.equal(read(), profile);
    env.VCPCHAT_CORE_PAIR_CODE = 'test';
    assert.throws(read, { code: 'MAC_PROFILE_UNVERIFIED' });
    delete env.VCPCHAT_CORE_PAIR_CODE;
    fs.writeFileSync(path.join(core, 'profile.json'), JSON.stringify({ ...marker, workspace: 'other' }));
    assert.throws(read, { code: 'MAC_PROFILE_UNVERIFIED' });
    fs.unlinkSync(path.join(core, 'profile.json'));
    fs.unlinkSync(path.join(core, 'device.json'));
    assert.throws(read, { code: 'MAC_PROFILE_UNVERIFIED' });
});

test('Mac update reports only live, matching keychain access and clears progress even on failure', t => {
    const {duringKeychainAccess,keychainTiming}=require('../modules/bootstrap/mac-profile.cjs');
    const {keychainPending}=require('../modules/bootstrap/mac-update-worker.cjs');
    const {home}=fixture(t);
    const id='mac-upgrade-test', build='1'.repeat(40);
    const env={VCPCHAT_BOOTSTRAP_OPERATION_ID:id,VCPCHAT_BUILD_ID:build,VCPCHAT_STATE_DIR:home,VCPCHAT_UPDATE_PROFILE_PROOF:'private'};
    const read=()=>{
        assert.equal(keychainPending(home,id,build),true);
        assert.equal(keychainPending(home,id,'other'),false);
        assert.equal(keychainPending(home,id+'2',build),false);
        const marker=JSON.parse(fs.readFileSync(path.join(home,'keychain-'+id+'.json')));
        assert.deepEqual(marker,{operationId:id,buildId:build,pid:process.pid});
        return 42;
    };
    assert.equal(duringKeychainAccess(read,env,'darwin'),42);
    assert.equal(keychainPending(home,id,build),false);
    const timing=keychainTiming(env);
    assert.deepEqual(Object.keys(timing),['keychainAccessMs','keychainAccessCount']);
    assert.equal(timing.keychainAccessCount,1);
    assert.ok(Number.isSafeInteger(timing.keychainAccessMs) && timing.keychainAccessMs>=0);
    assert.deepEqual(keychainTiming({...env,VCPCHAT_BOOTSTRAP_OPERATION_ID:'mac-upgrade-another'}),{});
    assert.throws(()=>duringKeychainAccess(()=>{read();throw Error('cancelled');},env,'darwin'),/cancelled/);
    assert.equal(keychainTiming(env).keychainAccessCount,2);
    assert.ok(keychainTiming(env).keychainAccessMs >= timing.keychainAccessMs);
    const next={...env,VCPCHAT_BOOTSTRAP_OPERATION_ID:'mac-upgrade-next'};
    duringKeychainAccess(()=>42,next,'darwin');
    assert.equal(keychainTiming(next).keychainAccessCount,1);
    assert.deepEqual(keychainTiming(env),{});
    assert.deepEqual(fs.readdirSync(home),[]);
    for(const platform of ['linux','win32'])duringKeychainAccess(()=>assert.deepEqual(fs.readdirSync(home),[]),env,platform);
});

test('Mac readiness reports live session and enrollment status without identifiers', async t=>{
    const {home,profile,core}=fixture(t);
    bind(core);
    const {profileProof}=require('../modules/bootstrap/mac-profile.cjs');
    const {checkStartup}=require('../modules/bootstrap/mac-update.cjs');
    const original=Object.getOwnPropertyDescriptor(process,'resourcesPath');
    const old=process.env.VCPCHAT_UPDATE_PROFILE_PROOF;
    t.after(()=>{
        if(original)Object.defineProperty(process,'resourcesPath',original);
        else delete process.resourcesPath;
        if(old===undefined)delete process.env.VCPCHAT_UPDATE_PROFILE_PROOF;
        else process.env.VCPCHAT_UPDATE_PROFILE_PROOF=old;
    });
    Object.defineProperty(process,'resourcesPath',{configurable:true,value:home});
    fs.writeFileSync(path.join(home,'vcp-runtime-closure.json'),JSON.stringify({buildId:'fixture'}));
    process.env.VCPCHAT_UPDATE_PROFILE_PROOF=profileProof(profile);
    const check=(session,signer)=>checkStartup({profile,buildId:'fixture',nativeSyncLifecycle:{ready:Promise.resolve({
        getSessionStatus:async()=>session,dailySigner:()=>signer
    })}});
    const session={authenticated:true,read:true};
    assert.deepEqual(await check(session,{fingerprint:'private',deviceId:'private'}),{pairedCore:'authenticated',dailySigner:'enrolled'});
    assert.deepEqual(await check(session,null),{pairedCore:'authenticated'});
    assert.deepEqual(await check(session,{revokeOnly:true}),{pairedCore:'authenticated',dailySigner:'revoke-only'});
    await assert.rejects(check({authenticated:false},{}),/尚未恢复认证/);
});

test('Mac menu and installed worker pin both signed versions across normal quit', async ()=>{
    const {verifyUpdatePair}=require('../modules/bootstrap/mac-update.cjs');
    const plan={installed:'live',candidate:'staged',expectedId:'daily',current:'A',next:'B'};
    const verify=async (dir,id,arch)=>{
        assert.equal(id,'daily');
        assert.equal(arch,process.arch);
        return dir==='live'?'A':'B';
    };
    assert.deepEqual(await verifyUpdatePair(plan,verify),{current:'A',next:'B'});
    await assert.rejects(verifyUpdatePair({...plan,current:'C'},verify),/Build changed/);
    await assert.rejects(verifyUpdatePair({...plan,next:'C'},verify),/Build changed/);
    await assert.rejects(verifyUpdatePair(plan,async ()=>'A'),/已经/);
});

test('Mac update catches a renamed bundle with a missing Electron helper before quit', t => {
    const {checkElectronHelper} = require('../modules/bootstrap/mac-update.cjs');
    const {home} = fixture(t);
    function install(name) {
        const helper = name + ' Helper';
        const dir = path.join(home, 'Frameworks', helper + '.app', 'Contents', 'MacOS');
        fs.mkdirSync(dir, {recursive:true});
        fs.writeFileSync(path.join(dir, helper), '', {mode:0o755});
    }
    install('Original');
    checkElectronHelper(home, 'Original');
    assert.throws(() => checkElectronHelper(home, 'Renamed'), /Electron Helper/);
    install('Electron');
    checkElectronHelper(home, 'Renamed');
});
