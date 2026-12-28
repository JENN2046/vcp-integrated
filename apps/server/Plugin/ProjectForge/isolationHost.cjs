'use strict';
// One sandbox per execution. Prefer the original outer launcher. On Linux
// hosts without bwrap, restrict the snapshot process itself before exec.
const fs = require('node:fs');
const path = require('node:path');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');

// Classic BPF, Linux x86_64. Reject foreign ABIs, socket creation (including
// IPv4 and abstract Unix sockets), io_uring and process creation. Let libc
// fall back from clone3 to clone so we can inspect CLONE_THREAD for V8.
function filter(confined) {
    if (process.platform !== 'linux' || process.arch !== 'x64') throw Error('UNSUPPORTED_FORGE_SANDBOX');
    const program = [];
    function instruction(op, k, jt = 0, jf = 0) {
        const bytes = Buffer.alloc(8);
        bytes.writeUInt16LE(op); bytes[2] = jt; bytes[3] = jf; bytes.writeUInt32LE(k, 4);
        program.push(bytes);
    }
    const load = offset => instruction(0x20, offset);
    const ret = code => instruction(0x06, code);
    const deny = () => ret(0x50001); // EPERM
    load(4);
    instruction(0x15, 0xc000003e, 1); // AUDIT_ARCH_X86_64
    ret(0x80000000);
    load(0);
    instruction(0x35, 0x40000000, 0, 1); // x32
    deny();
    for (const nr of [41,42,53,57,58,101,165,166,272,308,321,425,426,427]) {
        instruction(0x15, nr, 0, 1);
        deny();
    }
    if (confined) {
        // Only allow libuv to set a pipe non-blocking or inspect its TTY.
        instruction(0x15, 16, 0, 5);
        load(24);
        instruction(0x15, 0x5421, 3);
        instruction(0x15, 0x5401, 2);
        instruction(0x15, 0x5413, 1);
        deny();
        load(0);
    }
    // prlimit64 may only target the sandbox itself (pid 0).
    instruction(0x15, 302, 0, 3);
    load(16);
    instruction(0x15, 0, 1);
    deny();
    load(0);
    instruction(0x15, 435, 0, 1);
    ret(0x50026); // ENOSYS
    instruction(0x15, 56, 0, 3);
    load(16);
    instruction(0x45, 0x10000, 1);
    deny();
    ret(0x7fff0000);
    return Buffer.concat(program);
}

const helper=path.join(__dirname,'landlock.py');
function useLandlock(){
    return process.platform==='linux' && process.arch==='x64' && !fs.existsSync('/usr/bin/bwrap') &&
        ['/usr/bin/prlimit','/usr/bin/python3',helper].every(file=>fs.existsSync(file));
}
async function run(dir, signal, mode) {
    const trial = mode === 'trial', generated = mode === 'generated';
    if (!trial && !generated && mode !== 'tests') throw Error('BAD_FORGE_MODE');
    const libs = ['libdl.so.2','libstdc++.so.6','libm.so.6','libgcc_s.so.1','libpthread.so.0','libc.so.6'];
    const confined = !trial && useLandlock();
    const project = confined ? dir : '/project';
    const limits = ['--cpu=10','--as=2147483648','--core=0','--fsize=4194304','--'];
    const launch = confined ? ['/usr/bin/python3','-I','-S','-B',helper,process.execPath,
        ...libs.map(name=>'/usr/lib/x86_64-linux-gnu/'+name),'/lib64/ld-linux-x86-64.so.2','--'] : [
        '/usr/bin/bwrap','--die-with-parent','--new-session','--unshare-all','--unshare-user','--disable-userns',
        '--cap-drop','ALL','--clearenv','--ro-bind',process.execPath,'/bin/node',
        ...libs.flatMap(name => ['--ro-bind','/usr/lib/x86_64-linux-gnu/'+name,'/lib/x86_64-linux-gnu/'+name]),
        '--ro-bind','/lib64/ld-linux-x86-64.so.2','/lib64/ld-linux-x86-64.so.2',
        '--ro-bind',dir,'/project','--chdir','/project','--dev','/dev','--proc','/proc',
        '--size','16777216','--tmpfs','/tmp','--setenv','PATH','/bin','--setenv','LANG','C.UTF-8',
        '--seccomp','0','--','/bin/node'];
    const args = [...limits,...launch,'--max-old-space-size=128','--no-addons',
        ...(trial ? ['--disallow-code-generation-from-strings','/project/modules/commitments/aaProbe.cjs'] :
            ['--permission','--allow-fs-read='+project,...(generated ?
                ['--disallow-code-generation-from-strings',project+'/.experiment.cjs'] :
                ['--test','--test-isolation=none','--test-reporter=spec'])])];
    const policy = filter(confined);
    signal?.throwIfAborted();
    const promise = promisify(execFile)('/usr/bin/prlimit', args, {env:{}, cwd:dir, signal,
        timeout:15000, killSignal:'SIGKILL', maxBuffer:32768});
    promise.child.stdin?.on('error', () => {}).end(policy);
    try {
        return {exit:0, output:(await promise).stdout};
    } catch (error) {
        if (confined && !error.stdout && !error.killed && error.code!=='ABORT_ERR')
            throw Object.assign(Error('FORGE_SANDBOX_UNAVAILABLE'),{code:'FORGE_SANDBOX_UNAVAILABLE'});
        if (mode !== 'tests' || error.code !== 1 || error.killed || !error.stdout) throw error;
        return {exit:1, output:error.stdout+'\n'+error.stderr};
    }
}

// Only plain files in a fresh private directory. No symlinks, parent
// components, absolute paths or shared references to Core's writable tree.
function unpack(dir, files) {
    if (!Array.isArray(files) || files.length > 1001) throw Error('INVALID_FORGE_FILES');
    let size = 0;
    for (const [name, body] of files) {
        if (typeof name !== 'string' || typeof body !== 'string' ||
            name.split('/').some(p => !p || p === '.' || p === '..' || /[\\\0]/.test(p)))
            throw Error('BAD_FORGE_PATH');
        const data = Buffer.from(body, 'base64');
        if ((size += data.length) > 5*1024*1024) throw Error('FORGE_INPUT_LIMIT');
        const file = path.join(dir, name);
        fs.mkdirSync(path.dirname(file), {recursive:true, mode:0o700});
        fs.writeFileSync(file, data, {flag:'wx', mode:0o400});
    }
}

function receive(stream, consume) {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('error', () => stream.destroy());
    stream.on('data', chunk => {
        pending += chunk;
        if (pending.length > 12*1024*1024) return stream.destroy();
        let at;
        while ((at = pending.indexOf('\n')) >= 0) {
            try { consume(JSON.parse(pending.slice(0, at))); }
            catch { return stream.destroy(); }
            pending = pending.slice(at+1);
        }
    });
}

function serve(stream, tmp) {
    const jobs = new Map();
    stream.once('close', () => { for (const task of jobs.values()) task.abort(); });
    receive(stream, request => {
        const {id, cancel, mode, files} = request;
        if (!Number.isSafeInteger(id)) return stream.destroy();
        if (cancel) return jobs.get(id)?.abort();
        if (jobs.has(id)) return stream.destroy();
        const controller = new AbortController();
        jobs.set(id, controller);
        async function execute() {
            if (jobs.size > 4) throw Error('FORGE_BUSY');
            const dir = fs.mkdtempSync(path.join(tmp,'forge-sandbox-'));
            try {
                unpack(dir, files);
                return await run(dir, controller.signal, mode);
            } finally { fs.rmSync(dir, {recursive:true,force:true}); }
        }
        execute().then(result => ({result}), e => ({error:{
            code:e.code, killed:e.killed, stderr:e.stderr, message:'FORGE_SANDBOX_FAILED'
        }})).then(reply => {
            jobs.delete(id);
            if (!stream.destroyed) stream.write(JSON.stringify({id,...reply})+'\n');
        });
    });
}
module.exports = Object.assign(serve, {run, receive, useLandlock});
