'use strict';
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { root, host, files } = require('./settings.cjs');
const { assertData, assertVolumes, anchorParent } = require('./volumes.cjs');
const profile = root+'/profile';
const published = profile+'/enrollment.fingerprint';
const ready = profile+'/enrollment.ready';
const binding = host+'/isolated-binding.json';
const home = host+'/responsibility';
const stat = file => fs.lstatSync(file,{throwIfNoEntry:false});

function fail(code='identity-mismatch') {
    throw Object.assign(Error(code),{code});
}

function reason(error) {
    if (['volume-unavailable','volume-mismatch','volume-permissions','anchor-lost'].includes(error.code)) return error.code;
    if (['EACCES','EPERM','ELOOP','ENOTDIR'].includes(error.code)) return 'volume-permissions';
    if (['EIO','ESTALE','EROFS'].includes(error.code)) return 'volume-unavailable';
    return 'identity-mismatch';
}

function privatePath(file,dev,directory=false,missing) {
    const st=stat(file);
    if (!st) fail(missing);
    if (st.dev!==dev) fail('volume-mismatch');
    if (!(directory ? st.isDirectory() : st.isFile()) || (st.mode&0o7777)!==(directory ? 0o700 : 0o600) ||
        st.uid!==process.getuid() || fs.realpathSync(file)!==file) fail('volume-permissions');
    return st;
}

function read(file,dev) {
    privatePath(file,dev);
    const fd = fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.dev!==dev || st.size>1024 || st.mode&0o077 || st.uid!==process.getuid()) fail();
        return fs.readFileSync(fd,'utf8');
    } finally { fs.closeSync(fd); }
}

function fingerprint(dev) {
    if (!stat(published)) return;
    const value=read(published,dev);
    if(!/^[a-f0-9]{64}$/.test(value)) fail();
    return value;
}

// Only a fresh instance on two verified volumes can reserve a namespace.
// The reservation is never repaired, converted from /dev/shm or reassigned.
function reserve(data,anchor) {
    if (!stat(binding)) {
        if (stat(home) || stat(published) || fs.readdirSync(anchorParent).length) fail();
        const id = randomUUID();
        fs.mkdirSync(anchorParent+'/'+id,{mode:0o700});
        fs.writeFileSync(binding,JSON.stringify({id,data:data.uuid,anchor:anchor.uuid}),{flag:'wx',mode:0o600,flush:true});
    }
    const record=JSON.parse(read(binding,data.dev));
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(record.id)) fail();
    if (!record.anchor || !record.data) fail();
    if (record.anchor!==anchor.uuid || record.data!==data.uuid) fail('volume-mismatch');
    return anchorParent+'/'+record.id;
}

function blocked(authority) {
    return {authority,mount:[],env:{VCP_R3_ANCHOR_LOST:'1'},start(){}};
}

function layout(unavailable) {
    // Transient acknowledgement for this launch only.
    const data=assertData(root);
    privatePath(profile,data.dev,true);
    privatePath(host,data.dev,true);
    fs.rmSync(ready,{force:true});
    if (unavailable) return blocked(unavailable);
    try {
        const {data,anchor}=assertVolumes(root);
        const parent=reserve(data,anchor);
        const anchorDir=parent+'/anchor';
        const pinned=privatePath(parent,anchor.dev,true,'anchor-lost');
        const existing=!!stat(home);
        const value=fingerprint(data.dev);
        if (existing) {
            privatePath(home,data.dev,true);
            privatePath(home+'/signers',data.dev,true);
            privatePath(home+'/signers/authority.json',data.dev);
            privatePath(anchorDir,anchor.dev,true,'anchor-lost');
            privatePath(anchorDir+'/anchor.json',anchor.dev,false,'anchor-lost');
            if (!value) fail();
            // Let the native router retain revocation when only the database is absent.
            const db=home+'/responsibilities.sqlite';
            if (stat(db)) privatePath(db,data.dev);
        } else if (value || fs.readdirSync(parent).length) fail();
        const env={VCP_CORE_R3_HOME:home,VCP_CORE_R3_ANCHOR:anchorDir,VCP_CORE_R3_NATIVE_SPACE:files,
            VCP_CORE_R3_NATIVE_OWNER:'nobao',VCP_CORE_R3_REVIEW_MODEL:'doubao-seed-evolving',
            VCP_CORE_R3_STATUS_IPC:'1',VCP_R3_ISOLATED_ENROLLMENT:'1',VCP_CORE_R3_PERSISTENT:'1'};
        if(existing) env.VCP_CORE_R3_FINGERPRINT=value;
        const result={mount:['--bind',parent,parent],env,start};
        function start(child) {
            let watcher, issued=false;
            const check=()=>{
                try {
                    if (issued) return;
                    const key=fingerprint(data.dev);
                    if (!key || child.stdin.destroyed || result.authority) return;
                    if (existing && key!==value) fail();
                    // The desktop can publish much later than Core startup.
                    const current=assertVolumes(root);
                    if (current.data.uuid!==data.uuid || current.anchor.uuid!==anchor.uuid ||
                        privatePath(parent,anchor.dev,true,'anchor-lost').ino!==pinned.ino) fail('volume-mismatch');
                    if (!existing && (stat(home) || fs.readdirSync(parent).length)) fail();
                    issued=true;
                    watcher?.close();
                    child.stdin.write(JSON.stringify({kind:'enrollment',fingerprint:key})+'\n');
                } catch(error) {
                    watcher?.close();
                    result.authority=reason(error);
                    console.error('R3_SIGNER_FILE_UNAVAILABLE',result.authority);
                }
            };
            if (!existing) {
                watcher=fs.watch(profile,(_,name)=>{if(name==='enrollment.fingerprint')check()});
                child.once('exit',()=>watcher.close());
            }
            check();
        }
        return result;
    } catch(error) {
        return blocked(reason(error));
    }
}

function acknowledge(value) {
    try {
        if (!value || value!==fingerprint(assertVolumes(root).data.dev)) return;
        if (!stat(ready)) fs.writeFileSync(ready,value,{mode:0o600,flag:'wx',flush:true});
    } catch(error) { console.error('R3_ACK_UNAVAILABLE',reason(error)); }
}

module.exports={layout,acknowledge};
