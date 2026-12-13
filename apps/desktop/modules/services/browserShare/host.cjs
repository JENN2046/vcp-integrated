'use strict';
// Native Messaging host: no device token, no network, no access to the desktop profile.
const fs = require('node:fs');
const net = require('node:net');
const {createHmac} = require('node:crypto');
const {read,write} = require('./frames.cjs');
const config = require('./host.json');
if (process.argv[2] !== config.origin) process.exit(2);
const socket = net.createConnection(__dirname+'/share.sock');
function close() { socket.destroy(); process.exit(0); }
socket.setTimeout(5000, close);
for (const stream of [process.stdin, process.stdout, socket]) stream.on('error', close);
socket.on('close',close);
process.stdin.on('end',close);
let started = false;
read(socket, m => {
    if (!started) {
        if (m.type!=='challenge') return close();
        const proof = createHmac('sha256',fs.readFileSync(__dirname+'/channel.key')).update(m.challenge).digest('hex');
        write(socket,{type:'bind',proof});
        started = true;
        socket.setTimeout(0);
        read(process.stdin, data=>write(socket,data),close);
    } else write(process.stdout,m);
},close);
