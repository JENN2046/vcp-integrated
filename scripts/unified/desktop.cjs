'use strict';
// Runs inside the candidate's private D-Bus session. Its keyring and device
// enrollment are new for this profile and survive a normal app restart.
const fs=require('node:fs'),path=require('node:path');
const {spawn,execFileSync}=require('node:child_process');
const {randomBytes}=require('node:crypto');
const {R11_ROOT:root,R11_TLS_PORT:port,R11_DESKTOP:dir}=process.env;
process.umask(0o077);
const profile=path.join(root,'profile');
const seed=path.join(root,'home','keyring-unlock');
if(!fs.existsSync(seed))fs.writeFileSync(seed,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600});
execFileSync('/usr/bin/gnome-keyring-daemon',['--unlock','--components=secrets'],{input:fs.readFileSync(seed),stdio:['pipe','ignore','inherit']});
const settings=path.join(profile,'settings.json'), workspace=path.join(root,'workspace');
if (!fs.existsSync(settings)) fs.writeFileSync(settings,JSON.stringify({
    userName:'Jenn',nativeWsAuthMode:'core',enableDistributedServer:true,enableVcpNotifications:true,
    enableVcpToolInjection:true,enableContextCompaction:false,assistantEnabled:false,
    workspaces:[{id:'unified3',alias:'统一工作区',path:workspace,enabled:true}],activeWorkspaceId:'unified3'
},null,2),{flag:'wx',mode:0o600});
const defaults=path.join(profile,'VCPDistributedServer/plugin-state');
if (!fs.existsSync(path.join(profile,'.unified-initialized'))) {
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
    fs.writeFileSync(path.join(profile,'.unified-initialized'),'2',{flag:'wx'});
}
const env={...process.env,VCPCHAT_REPAIR11:'1',VCPCHAT_R3_ISOLATED:'1',VCPCHAT_R3_ENROLLMENT_FILE:profile+'/enrollment.fingerprint',VCPCHAT_APP_DATA_DIR:profile,VCPCHAT_CORE_REMOTE_ORIGIN:'https://127.0.0.1:'+port,
    NODE_EXTRA_CA_CERTS:root+'/host/ca.pem',VCPCHAT_LOCAL_CORE_WORKSPACE:'unified3',VCP_LAUNCHER_PROTOCOL:'1',
    ALLOWED_DIRECTORIES:workspace,DEFAULT_DOWNLOAD_DIR:workspace,LOUDNESS_DB_PATH:profile+'/loudness_cache.db'};
if(!fs.existsSync(profile+'/.vcp-core/device.json')&&!fs.existsSync(profile+'/.vcp-core/profile.json')){
    const raw=execFileSync(process.execPath,[path.join(__dirname,'host/device.cjs'),'pair','desktop','--notifications','--approve-tools','--distributed'],{encoding:'utf8'});
    env.VCPCHAT_CORE_PAIR_CODE=JSON.parse(raw).pairingCode;
}
const args=['--class=VCP-Unified-R3','--password-store=gnome-libsecret','--disable-background-networking','--ozone-platform=x11','--disable-gpu'];
if(require('./host/settings.cjs').qa)args.push('--remote-debugging-port='+Number(process.env.R11_TEST_PORT));
const app=spawn(dir+'/vcp-unified-r3',args,{env,cwd:profile,stdio:'inherit'});
process.on('SIGTERM',()=>app.kill('SIGTERM'));
process.on('SIGINT',()=>app.kill('SIGTERM'));
// An inherited pipe follows the launcher even through dbus-run-session.
process.stdin.once('end',()=>app.kill('SIGTERM')).resume();
app.on('exit',code=>{process.stdin.destroy();process.exitCode=code??1;});
