'use strict';
// Runs inside the candidate's private D-Bus session. Its keyring and device
// enrollment are new for this profile and survive a normal app restart.
const fs=require('node:fs'),path=require('node:path');
const {spawn,spawnSync,execFileSync}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {R11_ROOT:root,R11_TLS_PORT:port,R11_DESKTOP:dir}=process.env;
process.umask(0o077);
const profile=path.join(root,'profile'),workspace=path.join(root,'workspace');
const env={...process.env,VCPCHAT_REPAIR11:'1',VCPCHAT_R3_ISOLATED:'1',VCPCHAT_R3_ENROLLMENT_FILE:profile+'/enrollment.fingerprint',VCPCHAT_APP_DATA_DIR:profile,VCPCHAT_CORE_REMOTE_ORIGIN:'https://127.0.0.1:'+port,
    NODE_EXTRA_CA_CERTS:root+'/host/ca.pem',VCPCHAT_LOCAL_CORE_WORKSPACE:'cold3',VCP_LAUNCHER_PROTOCOL:'1',
    ALLOWED_DIRECTORIES:workspace,DEFAULT_DOWNLOAD_DIR:workspace,LOUDNESS_DB_PATH:profile+'/loudness_cache.db'};
const args=['--class=VCP-Cold-R3','--password-store=gnome-libsecret','--disable-background-networking','--ozone-platform=x11','--disable-gpu'];
const exists=file=>Boolean(fs.lstatSync(file,{throwIfNoEntry:false}));
const device=profile+'/.vcp-core/device.json', marker=profile+'/.vcp-core/profile.json';
const signed=exists(profile+'/enrollment.fingerprint')||exists(root+'/host/responsibility');
const paired=exists(device)||exists(marker);
function privateEntry(file, directory=false) {
    const st=fs.lstatSync(file);
    if (!(directory ? st.isDirectory() : st.isFile() && st.nlink===1 && st.size>0) ||
        st.mode&0o077 || st.uid!==process.getuid() || fs.realpathSync(file)!==file)
        throw Error('UNSAFE_KEYRING');
}
const collection=['call','--session','--dest','org.freedesktop.secrets',
    '--object-path','/org/freedesktop/secrets/collection/login','--method','org.freedesktop.DBus.Properties.Get',
    'org.freedesktop.Secret.Collection'];
const query={encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore']};
function inspectOriginalRing() {
    // --unlock can create login_1.keyring alongside a corrupt login.keyring.
    // Ask a separate, locked Secret Service to parse the original first.
    const runtime=root+'/runtime/i';
    fs.mkdirSync(runtime,{recursive:true,mode:0o700});
    privateEntry(runtime,true);
    const items=execFileSync('/usr/bin/dbus-run-session',['--','/bin/sh','-ec',
        '/usr/bin/gnome-keyring-daemon --start --components=secrets >/dev/null; exec /usr/bin/gdbus "$@"',
        'inspect',...collection,'Items'],{...query,env:{...process.env,XDG_RUNTIME_DIR:runtime}});
    if((paired || signed) && !items.includes('/org/freedesktop/secrets/collection/login/'))
        throw Error('EMPTY_KEYRING');
}
function unlock() {
    const home=root+'/home',seed=home+'/keyring-unlock',ring=home+'/.local/share/keyrings/login.keyring';
    if(process.env.HOME!==home || process.env.XDG_RUNTIME_DIR!==root+'/runtime' || !process.env.DBUS_SESSION_BUS_ADDRESS)
        throw Error('PRIVATE_SESSION_REQUIRED');
    privateEntry(home,true);
    if(!exists(seed) && !exists(ring) && !paired && !signed && !exists(profile+'/.cold3-initialized') &&
        !exists(profile+'/.vcp-human-client')) {
        fs.writeFileSync(seed,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600,flush:true});
    } else {
        privateEntry(ring);
        inspectOriginalRing();
    }
    privateEntry(seed);
    const input=fs.readFileSync(seed);
    if(input.length!==64 || !/^[a-f0-9]{64}$/.test(input.toString()))throw Error('INVALID_SEED');
    execFileSync('/usr/bin/gnome-keyring-daemon',['--unlock','--components=secrets'],{input,stdio:['pipe','ignore','ignore'],timeout:8000});
    // A wrong password also exits zero. Inspect the actual login collection.
    const locked=execFileSync('/usr/bin/gdbus',[...collection,'Locked'],query);
    if(locked.trim()!=='(<false>,)')throw Error('LOCKED');
    privateEntry(ring);
}
try {
    if ((paired || signed) && !(exists(device) && exists(marker))) throw Error('ORIGINAL_DEVICE_REQUIRED');
    unlock();
} catch {
    console.error('原隔离密钥环或设备资料不可用。请恢复原资料并解锁后重开。');
    process.exit(21);
}
if(process.argv[2]==='--check-identity'){
    const check=spawnSync(dir+'/vcp-cold-r3',args,{env:{...env,VCPCHAT_R3_CHECK_IDENTITY:'1'},
        cwd:profile,stdio:'ignore',timeout:20000,killSignal:'SIGKILL'});
    process.exit(check.status===0?0:check.status===22?22:21);
}
const settings=path.join(profile,'settings.json');
if (!fs.existsSync(settings)) fs.writeFileSync(settings,JSON.stringify({
    userName:'Jenn',nativeWsAuthMode:'core',enableDistributedServer:true,enableVcpNotifications:true,
    enableVcpToolInjection:true,enableContextCompaction:false,assistantEnabled:false,
    workspaces:[{id:'cold3',alias:'持久隔离工作区',path:workspace,enabled:true}],activeWorkspaceId:'cold3'
},null,2),{flag:'wx',mode:0o600});
const defaults=path.join(profile,'VCPDistributedServer/plugin-state');
if (!fs.existsSync(path.join(profile,'.cold3-initialized'))) {
    fs.mkdirSync(defaults,{recursive:true,mode:0o700});
    const plugins=path.join(dir,'resources/app.asar.unpacked/VCPDistributedServer/Plugin');
    for(const folder of fs.readdirSync(plugins)){
        const manifest=path.join(plugins,folder,'plugin-manifest.json');
        const file=path.join(defaults,folder+'.json');
        if(fs.existsSync(file) || (!fs.existsSync(manifest)&&folder!=='FileOperator'))continue;
        // FileOperator's disabled manifest is inside ASAR. Only its code is unpacked.
        const name=folder==='FileOperator'?folder:JSON.parse(fs.readFileSync(manifest,'utf8')).name;
        fs.writeFileSync(file,JSON.stringify({name,enabled:folder==='FileOperator'}),{flag:'wx'});
    }
    fs.writeFileSync(path.join(profile,'.cold3-initialized'),'2',{flag:'wx'});
}
if(!paired){
    const raw=execFileSync(process.execPath,[path.join(__dirname,'host/device.cjs'),'pair','desktop','--notifications','--approve-tools','--distributed'],{encoding:'utf8'});
    env.VCPCHAT_CORE_PAIR_CODE=JSON.parse(raw).pairingCode;
}
if(require('./host/settings.cjs').qa)args.push('--remote-debugging-port='+Number(process.env.R11_TEST_PORT));
const app=spawn(dir+'/vcp-cold-r3',args,{env,cwd:profile,stdio:'inherit'});
process.on('SIGTERM',()=>app.kill('SIGTERM'));
process.on('SIGINT',()=>app.kill('SIGTERM'));
// An inherited pipe follows the launcher even through dbus-run-session.
process.stdin.once('end',()=>app.kill('SIGTERM')).resume();
app.on('exit',code=>{process.stdin.destroy();process.exitCode=code??1;});
