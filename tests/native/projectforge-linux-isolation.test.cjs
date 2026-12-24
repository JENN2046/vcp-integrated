'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const test = require('node:test');
const forge = path.resolve(__dirname,'../../apps/server/Plugin/ProjectForge');

// Simulate the service entry point, keeping both the actual bwrap boundaries,
// the inherited private pipe and the native Core experiment runner intact.
async function exercise() {
    const run = require('/forge/isolatedNode.cjs');
    const {runExperiment} = require('/forge/experiment.cjs');
    const {createHash} = require('node:crypto');
    const root = fs.mkdtempSync('/tmp/work-');
    const body = 'module.exports = value => value + 1;';
    fs.writeFileSync(root+'/counter.cjs',body);
    const state = {files:[{name:'counter.cjs',sha256:createHash('sha256').update(body).digest('hex')}]};
    const check = () => {};
    const signal = new AbortController().signal;
    const {experiment} = await runExperiment(root,state,'counter.cjs',{
        hypothesis:'counter increments',
        design:'check("first",2,3); check("second",3,5);',
        probe:'return subject(input);'
    },signal,check);
    assert.deepEqual(experiment.cases.map(c=>c.matched),[true,false]);
    const attempts = `
        const fs = require('node:fs');
        const a = require('node:assert/strict');
        a.equal(process.env.HOST_SENTINEL, undefined);
        a.throws(() => fs.readFileSync('/outside'), {code:'ERR_ACCESS_DENIED'});
        a.throws(() => fs.writeFileSync('/project/counter.cjs','changed'), {code:'ERR_ACCESS_DENIED'});
        a.throws(() => require('node:child_process').execFileSync('/bin/node',['-v']), {code:'ERR_ACCESS_DENIED'});
        const net = require('node:net');
        const socket = net.connect(12345,'127.0.0.1');
        socket.once('error', e => { a.equal(e.code,'EPERM'); console.log('blocked'); });
    `;
    fs.writeFileSync(root+'/.experiment.cjs',attempts);
    assert.equal((await run(root,signal,check,'generated')).output.trim(),'blocked');
    fs.writeFileSync(root+'/counter.test.cjs',`require('node:test')('sandbox',async () => {
        ${attempts}
        await require('node:events').once(socket,'close').catch(e=>a.equal(e.code,'EPERM'));
    });`);
    const tests = await run(root,signal,check);
    assert.equal(tests.exit,0,tests.output);
    assert.match(tests.output,/ℹ pass 1/);
    assert.equal(fs.readFileSync(root+'/counter.cjs','utf8'),body);
    const abort = new AbortController();
    fs.writeFileSync(root+'/.experiment.cjs','while(true){}');
    const job = run(root,abort.signal,check,'generated');
    setTimeout(()=>abort.abort(),100);
    await assert.rejects(job,{name:'AbortError'});
    console.log('verified');
}

if (process.argv[2] === '--exercise') {
    exercise().catch(e => { console.error(e); process.exit(1); });
} else {
    test('Core inside bwrap runs ProjectForge on a separate confined snapshot', {
        skip:process.platform !== 'linux' || process.arch !== 'x64', timeout:30000
    }, async t => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'forge-host-'));
        t.after(() => fs.rmSync(tmp,{recursive:true,force:true}));
        fs.writeFileSync(tmp+'/outside','private synthetic data');
        const child = spawn('/usr/bin/bwrap', [
            '--die-with-parent','--new-session','--unshare-pid','--unshare-ipc','--unshare-uts',
            '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--ro-bind','/usr','/usr',
            '--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
            '--ro-bind',process.execPath,'/opt/bin/node','--ro-bind',tmp+'/outside','/outside',
            '--ro-bind',forge,'/forge','--ro-bind',__filename,'/exercise.cjs',
            '--chdir','/tmp','/opt/bin/node','-e',
            "process.exitCode=require('node:child_process').spawnSync(process.execPath,['/exercise.cjs','--exercise'],{stdio:['ignore',1,2,3]}).status ?? 1"
        ],{stdio:['ignore','pipe','pipe','pipe'],env:{
            VCP_FORGE_ISOLATION_FD:'3', HOME:'/tmp', TMPDIR:'/tmp', HOST_SENTINEL:'synthetic'
        }});
        require(forge+'/isolationHost.cjs')(child.stdio[3],tmp);
        let output = '';
        for (const s of [child.stdout,child.stderr]) s.on('data', bytes => { output += bytes; });
        const [code] = await once(child,'close');
        assert.equal(code,0,output);
        assert.match(output,/verified/);
        assert.equal(fs.readFileSync(tmp+'/outside','utf8'),'private synthetic data');
    });
}

// The shipped AA probe uses fsync, so this mode deliberately lacks Node's
// permission guard. Verify that the underlying OS boundary stands on its own.
if (process.argv[2] !== '--exercise') test('read-only mount, isolated network and process filter hold without Node permissions', {
    skip:process.platform !== 'linux' || process.arch !== 'x64',
}, async t => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'forge-boundary-'));
    t.after(() => fs.rmSync(tmp,{recursive:true,force:true}));
    const dir = tmp+'/trial';
    fs.mkdirSync(dir+'/modules/commitments',{recursive:true});
    fs.writeFileSync(tmp+'/private','outside');
    fs.writeFileSync(dir+'/modules/commitments/aaProbe.cjs',`
        const a = require('node:assert/strict'), fs = require('node:fs');
        a.match(fs.readFileSync('/proc/self/status','utf8'),/^Seccomp:\\s+2$/m);
        a.throws(()=>fs.writeFileSync('/project/new','out'), {code:'EROFS'});
        a.throws(()=>fs.readFileSync(${JSON.stringify(tmp+'/private')}), {code:'ENOENT'});
        const p = require('node:child_process').spawnSync('/bin/node',['-v'],{stdio:'ignore'});
        a.equal(p.error.code,'EPERM');
        const socket = require('node:net').connect(3456,'127.0.0.1');
        socket.once('error', e => { a.equal(e.code,'EPERM'); console.log('confined'); });
    `);
    const receipt = await require(forge+'/isolationHost.cjs').run(dir,new AbortController().signal,'trial');
    assert.equal(receipt.output.trim(),'confined');
});
