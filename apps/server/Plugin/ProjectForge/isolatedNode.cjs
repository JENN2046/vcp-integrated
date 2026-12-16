'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {Socket} = require('node:net');
const {run, receive} = require('./isolationHost.cjs');

let channel, sequence = 0;
const pending = new Map();
function connect() {
    if (channel) return channel;
    channel = new Socket({fd:3, readable:true, writable:true});
    channel.once('close', () => {
        for (const finish of pending.values()) finish({error:Error('FORGE_SANDBOX_CLOSED')});
    });
    receive(channel, ({id,...reply}) => pending.get(id)?.(reply));
    return channel;
}

function remote(dir, signal, mode, check) {
    const stream = connect();
    if (stream.destroyed) throw Error('FORGE_SANDBOX_CLOSED');
    const files = [];
    for (const name of fs.readdirSync(dir,{recursive:true})) {
        const file = path.join(dir,name), stat = fs.lstatSync(file);
        if (stat.isDirectory()) continue;
        if (!stat.isFile() || stat.nlink !== 1) throw Error('SOURCE_CHANGED');
        files.push([name, fs.readFileSync(file,'base64')]);
    }
    const id = ++sequence;
    const payload = JSON.stringify({id,mode,files})+'\n';
    check();
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
        const cancel = () => {
            stream.write(JSON.stringify({id,cancel:true})+'\n');
            finish({error:signal?.reason || Error('FORGE_SANDBOX_TIMEOUT')});
        };
        const timer = setTimeout(cancel, 20000);
        function finish({result,error}) {
            clearTimeout(timer);
            signal?.removeEventListener('abort',cancel);
            pending.delete(id);
            if (!pending.size) stream.unref();
            if (error) reject(error instanceof Error ? error : Object.assign(Error(error.message),error));
            else resolve(result);
        }
        pending.set(id,finish);
        signal?.addEventListener('abort',cancel,{once:true});
        stream.ref();
        stream.write(payload);
    });
}

module.exports = async (dir, signal, check, mode=false) => {
    // Only the exact legacy boolean selects the fixed, hash-pinned AA probe.
    const kind = mode === true ? 'trial' : mode === 'generated' ? 'generated' : 'tests';
    check();
    const result = process.env.VCP_FORGE_ISOLATION_FD === '3'
        ? await remote(dir,signal,kind,check)
        : await run(dir,signal,kind);
    check();
    return result;
};
