'use strict';
const test=process.platform==='win32'?require('node:test').skip:require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {layout,inspect,prepare,prepareUpdate,unregister}=require('../modules/services/browserShare/registration.cjs');
function setup(t){
    const home=fs.realpathSync(fs.mkdtempSync(path.join(process.platform==='darwin'?'/private/tmp':require('node:os').tmpdir(),'vcp-')));
    t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
    const params={home,profile:home+'/p',daily:true,resources:home+'/Contents/Resources'};
    const l=layout(params);
    for(const target of [l.chrome,l.registry,l.file,l.root,l.source]){
        assert(target.startsWith(home+path.sep),'fixture must stay below its private root');
    }
    fs.mkdirSync(l.registry,{recursive:true,mode:0o700});
    fs.mkdirSync(path.dirname(l.source),{recursive:true});
    fs.writeFileSync(l.source,'synthetic binary');
    fs.writeFileSync(l.registry+'/other.json','other');
    fs.mkdirSync(l.chrome+'/Default',{mode:0o700});
    fs.writeFileSync(l.chrome+'/Default/placeholder','same');
    return {l,params};
}
test('host registration is opt-in, specific, repeatable and reversible in an existing Chrome directory',t=>{
    const {l,params}=setup(t);
    assert.equal(inspect(l).installed,false);
    prepare(l);
    const before=fs.lstatSync(l.file).ino;
    prepare(l);
    assert.equal(before,fs.lstatSync(l.file).ino);
    assert.deepEqual(JSON.parse(fs.readFileSync(l.file)).allowed_origins,[l.origin]);
    assert.equal(inspect(l).registered,true);
    assert.throws(()=>inspect(layout({...params,profile:params.profile+'-other'})),/CONFLICT/);
    assert.throws(()=>unregister(layout({...params,profile:params.profile+'-other'})),/CONFLICT/);
    assert.equal(inspect(l).registered,true);
    unregister(l);unregister(l);
    assert.equal(inspect(l).registered,false);
    prepare(l);assert.equal(inspect(l).registered,true);
    assert.equal(fs.readFileSync(l.registry+'/other.json','utf8'),'other');
    assert.equal(fs.readFileSync(l.chrome+'/Default/placeholder','utf8'),'same');
});
test('a new packaged helper can replace an inactive owned bundle while preserving the extension identity',t=>{
    const {l}=setup(t);
    prepare(l);
    const prior=fs.readFileSync(l.file);
    fs.writeFileSync(l.source,'v2');
    assert.equal(inspect(l).update,true);
    fs.writeFileSync(l.root+'/share.sock','occupied');
    assert.throws(()=>prepare(l),/BUSY/);
    fs.unlinkSync(l.root+'/share.sock');
    prepare(l);
    assert.equal(inspect(l).update,false);
    assert.deepEqual(fs.readFileSync(l.file),prior);
    assert.equal(fs.readFileSync(l.root+'/vcp-browser-host','utf8'),'v2');
    fs.appendFileSync(l.extension+'/share.js','changed');
    assert.throws(()=>prepare(l),/CONFLICT/);
});
test('unrelated registration, symlinks and occupied extension folders are left untouched',t=>{
    const {l}=setup(t);
    fs.writeFileSync(l.file,'foreign',{mode:0o600});
    assert.throws(()=>prepare(l),/CONFLICT/);
    assert.throws(()=>unregister(l),/CONFLICT/);
    assert.equal(fs.readFileSync(l.file,'utf8'),'foreign');
    fs.unlinkSync(l.file);
    fs.symlinkSync(l.registry+'/other.json',l.file);
    assert.throws(()=>prepare(l),/CONFLICT/);assert.throws(()=>unregister(l),/CONFLICT/);
    fs.unlinkSync(l.file);
    fs.mkdirSync(l.root,{recursive:true,mode:0o700});
    assert.throws(()=>prepare(l),/CONFLICT/);
    assert.equal(fs.existsSync(l.file),false);
});
test('an explicit test profile cannot touch the normal Chrome registration',t=>{
    const {l,params}=setup(t);
    const lab=layout({...params,daily:false});
    assert.notEqual(l.root,lab.root);assert.notEqual(l.file,lab.file);
    assert.throws(()=>prepare(lab));
    assert(!fs.existsSync(l.file));
});

test('layout uses the supplied configuration root only for a daily Linux profile',
    {skip:process.platform!=='linux'},t=>{
    const {l,params}=setup(t);
    const env={XDG_CONFIG_HOME:path.join(params.home,'synthetic-xdg')};
    assert.equal(l.chrome,path.join(params.home,'.config/google-chrome'));
    assert.equal(layout({...params,env}).chrome,path.join(env.XDG_CONFIG_HOME,'google-chrome'));
    assert(layout({...params,env,daily:false}).chrome.startsWith(params.profile+'/'));
});

test('update recovers a refused socket but never displaces the live desktop',async t=>{
    const {l}=setup(t);
    const desktop=require.resolve('../modules/services/browserShare/desktop.cjs');
    prepare(l);
    const live=await require(desktop).start({directory:l.root});
    try{
        fs.writeFileSync(l.source,'second build');
        await assert.rejects(prepareUpdate(l),/BUSY/);
        assert.equal(fs.readFileSync(l.root+'/vcp-browser-host','utf8'),'synthetic binary');
    }finally{live.close();}
    const code="require(process.argv[1]).start({directory:process.argv[2]}).then(()=>process.exit(0))";
    require('node:child_process').execFileSync(process.execPath,['-e',code,desktop,l.root]);
    assert.ok(fs.statSync(l.root+'/share.sock').isSocket());
    await prepareUpdate(l);
    assert.equal(inspect(l).update,false);
    assert.equal(fs.existsSync(l.root+'/share.sock'),false);
});

test('disable stops the transport even if the registration disappears or changes',async t=>{
    const {params}=setup(t);
    const previous=process.resourcesPath;
    process.resourcesPath=params.resources;
    t.after(()=>{if(previous===undefined)delete process.resourcesPath;else process.resourcesPath=previous;});
    const l=layout({...params,daily:false});
    fs.mkdirSync(l.registry,{recursive:true,mode:0o700});
    prepare(l);
    const app=new (require('node:events').EventEmitter)();
    app.getPath=()=>params.home;
    const service=require('../modules/services/browserShare/registration.cjs').controller({
        app,profile:params.profile,daily:false,stopping:()=>false,getAccess:()=>null
    });
    t.after(()=>app.emit('will-quit'));
    for(const conflict of [false,true]){
        if(!fs.existsSync(l.file))prepare(l);
        await service.start();
        const key=path.join(l.root,'channel.key');
        assert.ok(fs.existsSync(key));
        if(!conflict)fs.unlinkSync(l.file);
        let stopped=false;
        await service.manage({dialog:{async showMessageBox(options){
            if(options.buttons){
                assert.equal(options.buttons[2],'停用并移除本机注册');
                if(conflict)fs.writeFileSync(l.file,'foreign');
                return {response:2};
            }
            stopped=!fs.existsSync(key);
            if(conflict)assert.match(options.message,/未能移除/);
        }}});
        assert(stopped);
        if(conflict)assert.equal(fs.readFileSync(l.file,'utf8'),'foreign');
    }
});
test('cloud and daily users can keep independent Chrome host registrations',t=>{
    const {l,params}=setup(t);
    prepare(l);
    const before=fs.readFileSync(l.file);
    const cloud=layout({...params,profile:params.profile+'-cloud',daily:false,macCloud:true});
    assert.equal(cloud.registry,l.registry);
    assert.notEqual(cloud.name,l.name);
    assert.notEqual(cloud.origin,l.origin);
    prepare(cloud);
    assert.equal(inspect(cloud).update,false);
    assert.equal(inspect(l).update,false);
    assert.deepEqual(JSON.parse(fs.readFileSync(cloud.file)).allowed_origins,[cloud.origin]);
    assert.ok(fs.readFileSync(cloud.extension+'/share.js','utf8').includes("connectNative('"+cloud.name+"')"));
    unregister(cloud);
    assert.deepEqual(fs.readFileSync(l.file),before);
    assert.equal(inspect(l).registered,true);
});
