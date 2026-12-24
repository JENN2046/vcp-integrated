'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {createInterface}=require('node:readline');

for(const exit of [0,7])test('isolated shutdown preserves Core exit '+exit, async t=>{
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'observer-drain-'));
    t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
    fs.writeFileSync(path.join(cwd,'server.js'),`
        const timer=setInterval(()=>{},30000);
        process.on('SIGTERM',()=>{clearInterval(timer);process.exitCode=${exit};});
        console.log('中间层服务器正在监听端口 '+process.env.PORT);
    `);
    fs.writeFileSync(path.join(cwd,'adminServer.js'),`
        setInterval(()=>{},30000);
        console.log('管理面板独立进程已启动，监听端口 '+(Number(process.env.PORT)+1));
    `);
    const proc=spawn(process.execPath,[require.resolve('../unified/host/services.cjs')],
        {cwd,env:{PORT:'20157'},stdio:['pipe','pipe','pipe','pipe']});
    const done=once(proc,'close');
    let log='',ready=false;
    proc.stderr.on('data',b=>log+=b);
    createInterface({input:proc.stdout}).on('line',line=>{
        if(line==='ready'){ready=true;proc.stdin.end();}
    });
    const [code,signal]=await done;
    assert.equal(ready,true,log);
    assert.equal(signal,null);
    assert.equal(code,exit,log);
    const rows=log.split('\n').filter(x=>x.startsWith('R3_SERVICE_EXIT ')).map(s=>JSON.parse(s.slice(16)));
    assert.equal(rows.length,2);
    assert.ok(rows.every(r=>r.stopping));
    assert.equal(rows.find(r=>r.file==='server.js').code,exit);
    assert.equal(rows.find(r=>r.file==='adminServer.js').signal,'SIGTERM');
});
