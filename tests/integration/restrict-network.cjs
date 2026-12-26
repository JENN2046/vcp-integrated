'use strict';
const net = require('node:net');
const dns = require('node:dns');

// The signed R3 acceptance test uses a private, per-test Unix receiver.
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const receiver = new AsyncLocalStorage();
function withFixtureReceiver(dir, run) {
    if (!/^\/dev\/shm\/r3-ipc-[a-zA-Z0-9]{6}$/.test(dir) || fs.realpathSync(dir) !== dir) throw Error('Invalid fixture directory');
    const file = path.join(dir,'receiver','receive.sock');
    for (const p of [dir,path.dirname(file),file]) {
        const stat = fs.lstatSync(p);
        if (stat.uid !== process.getuid() || (stat.mode & 0o077) ||
            !(p === file ? stat.isSocket() : stat.isDirectory())) throw Error('Unexpected fixture permissions');
    }
    return receiver.run(file, () => run(file));
}

function isLoopback(host) {
    return ['127.0.0.1', '::1', '[::1]', 'localhost'].includes(host);
}

let installed = false;
function restrictNodeNetwork() {
    if (installed) return;
    installed = true;
    const connect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function (...args) {
        const first = Array.isArray(args[0]) ? args[0][0] : args[0];
        const socketPath = typeof first === 'string' ? first : first?.path;
        if (receiver.getStore() && socketPath === receiver.getStore()) return connect.apply(this,args);
        const host = typeof first === 'object' ? first.host : args[1];
        if (!isLoopback(host)) throw Error('Integration fixture requires a loopback TCP destination');
        return connect.apply(this, args);
    };

    const lookup = dns.lookup;
    dns.lookup = function (host, ...args) {
        if (!isLoopback(host)) throw Error('Integration fixture requires a loopback DNS destination');
        return lookup.call(this, host, ...args);
    };
}

module.exports = { isLoopback, restrictNodeNetwork, withFixtureReceiver };
