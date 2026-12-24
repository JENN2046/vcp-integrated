'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { digest } = require('../approvalReceiptAuthority');
const { fail } = require('./store');

function directory(root, id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw fail('INVALID_INBOX');
    return path.join(root,'inbox',id);
}
function checkDir(dir) {
    const stat=fs.lstatSync(dir);
    if (!stat.isDirectory() || (process.platform==='win32' ? !require('@vcp/core-rules/windows-private').ownerOnly(dir) : stat.uid!==process.getuid() || (stat.mode & 0o077)) ||
        fs.realpathSync(dir)!==dir) throw fail('INVALID_INBOX');
    return stat;
}
function ensure(root,id) {
    checkDir(root);
    const dir=directory(root,id);
    for(const part of [path.dirname(dir),dir]) {
        try {fs.mkdirSync(part,{mode:0o700});} catch(e){if(e.code!=='EEXIST')throw e;}
        checkDir(part);
    }
    return dir;
}

// Only user-supplied plain text, never a model-supplied path. Re-read and hash
// the files before the outbound dispatch. Persist fingerprints, not the text.
function snapshot(root,id) {
    const dir=directory(root,id);
    checkDir(root);checkDir(path.dirname(dir));checkDir(dir);
    const names=fs.readdirSync(dir).filter(n=>!n.startsWith('.') && /\.(txt|md)$/i.test(n)).sort();
    if (names.length>12) throw fail('SOURCE_LIMIT');
    let bytes=0;
    const files=[];
    for(const name of names) {
        if (name.length>128 || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/u.test(name)) throw fail('INVALID_INBOX_FILE');
        const filename=path.join(dir,name);
        const meta=fs.lstatSync(filename);
        if(!meta.isFile() || meta.nlink!==1 || (process.platform==='win32' ? !require('@vcp/core-rules/windows-private').ownerOnly(filename) : meta.uid!==process.getuid())) throw fail('INVALID_INBOX_FILE');
        if(meta.size>49152 || (bytes+=meta.size)>49152) throw fail('SOURCE_LIMIT');
        const fd=fs.openSync(filename,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
        try {
            const stat=fs.fstatSync(fd);
            if (meta.dev!==stat.dev||meta.ino!==stat.ino||meta.size!==stat.size||stat.nlink!==1||!stat.isFile())
                throw fail('SOURCE_CHANGED');
            const buf=Buffer.alloc(stat.size+1);
            const size=fs.readSync(fd,buf,0,buf.length,0);
            if (size!==stat.size || fs.fstatSync(fd).ctimeMs!==stat.ctimeMs) throw fail('SOURCE_CHANGED');
            const data=buf.subarray(0,size);
            const text=new TextDecoder('utf-8',{fatal:true}).decode(data);
            if (!text.trim() || text.includes('\0')) throw fail('INVALID_INBOX_FILE');
            files.push({name,sha256:createHash('sha256').update(data).digest('hex'),text});
        } finally {fs.closeSync(fd);}
    }
    const refs=files.map(({name,sha256})=>({name,sha256}));
    return {files,refs,hash:digest(refs),count:new Set(refs.map(f=>f.sha256)).size};
}
module.exports={ensure,directory,snapshot};
