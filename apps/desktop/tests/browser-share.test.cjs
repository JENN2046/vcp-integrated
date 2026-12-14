'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

const CHAT=path.resolve(__dirname,'..');
const src = path.join(CHAT,'modules/services/browserShare');
const {start} = require(src+'/desktop.cjs');

const origin = 'chrome-extension://'+'a'.repeat(32)+'/';
function config(t) {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'bridge-')));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    fs.writeFileSync(dir+'/host.json',JSON.stringify({origin}));
    for(const file of ['host.cjs','frames.cjs'])fs.copyFileSync(src+'/'+file,dir+'/'+file);
    return dir;
}

test('optional share host recovers only private abandoned files and does not disturb a live listener',
    {skip:process.platform==='win32'},async t=>{
    const directory=config(t);
    const missing=start({directory:directory+'/missing'});
    assert.ok(missing instanceof Promise);
    await assert.rejects(missing,{code:'ENOENT'});
    const socket=directory+'/share.sock',key=directory+'/channel.key';
    const child=spawnSync(process.execPath,['-e',
        "require(process.argv[1]).start({directory:process.argv[2]}).then(()=>process.exit(0))",src+'/desktop.cjs',directory],
        {stdio:'ignore',timeout:5000});
    assert.equal(child.status,0);
    assert.ok(fs.existsSync(key));
    const host=await start({directory});
    try{
        const before=[socket,key].map(file=>fs.statSync(file).ino);
        await assert.rejects(start({directory}),/BUSY/);
        assert.deepEqual([socket,key].map(file=>fs.statSync(file).ino),before);
    }finally{host.close();}
    assert.ok(!fs.existsSync(socket)&&!fs.existsSync(key));
    fs.writeFileSync(socket,'not a socket');
    await assert.rejects(start({directory}),/UNSAFE/);
    assert.equal(fs.readFileSync(socket,'utf8'),'not a socket');
    fs.unlinkSync(socket);
    fs.symlinkSync(directory+'/host.json',key);
    await assert.rejects(start({directory}),/UNSAFE/);
    assert.ok(fs.lstatSync(key).isSymbolicLink());
});

test('reject and disconnect preempt a pending status poll, stale responses cannot restore the UI',async()=>{
    const vm=require('node:vm');
    for(const [button,action] of [['deny','deny'],['connect','disconnect']]){
        const elements={},sent=[];
        const el=id=>elements[id]??={};
        let poll,finish;
        const online={state:'online',id:'req1',preview:'test-only'};
        const chrome={runtime:{sendMessage(m){
            sent.push(m);
            if(sent.length===1)return Promise.resolve(online);
            if(sent.length===2)return new Promise(r=>{finish=r;});
            return Promise.resolve({state:action==='disconnect'?'off':'online'});
        }}};
        vm.runInNewContext(fs.readFileSync(path.join(src,'extension/popup.js'),'utf8'),
            {chrome,document:{getElementById:el},setInterval(fn){poll=fn;}});
        await new Promise(resolve=>setImmediate(resolve));
        const slow=poll();
        await el(button).onclick();
        assert.equal(sent.at(-1).action,action);
        assert.equal(sent.at(-1).id,'req1');
        finish(online);await slow;
        assert.equal(el('request').hidden,true);
        assert.equal(el('preview').textContent,'');
        if(action==='disconnect')assert.equal(el('state').textContent,'未连接');
    }
});
