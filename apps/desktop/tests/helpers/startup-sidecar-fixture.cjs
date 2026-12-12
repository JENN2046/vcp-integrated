'use strict';

const fs = require('node:fs');
const net = require('node:net');

const [kind, mode, journal] = process.argv.slice(2);
if (mode === 'cds-timeout') process.on('SIGTERM', () => {});
const server = net.createServer();
server.listen(0, '127.0.0.1', () => {
    fs.appendFileSync(journal, JSON.stringify({ kind, pid: process.pid, port: server.address().port }) + '\n');
    if (kind === 'audio') console.log('RUST_AUDIO_ENGINE_READY');
    if (mode === 'cds-failure') process.exit(17);
});
