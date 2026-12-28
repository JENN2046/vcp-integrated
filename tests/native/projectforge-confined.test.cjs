'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const forge=path.join(process.env.VCP_TEST_SERVER||path.resolve(__dirname,'../../apps/server'),'Plugin/ProjectForge');
const host=require(forge+'/isolationHost.cjs');
test('project snapshot: actual Node tests, no host reads, writes, network, process or environment inheritance',{
    skip:!host.useLandlock(),timeout:45000
},async t=>{
    const parent=fs.mkdtempSync(path.join(os.tmpdir(),'p1-check-')),dir=path.join(parent,'src');
    t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
    fs.mkdirSync(dir);
    fs.writeFileSync(parent+'/outside','synthetic');
    const file=dir+'/sum.test.cjs',input=dir+'/sum.cjs';
    fs.writeFileSync(input,'module.exports=(a,b)=>a+b');
    const version=()=>({files:fs.readdirSync(dir).map(name=>({name,sha256:require('node:crypto').createHash('sha256').update(fs.readFileSync(dir+'/'+name)).digest('hex')}))});
    const run=()=>require(forge+'/tests.cjs')(dir,version(),new AbortController().signal,()=>{});
    assert.equal((await run()).executed,false);
    const body=`
        const a=require('node:assert/strict'),fs=require('node:fs');
        require('node:test')('isolation',async()=>{
            a.equal(process.env.HOME,undefined);
            a.throws(()=>fs.readFileSync(${JSON.stringify(parent+'/outside')}));
            a.throws(()=>fs.writeFileSync('./sum.cjs','changed'));
            a.throws(()=>require('node:child_process').execFileSync(process.execPath,['-v']));
            const socket=require('node:net').connect(12345,'127.0.0.1');
            await a.rejects(require('node:events').once(socket,'connect'),{code:'EPERM'});
            a.equal(require('./sum.cjs')(3,4),EXPECTED);
        });`;
    for(const expected of [7,8]){
        fs.writeFileSync(file,body.replace('EXPECTED',String(expected)));
        const r=await run();
        assert.equal(r.executed,true,JSON.stringify(r));
        assert.equal(r.exit,expected===7?0:1,r.output);
        assert.equal(r.reportedPass,expected===7,r.output);
        assert.equal(r.reported.failed,expected===7?0:1);
        assert.equal(r.verified,false);
    }
    const probe=dir+'/.experiment.cjs';
    fs.writeFileSync(probe,"console.log(require('./sum.cjs')(2,5))");
    assert.equal((await host.run(dir,undefined,'generated')).output.trim(),'7');
    const controller=new AbortController();
    fs.writeFileSync(probe,'while(true){}');
    const job=host.run(dir,controller.signal,'generated');
    setTimeout(()=>controller.abort(),150);
    await assert.rejects(job,{name:'AbortError'});
    assert.equal(fs.readFileSync(input,'utf8'),'module.exports=(a,b)=>a+b');
});
