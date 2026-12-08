'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs/promises'), os=require('node:os'), path=require('node:path');
const {createLibrary}=require('../modules/scholar/library');
test('mixed withdrawal keeps original PDF and retries only known notes after restart',async t=>{
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'scholar-withdraw-'));t.after(()=>fs.rm(tmp,{recursive:true,force:true}));
 const root=path.join(tmp,'Scholar'), file=path.join(tmp,'paper.pdf'), note='V学术论文库/abc.txt'; await fs.writeFile(file,'%PDF-1.7\nfixture');
 let online=false, configured=true;const calls=[];const options={root,readSettings:async()=>configured?({humanToolUrl:'http://127.0.0.1',humanToolToken:'test'}):({}),post:async (_,name,args)=>{if(name==='DailyNote')return {ok:true,json:async()=>({folder:'V学术论文库',fileName:'abc.txt'})};calls.push(args);if(!online)throw Error('offline');return {ok:true,json:async()=>({items:[{url:note,status:'success'}]})};}};
 let lib=createLibrary(options);const {item}=await lib.importPdf(file);await lib.buildIndex({id:item.id,title:'paper',abstract:'',tags:['test']});
 configured=false;const other=lib.saveRecords([{source:'local',id:'different',title:'book',abstract:'',authors:[],tags:[]}]);const result=await lib.withdraw([item.id,other.id,other.id]);assert.equal(result.pending,1);assert.equal(result.removed.length,2);assert.equal(lib.list().items.length,0);assert.equal(await fs.readFile(file,'utf8'),'%PDF-1.7\nfixture');assert.deepEqual(await fs.readdir(path.join(root,'papers')),[]);assert.equal(calls.length,0);
 online=true;configured=true;lib=createLibrary(options);for(let i=0;i<100&&lib.list().warnings.length;i++)await new Promise(r=>setTimeout(r,10));assert.deepEqual(await fs.readdir(path.join(root,'withdrawals')),[]);assert.equal(calls.at(-1).command,'archive');
});
test('withdrawal keeps an unconfirmed archive intent after restart and does not repeat it', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scholar-withdraw-unknown-'));
    t.after(() => fs.rm(root, {recursive:true,force:true}));
    const { withdrawals } = require('../modules/scholar/withdraw');
    const jobs = path.join(root, 'withdrawals');
    const id = '312342d1-1c0d-4ab7-a5b1-3a69705a0001';
    await fs.mkdir(jobs);
    const file = path.join(jobs, id + '.json');
    await fs.writeFile(file, JSON.stringify({ id, note:'V学术论文库/test.md' }));
    let calls = 0;
    const options = {
        root, store: {},
        readSettings: async () => ({ humanToolUrl:'http://127.0.0.1', humanToolToken:'fixture' }),
        post: async () => { calls++; throw Error('fixture lost archive response'); },
    };
    await withdrawals(options).retry();
    await withdrawals(options).retry();
    assert.equal(calls, 1);
    assert.equal(JSON.parse(await fs.readFile(file)).archiveAttempted, true);
});

test('confirmed HumanTool rejection allows retry after the action grant is corrected', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scholar-withdraw-rejection-'));
    t.after(() => fs.rm(root, {recursive:true,force:true}));
    const { withdrawals } = require('../modules/scholar/withdraw');
    const jobs = path.join(root, 'withdrawals');
    const id = '312342d1-1c0d-4ab7-a5b1-3a69705a0002';
    const note = 'V学术论文库/retry.md';
    await fs.mkdir(jobs);
    const file = path.join(jobs, id + '.json');
    await fs.writeFile(file, JSON.stringify({ id, note }));
    let calls = 0;
    const options = {
        root, store: {},
        readSettings: async () => ({ humanToolUrl:'http://127.0.0.1', humanToolToken:'fixture' }),
        post: async () => ++calls === 1 ? {ok:false,status:403} :
            {ok:true,json:async()=>({items:[{url:note,status:'success'}]})},
    };
    await withdrawals(options).retry();
    assert.equal(JSON.parse(await fs.readFile(file)).archiveAttempted, undefined);
    await withdrawals(options).retry();
    assert.equal(calls, 2);
    await assert.rejects(fs.stat(file), {code:'ENOENT'});
});
