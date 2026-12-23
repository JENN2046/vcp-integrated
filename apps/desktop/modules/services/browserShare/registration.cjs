'use strict';

// Per-user opt-in. No browser preference edits, no environment inherited from
// a terminal, and no dependency on a development Node installation.
const fs = require('node:fs');
const path = require('node:path');
const {createHash,randomUUID} = require('node:crypto');

const defaultName = 'com.vcp.desktop.read';
const windows=process.platform==='win32';
const linux=process.platform==='linux';
const executable = 'vcp-browser-host'+(windows?'.exe':'');
const hostCommand=(l,...args)=>require('node:child_process').execFileSync(l.source,args,{
    windowsHide:true,encoding:'utf8',timeout:5000,stdio:['ignore','pipe','pipe']
}).trim();
const registryAction=(l,action)=>hostCommand(l,action,l.name,l.file);
const extensionFiles = ['manifest.json','popup.html','popup.js','share.js'];
const sha = data => createHash('sha256').update(data).digest('hex');
const encode = data => JSON.stringify(data,null,2)+'\n';
const stat = p => fs.lstatSync(p,{throwIfNoEntry:false});
const check = (ok,code='BROWSER_SHARE_CONFLICT') => { if(!ok)throw Error(code); };
const regular = file => {
    const s=stat(file);
    check(s?.isFile() && s.nlink===1 && (windows || (s.uid===process.getuid() && !(s.mode & 0o077))) && s.size<8*1024*1024);
    return fs.readFileSync(file);
};
function directory(p,privateDir=false){
    const s=stat(p);
    check(s?.isDirectory() && fs.realpathSync(p)===p && (windows || (s.uid===process.getuid() && !(s.mode & (privateDir?0o077:0o022)))));
}
function make(p){
    if(!stat(p))fs.mkdirSync(p,{mode:0o700});
    directory(p);
}
function layout({home,profile,daily,resources,env={},macCloud=false}){
    // Each Mac cloud profile owns a separate native host and unpacked extension ID.
    const suffix=macCloud ? sha(profile).slice(0,12) : '';
    const name=suffix ? defaultName+'.cloud_'+suffix : defaultName;
    // Explicit test profiles always receive a separate synthetic home.
    const base=daily||macCloud?(windows?env.LOCALAPPDATA:home):path.join(profile,'BrowserShareLab');
    check(path.isAbsolute(base));
    const parent=windows ? path.join(base,'VCPChat-Extensions') :
        linux ? path.join(base,'.local','vcpchat') : path.join(base,'Applications','VCPChat-Extensions');
    const root=path.join(parent,suffix?'SinglePage-Cloud-'+suffix:'SinglePage');
    const chrome=windows ? base : linux ? path.join(daily && env.XDG_CONFIG_HOME || path.join(base,'.config'),'google-chrome') :
        path.join(base,'Library','Application Support','Google','Chrome');
    const registry=windows ? parent : path.join(chrome,'NativeMessagingHosts');
    const extension=path.join(root,'extension');
    // Chromium hashes native FilePath bytes (UTF-16LE on Windows).
    const id=sha(Buffer.from(extension,windows?'utf16le':'utf8')).slice(0,32)
        .replace(/./g,c=>'abcdefghijklmnop'[parseInt(c,16)]);
    const origin='chrome-extension://'+id+'/';
    const file=path.join(registry,name+'.json');
    const source=process.platform==='darwin' ? path.join(resources,'..','Helpers',executable) :
        path.join(resources,executable);
    const registration=encode({name,description:'VCPChat single page sharing',type:'stdio',
        path:path.join(root,executable),allowed_origins:[origin]});
    return {name,base,parent,root,chrome,registry,file,extension,origin,source,registration,profile:sha(profile)};
}
function materials(l){
    const items={[executable]:fs.readFileSync(l.source)};
    for(const f of extensionFiles)items['extension/'+f]=fs.readFileSync(path.join(__dirname,'extension',f));
    if(l.name!==defaultName){
        const script='extension/share.js', manifest='extension/manifest.json';
        const source=items[script].toString();
        check(source.split(defaultName).length===2);
        items[script]=Buffer.from(source.replace(defaultName,l.name));
        items[manifest]=encode({...JSON.parse(items[manifest]),name:'VCPChat Cloud · 单页分享'});
    }
    return items;
}
function checkProfile(l){
    const record=JSON.parse(regular(path.join(l.root,'host.json')));
    check(record.format===1 && record.origin===l.origin && record.profile===l.profile);
    return record;
}
function inspect(l){
    const registered=!!stat(l.file);
    if(windows && (registered || stat(l.root)))check((registryAction(l,'status')==='owned')===registered);
    if(registered){
        directory(l.chrome);directory(l.registry);
        check(regular(l.file).toString()===l.registration);
    }
    if(!stat(l.root)){
        check(!registered);
        return {registered:false,installed:false};
    }
    directory(l.parent);directory(l.root,true);directory(l.extension,true);
    if(windows)hostCommand(l,'inspect',l.root);
    const record=checkProfile(l);
    const items=materials(l);
    let update=false;
    for(const [file,bytes] of Object.entries(items)){
        const digest=sha(regular(path.join(l.root,file)));
        check(digest===record.hashes[file]);
        if(digest!==sha(bytes))update=true;
    }
    check(fs.readdirSync(l.extension).every(f=>extensionFiles.includes(f)||f==='_metadata'));
    check(fs.readdirSync(l.root).every(f=>[executable,'host.json','extension','share.sock','channel.key'].includes(f)));
    return {registered,installed:true,update};
}
function prepare(l){
    directory(l.base);
    directory(l.chrome);
    const prior=inspect(l);
    if(prior.registered&&!prior.update)return;
    check(windows||Buffer.byteLength(path.join(l.root,'share.sock'))<=100,'BROWSER_PATH_TOO_LONG');
    if(!windows)make(path.dirname(l.parent));
    make(l.parent);make(l.registry);
    const version=randomUUID();
    const stage=path.join(l.parent,'.staging-'+version);
    const backup=path.join(l.parent,'.previous-'+version);
    let staged=false,swapped=false,saved=false;
    try{
        if(!prior.installed||prior.update){
            if(prior.installed)check(!stat(path.join(l.root,'share.sock')),'BROWSER_SHARE_BUSY');
            const hashes={};
            if(windows)hostCommand(l,'secure',stage);
            else fs.mkdirSync(stage,{mode:0o700});
            staged=true;
            fs.mkdirSync(path.join(stage,'extension'),{mode:0o700});
            for(const [file,bytes] of Object.entries(materials(l))){
                hashes[file]=sha(bytes);
                fs.writeFileSync(path.join(stage,file),bytes,{flag:'wx',mode:file===executable?0o700:0o600});
            }
            fs.writeFileSync(path.join(stage,'host.json'),encode({format:1,origin:l.origin,profile:l.profile,hashes}),{mode:0o600,flag:'wx'});
            if(prior.installed){fs.renameSync(l.root,backup); saved=true;}
            check(!stat(l.root));
            fs.renameSync(stage,l.root);swapped=true;staged=false;
        }
        if(!prior.registered){
            // Publish a complete file with no-replace semantics.
            const tmp=path.join(l.registry,'.vcp-'+version);
            fs.writeFileSync(tmp,l.registration,{flag:'wx',mode:0o600});
            try{
                fs.linkSync(tmp,l.file);
                if(windows){
                    try{check(registryAction(l,'register')==='created');}
                    catch(error){fs.unlinkSync(l.file);throw error;}
                }
            }finally{fs.unlinkSync(tmp);}
        }
    }catch(e){
        if(swapped)fs.renameSync(l.root,stage);
        if(saved)fs.renameSync(backup,l.root);
        if(staged||swapped)fs.rmSync(stage,{recursive:true,force:true});
        throw e;
    }
}
function unregister(l){
    if(!stat(l.file))return;
    if(stat(l.root)){directory(l.root,true);checkProfile(l);}
    directory(l.chrome);directory(l.registry);
    check(regular(l.file).toString()===l.registration);
    if(windows)check(registryAction(l,'unregister')==='owned');
    fs.unlinkSync(l.file);
}
async function prepareUpdate(l) {
    const prior=inspect(l);
    if(prior.update && !windows){
        await require('./desktop.cjs').releaseStale(path.join(l.root,'share.sock'));
    }
    // Recheck the directory and ownership after the asynchronous socket probe.
    prepare(l);
}
function controller({app,profile,daily,macCloud=false,getAccess,stopping}){
    const l=layout({home:app.getPath('home'),profile,daily,macCloud,env:process.env,resources:process.resourcesPath});
    let host,closing=false,busy=false;
    function stop(disabled=false){const h=host;host=null;h?.close({disabled});}
    app.once('will-quit',()=>{closing=true;stop();});
    async function start(){
        if(host||closing||stopping())return;
        if(!stat(l.file))return;
        const info=inspect(l);
        if(!info.registered||info.update)return;
        fs.accessSync(path.join(l.root,executable),fs.constants.X_OK);
        const next=await require('./desktop.cjs').start({directory:l.root,getAccess});
        if(closing||stopping())next.close();else host=next;
    }
    async function disable(dialog){
        stop(true);
        try{unregister(l);}
        catch{
            await dialog.showMessageBox({type:'warning',message:'本机连接已停止，未能移除登记',
                detail:'登记文件发生冲突或无法修改。请检查本机组件，重启前先在 Chrome 停用「VCP Chrome Control · 单页分享」。'});
            return;
        }
        await dialog.showMessageBox({message:'本机连接已停用',detail:'如需移除扩展，请在 Chrome 扩展管理页移除「VCP Chrome Control · 单页分享」。'});
    }
    async function manage({dialog,shell}){
        if(busy||closing||stopping())return;
        busy=true;
        try{
            let info;
            try{info=inspect(l);}catch(error){
                // A conflict must never prevent stopping our own live transport.
                if(!host){
                    if(!stat(l.file))throw error;
                    if(stat(l.root)){directory(l.root,true);checkProfile(l);}
                    directory(l.chrome);directory(l.registry);
                    if(regular(l.file).toString()!==l.registration)throw error;
                }
                const choice=await dialog.showMessageBox({type:'warning',buttons:['取消','停用并移除本机注册'],
                    defaultId:0,cancelId:0,message:'单页分享文件缺失或已更改',
                    detail:'可以停用本机连接。不会覆盖现有文件或改变其他 Chrome 扩展。'});
                if(choice.response===1)await disable(dialog);
                return;
            }
            let device='桌面尚未连接 Core';
            let access=await Promise.resolve().then(getAccess).catch(()=>null);
            if(host?.status()==='blocked' && access?.browserRead && access.refresh){
                try{await access.refresh();access=await getAccess();}catch{access=null;}
            }
            if(access?.authenticated&&access.deviceId){
                device='本机设备指纹 '+sha(access.deviceId).slice(0,16)+' · '+(access.browserRead?'已获单页读取权限':'待管理员授权');
            }
            const status={ready:'Chrome 已连接',waiting:'等待 Chrome 连接',offline:'正在重新连接 Core',
                blocked:'浏览器未获授权',unavailable:'Core 暂不可用',connecting:'Chrome 正在连接'}[host?.status()];
            if(status)device+='\n'+status;
            const enable=!info.registered||info.update||!host;
            const buttons=['取消',enable?(info.update?'更新本机组件':'启用单页分享'):'显示扩展目录'];
            if(host||info.registered)buttons.push('停用并移除本机注册');
            const {response}=await dialog.showMessageBox({
                type:'info',buttons,defaultId:0,cancelId:0,title:'Chrome 单页分享',
                message:device,detail:'仅连接本机 Chrome。每次先在本机预览，再由你确认分享。停用会断开本机连接并保留扩展文件，不改变 Core 的设备权限。'
            });
            if(!response||closing||stopping())return;
            if(response===2){await disable(dialog);return;}
            if(enable){
                await prepareUpdate(l);
                try{await start();}catch(e){if(!info.registered)unregister(l);throw e;}
            }
            if(!host||closing||stopping())return;
            shell.showItemInFolder(l.extension);
            if(enable)await dialog.showMessageBox({message:'请在 Chrome 中完成确认',
                detail:'打开 chrome://extensions，加载所选的 extension 文件夹。已加载时请重新加载。核对名称和权限后，点击「通过 VCPChat 连接」。\n\n'+l.extension});
        }finally{busy=false;}
    }
    return {start,manage};
}
module.exports={layout,inspect,prepare,prepareUpdate,unregister,controller};
