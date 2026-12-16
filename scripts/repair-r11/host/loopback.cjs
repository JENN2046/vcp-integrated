'use strict';
// Keep native Node plugins on loopback, including stdio Node children.
const net = require('node:net');
const dns = require('node:dns');
function check(host) {
    if (!['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host)) throw Error('R11_LOOPBACK_ONLY');
}
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    check(typeof first === 'object' ? first.host : args[1]);
    return connect.apply(this, args);
};
const lookup = dns.lookup;
dns.lookup = function (host, ...args) {
    check(host);
    return lookup.call(this, host, ...args);
};
// bwrap itself does not forward SIGTERM. Its parent owns this pipe.
if (process.argv[1] === process.cwd() + '/server.js' && require('node:worker_threads').isMainThread) {
    process.stdin.once('end', () => process.kill(process.pid, 'SIGTERM')).resume();
}
