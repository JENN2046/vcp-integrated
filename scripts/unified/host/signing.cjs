'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { root, host, files } = require('./settings.cjs');
const profile = root+'/profile';
const published = profile+'/enrollment.fingerprint';
const ready = profile+'/enrollment.ready';
const binding = host+'/isolated-binding.json';
const home = host+'/responsibility';

function fingerprint() {
    if (!fs.existsSync(published)) return;
    const fd = fs.openSync(published,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size!==64 || st.mode&0o077 || st.uid!==process.getuid()) throw Error('SIGNER_FILE_INVALID');
        const key = fs.readFileSync(fd,'utf8');
        if(!/^[a-f0-9]{64}$/.test(key)) throw Error('SIGNER_FILE_INVALID');
        return key;
    } finally { fs.closeSync(fd); }
}

// The host chooses its own isolated anchor namespace before the first
// enrollment. Once assigned, never replace a lost anchor or signer.
function layout() {
    if (!fs.existsSync(binding)) {
        if (fs.existsSync(home) || fs.existsSync(published)) throw Error('AUTHORITY_RECONCILIATION_REQUIRED');
        const id = randomUUID();
        const parent = '/dev/shm/unified-r3-'+id;
        fs.mkdirSync(parent,{mode:0o700});
        fs.writeFileSync(binding,JSON.stringify({id}),{flag:'wx',mode:0o600,flush:true});
    }
    const id=JSON.parse(fs.readFileSync(binding,'utf8')).id;
    if(!/^[a-f0-9-]{36}$/.test(id)) throw Error('ANCHOR_BINDING_INVALID');
    const parent='/dev/shm/unified-r3-'+id;
    // An unopened profile has no authority or anchor to restore.
    if(!fs.existsSync(parent) && !fs.existsSync(home) && !fs.existsSync(published))
        fs.mkdirSync(parent,{mode:0o700});
    const st=fs.lstatSync(parent,{throwIfNoEntry:false});
    const safe=st?.isDirectory() && !(st.mode&0o077) && st.uid===process.getuid() &&
        fs.realpathSync(parent)===parent && st.dev!==fs.statSync(host).dev;
    const anchor=path.join(parent,'anchor');
    const existing=fs.existsSync(home);
    fs.rmSync(ready,{force:true});
    if(!safe || (existing && (!fs.existsSync(anchor) || !fingerprint()))) {
        return {mount:[],env:{VCP_R3_ANCHOR_LOST:'1'},start(){}};
    }
    const env={VCP_CORE_R3_HOME:home,VCP_CORE_R3_ANCHOR:anchor,VCP_CORE_R3_NATIVE_SPACE:files,
        VCP_CORE_R3_NATIVE_OWNER:'nobao',VCP_CORE_R3_REVIEW_MODEL:'doubao-seed-evolving',
        VCP_CORE_R3_STATUS_IPC:'1',VCP_R3_ISOLATED_ENROLLMENT:'1'};
    if(existing)env.VCP_CORE_R3_FINGERPRINT=fingerprint();
    function start(child) {
        let issued=false;
        const check=()=>{
            try {
                const value=fingerprint();
                if (!value || issued || child.stdin.destroyed) return;
                issued=true;
                child.stdin.write(JSON.stringify({kind:'enrollment',fingerprint:value})+'\n');
            }catch{console.error('R3_SIGNER_FILE_UNAVAILABLE');}
        };
        const watcher=fs.watch(profile,(_,name)=>{if(name==='enrollment.fingerprint')check()});
        child.once('exit',()=>watcher.close());
        check();
    }
    return {mount:['--bind',parent,parent],env,start};
}
function acknowledge(value) {
    if(!value||value!==fingerprint())return;
    if(!fs.existsSync(ready))fs.writeFileSync(ready,value,{mode:0o600,flag:'wx',flush:true});
}
module.exports={layout,acknowledge};
