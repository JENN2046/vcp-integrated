'use strict';
const fs=require('node:fs'),net=require('node:net'),path=require('node:path'),https=require('node:https');
const {spawn,spawnSync}=require('node:child_process'),{once}=require('node:events');
const {setTimeout:pause}=require('node:timers/promises');
const {relay}=require('./relay.cjs');
process.umask(0o077);
const root=process.env.R11_ROOT,dir=process.env.R11_DESKTOP,port=process.env.R11_TLS_PORT||'19646';
if(!path.isAbsolute(root)||!path.isAbsolute(dir)||root.length>80)throw Error('Short isolated installation paths required');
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
    console.log('R3 统一 已在启动或运行。');
    return;
}
if(attempt.status!==0)throw Error('Cannot lock isolated profile');
const log=fs.openSync(root+'/logs/launch.log','a',0o600);
function info(message){fs.writeSync(log,new Date().toISOString()+' '+message+'\n'); console.log(message)}
const env={R11_ROOT:root,R11_TLS_PORT:port,R11_HTTP_PORT:process.env.R11_HTTP_PORT||'19647',
    HOME:root+'/home',PATH:path.dirname(process.execPath)+':/usr/bin:/bin',LANG:'C.UTF-8',TMPDIR:root+'/tmp',
    XDG_RUNTIME_DIR:root+'/runtime',TZ:'Asia/Taipei'};
const qa=process.env.R11_TEST_PORT;
if(qa){
    if (!/^\d+$/.test(qa)||Number(qa)<1024||Number(qa)>65535)throw Error('Invalid QA port');
    env.R11_TEST_PORT=qa;
}
const channel=relay(qa&&process.env.R11_FIXTURE?{fixture:require(process.env.R11_FIXTURE)}:{});
let host,desktop,ending=false,quitting=false;
function child(command,args,options){
    const proc=spawn(command,args,{cwd:root,env:options,stdio:['ignore',log,log]});
    proc.done=once(proc,'exit');
    return proc;
}
function startHost(){
    host=child(process.execPath,[path.join(__dirname,'host/start.cjs')],{...env,
        R11_API_URL:'http://127.0.0.1:'+channel.server.address().port,R11_API_KEY:channel.token});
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
const control=net.createServer(c=>{
    c.on('error',()=>{});
    c.once('data',async data=>{
        const cmd=data.toString().trim();
        if(cmd==='stop'){c.end('stopping\n');stop();}
        else if(qa&&cmd==='offline'){host.kill('SIGTERM');await host.done;c.end('offline\n')}
        else if(qa&&cmd==='online'&&host.exitCode!==null){try{startHost();await waitHost();c.end('online\n')}catch{c.end('error\n')}}
        else if(cmd==='focus'){if(!ending&&!quitting)request('focus');c.end('running\n')}
        else c.end('running\n');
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
        // Let the application decide whether a guarded quit is safe.
        request('quit');
        setTimeout(()=>{quitting=false},4000).unref();
    }else ending=true;
}
async function main(){
    fs.rmSync(socket,{force:true});
    fs.rmSync(root+'/profile/.launcher-request',{force:true});
    control.listen(socket);
    channel.server.listen(0,'127.0.0.1');
    await once(channel.server,'listening');
    startHost();
    await waitHost();
    if(ending)return;
    info('Core ready. Opening isolated desktop.');
    const ui={...env,R11_DESKTOP:dir,DISPLAY:process.env.DISPLAY,XDG_CURRENT_DESKTOP:'GNOME',NO_AT_BRIDGE:'1'};
    if(process.env.XAUTHORITY)ui.XAUTHORITY=process.env.XAUTHORITY;
    if(qa)ui.R11_TEST_PORT=qa;
    desktop=child('/usr/bin/dbus-run-session',['--',process.execPath,path.join(__dirname,'desktop.cjs')],ui);
    const [code]=await desktop.done;
    info('Desktop exit '+code);
    if(code!==0)process.exitCode=1;
}
process.on('SIGTERM',stop).on('SIGINT',stop);
main().catch(e=>{info(e.message);process.exitCode=1}).finally(async()=>{
    ending=true;
    if(host&&host.exitCode===null&&!host.signalCode){host.kill('SIGTERM');await host.done}
    control.close();
    channel.server.close();channel.server.closeAllConnections();
    info('Isolated services closed.');
});
