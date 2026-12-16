'use strict';
const fs=require('node:fs'),net=require('node:net'),path=require('node:path'),https=require('node:https');
const {spawn,spawnSync}=require('node:child_process'),{once}=require('node:events');
const {setTimeout:pause}=require('node:timers/promises');
const {relay}=require('./relay.cjs');
process.umask(0o077);
const root=process.env.R11_ROOT,dir=process.env.R11_DESKTOP,port=process.env.R11_TLS_PORT||'19836';
if(!path.isAbsolute(root)||!path.isAbsolute(dir)||root.length>80)throw Error('Short isolated installation paths required');
try{require('./host/volumes.cjs').assertData(root);}
catch(error){console.error(error.message);process.exit(20);}
for(const p of [root,root+'/home',root+'/runtime',root+'/profile',root+'/tmp',root+'/logs']){
    fs.mkdirSync(p,{recursive:true,mode:0o700});
    const st=fs.lstatSync(p);
    if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)||fs.realpathSync(p)!==p)throw Error('Unsafe isolated directory');
}
const lock=fs.openSync(root+'/runtime/launcher.lock',fs.constants.O_CREAT|fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW,0o600);
const attempt=spawnSync('/usr/bin/flock',['-n','3'],{stdio:['ignore','ignore','ignore',lock]});
if(attempt.status===1){
    const c=net.connect(root+'/runtime/control.sock',()=>c.write('focus'));
    c.on('error',()=>process.exit(0)).on('data',()=>c.end());
    setTimeout(()=>c.destroy(),1000).unref();
    console.log('已请求打开持久版原窗口。');
    return;
}
if(attempt.status!==0)throw Error('Cannot lock isolated profile');
const log=fs.openSync(root+'/logs/launch.log','a',0o600);
function info(message){fs.writeSync(log,new Date().toISOString()+' '+message+'\n'); console.log(message)}
const env={R11_ROOT:root,R11_TLS_PORT:port,R11_HTTP_PORT:process.env.R11_HTTP_PORT||'19837',
    HOME:root+'/home',PATH:path.dirname(process.execPath)+':/usr/bin:/bin',LANG:'C.UTF-8',TMPDIR:root+'/tmp',
    XDG_RUNTIME_DIR:root+'/runtime',TZ:'Asia/Taipei'};
const qa=process.env.R11_TEST_PORT;
if(qa){
    if (!/^\d+$/.test(qa)||Number(qa)<1024||Number(qa)>65535)throw Error('Invalid QA port');
    env.R11_TEST_PORT=qa;
}
// A previously initialized instance must never fall through to new
// Core, TLS or workspace creation after a partial state restore.
const startupIssue=root+'/runtime/last-start-issue';
fs.rmSync(startupIssue,{force:true});
const exists=p=>!!fs.lstatSync(root+'/'+p,{throwIfNoEntry:false});
if(['host/isolated-binding.json','host/responsibility','profile/.vcp-core','profile/enrollment.fingerprint'].some(exists)){
    const incomplete=()=>{
        fs.writeFileSync(startupIssue,'original-data',{flag:'wx',mode:0o600});
        info('原实例资料缺失或不一致，不会建立替代库。请核对原数据盘及备份。');
        process.exit(23);
    };
    for(const name of ['host/core/core.sqlite','host/ca.pem','host/tls.key','workspace']){
        const p=root+'/'+name;
        const st=fs.lstatSync(p,{throwIfNoEntry:false});
        if(!st || fs.realpathSync(p)!==p || st.uid!==process.getuid() ||
            (name==='workspace'?!st.isDirectory():!st.isFile() || st.nlink!==1 || st.size===0)){
            incomplete();
        }
    }
    // CoreStore seeds a missing storage_id, which is correct only at first boot.
    let db;
    try{
        db=new (require('node:sqlite').DatabaseSync)(root+'/host/core/core.sqlite',{readOnly:true});
        const id=db.prepare("SELECT value FROM core_metadata WHERE key='storage_id'").get()?.value;
        if(typeof id!=='string'||!id)incomplete();
    }catch{incomplete()}finally{db?.close()}
}
const ui={...env,R11_DESKTOP:dir,DISPLAY:process.env.DISPLAY,XDG_CURRENT_DESKTOP:'GNOME',NO_AT_BRIDGE:'1',
    GIO_USE_VFS:'local',GTK_USE_PORTAL:'0'};
if(process.env.XAUTHORITY)ui.XAUTHORITY=process.env.XAUTHORITY;
const desktopEntry=['--',process.execPath,path.join(__dirname,'desktop.cjs')];
// Validate both the original device and the signer before starting the scheduler.
const probe=spawnSync('/usr/bin/dbus-run-session',[...desktopEntry,'--check-identity'],
    {cwd:root,env:ui,stdio:['ignore',log,log],timeout:35000});
if(probe.status===22)env.R3_SIGNING_BLOCKED='identity-mismatch';
else if(probe.status!==0){
    info('原隔离密钥环或设备资料不可用，已停派。请登录原账户，解锁并核对原密钥环后重开。');
    fs.writeFileSync(startupIssue,'locked',{flag:'wx',mode:0o600});
    process.exit(21);
}
const channel=relay({guest:true,...(qa&&process.env.R11_FIXTURE?{fixture:require(process.env.R11_FIXTURE)}:{})});
let host,desktop,ending=false,quitting=false;
function child(command,args,options){
    const proc=spawn(command,args,{cwd:root,env:options,stdio:command===process.execPath?['ignore',log,log,'ipc']:['pipe',log,log]});
    proc.done=once(proc,'exit');
    return proc;
}
function startHost(){
    host=child(process.execPath,[path.join(__dirname,'host/start.cjs')],{...env,
        R11_API_URL:'http://127.0.0.1:'+channel.server.address().port,R11_API_KEY:channel.token});
    host.done.then(()=>{if(!ending&&!qa){info('Core offline');stop()}}).catch(()=>stop());
    return host;
}
function ready(){
    return new Promise(resolve=>{
        if(!fs.existsSync(root+'/host/ca.pem'))return resolve(false);
        const req=https.get('https://127.0.0.1:'+port+'/mobile/api/connection',{ca:fs.readFileSync(root+'/host/ca.pem'),timeout:1500},res=>{res.resume();resolve(res.statusCode===200)});
        req.on('timeout',()=>req.destroy()).on('error',()=>resolve(false));
    });
}
async function waitHost(){
    for(let i=0;i<150&&host.exitCode===null&&!host.signalCode;i++){if(await ready())return;await pause(300)}
    throw Error('Isolated Core not ready');
}
const socket=root+'/runtime/control.sock';
const marker=root+'/profile/.keep-core';
let finish;
const stopped=new Promise(resolve=>{finish=resolve});
async function status(){
    const core=await ready();
    let health={authority:'unverified'};
    if(core&&host.connected){
        const id=require('node:crypto').randomUUID();
        health=await new Promise(resolve=>{
            const done=value=>{clearTimeout(timer);host.off('message',listener);resolve(value)};
            const listener=msg=>{if(msg?.id===id&&msg.kind==='r3:status-result')done(msg.health)};
            const timer=setTimeout(()=>done(health),1800);
            host.on('message',listener);
            host.send({kind:'r3:status',id},err=>{if(err)done(health)});
        });
    }
    return {core:core?'online':'offline',desktop:desktop?'open':'closed',background:core&&!desktop&&!ending,
        ...health,materials:root+'/host/responsibility/inbox',workspace:root+'/workspace'};
}
const control=net.createServer(c=>{
    c.on('error',()=>{});
    c.once('data',async data=>{
        try{
            const cmd=data.toString().trim();
            if(cmd==='stop'){c.end('stopping\n');stop();}
            else if(qa&&cmd==='offline'){host.kill('SIGTERM');await host.done;c.end('offline\n')}
            else if(qa&&cmd==='online'&&host.exitCode!==null){startHost();await waitHost();c.end('online\n')}
            else if(cmd==='focus'){if(!ending&&!quitting)open();c.end('running\n')}
            else c.end(JSON.stringify(await status())+'\n');
        }catch{c.end('unavailable\n')}
    });
});
function request(action){
    const file=root+'/profile/.launcher-request';
    fs.writeFileSync(file+'.tmp',action,{mode:0o600});
    fs.renameSync(file+'.tmp',file);
}
function stop(){
    if(ending||quitting)return;
    if(desktop){
        quitting=true;
        request('quit');
        setTimeout(()=>{quitting=false},4000).unref();
    }else{ending=true;finish()}
}
let lease;
async function stayInBackground(){
    const health=await status();
    if(desktop || ending)return;
    const remaining=health.backgroundUntil-Date.now();
    if(health.authority!=='enrolled' || !(remaining>0)){
        info('No verified background grant, closing this instance.');
        return stop();
    }
    info('Background explicitly selected, grant verified.');
    // Only bound this instance's lifetime. Core owns all work scheduling.
    lease=setTimeout(()=>stayInBackground().catch(()=>{if(!desktop)stop()}),Math.min(remaining,2147483647));
    lease.unref();
}
function open(){
    clearTimeout(lease);
    if(desktop)return request('focus');
    if(!running)return;
    fs.rmSync(marker,{force:true});
    fs.rmSync(root+'/profile/.launcher-request',{force:true});
    desktop=child('/usr/bin/dbus-run-session',desktopEntry,ui);
    desktop.done.then(([code])=>{
        info('Desktop exit '+code);
        desktop=null;
        if(code===0 && !quitting && !ending && fs.existsSync(marker) && fs.readFileSync(marker,'utf8')==='yes'){
            fs.unlinkSync(marker);
            stayInBackground().catch(()=>{if(!desktop)stop()});
        }else{
            if(code!==0)process.exitCode=1;
            finish();
        }
    }).catch(()=>{process.exitCode=1;finish()});
}
let running=false;
async function main(){
    fs.rmSync(socket,{force:true});
    control.listen(socket);
    // The signed endpoint is part of the grant. Do not rotate it on restart.
    channel.server.listen(Number(port)+3,'127.0.0.1');
    await once(channel.server,'listening');
    startHost();
    await waitHost();
    if(ending)return;
    info('Core ready. Opening unified desktop.');
    const {authority}=await status();
    if(!['enrolled','not-enrolled'].includes(authority)){
        ui.R3_SIGNING_BLOCKED=authority||'unverified';
        info('签署暂停 '+ui.R3_SIGNING_BLOCKED+'。请检查原盘、原锚及身份后完整重开。');
    }
    running=true;
    open();
    await stopped;
}
process.on('SIGTERM',stop).on('SIGINT',stop);
main().catch(e=>{info(e.message);process.exitCode=1}).finally(async()=>{
    ending=true;
    if(host&&host.exitCode===null&&!host.signalCode){host.kill('SIGTERM');await host.done}
    control.close();
    channel.server.close();channel.server.closeAllConnections();
    info('Isolated services closed.');
});
