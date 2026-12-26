'use strict';

// Nginx terminates TLS on the paired public origin. Only that vhost and the
// Core service can open this socket. An HTTP header on the normal listener
// never suffices to establish the origin of a management request.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { route } = require('./adminIngress.cjs');

function createPairedAdminSocket(file, origin) {
    const url = new URL(origin);
    const parent = path.dirname(file);
    const st = fs.lstatSync(parent);
    if (url.protocol !== 'https:' || url.origin !== origin || !path.isAbsolute(file) ||
        Buffer.byteLength(file) > 107 || fs.realpathSync(parent) !== parent ||
        !st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o027))
        throw Error('R3_ADMIN_PRIVATE_SOCKET_REQUIRED');

    const accepted = new WeakSet();
    const binding = Object.freeze({trustedTls:true,hostOrigin:origin});
    const verify = req => accepted.has(req) ? binding : null;
    const server = http.createServer();
    function accept(req, upgrade) {
        const h = req.headers;
        if (h.host !== url.host || h['x-forwarded-host'] !== url.host ||
            h['x-forwarded-proto'] !== 'https' || (h.origin !== undefined && h.origin !== origin)) return false;
        const kind = route(req.url, req.method, h);
        if (!kind || upgrade !== (kind === 'notifications')) return false;
        accepted.add(req);
        return true;
    }
    function start(host) {
        server.on('request', (req,res) => {
            if (!accept(req,false)) { res.writeHead(403,{'Cache-Control':'no-store'});res.end();return; }
            host.emit('request',req,res);
        });
        server.on('upgrade',(req,socket,head)=>{
            if (!accept(req,true) || !host.emit('upgrade',req,socket,head)) socket.destroy();
        });
        return new Promise((resolve,reject)=>{
            server.once('error',reject);
            server.listen(file,()=>{
                try {
                    const sock=fs.lstatSync(file);
                    if (!sock.isSocket() || sock.uid!==st.uid || sock.gid!==st.gid) throw Error('R3_ADMIN_SOCKET_OWNER');
                    fs.chmodSync(file,0o660);
                    server.removeListener('error',reject);
                    resolve();
                } catch (e) { server.close();reject(e); }
            });
        });
    }
    return {verify,start,close(){if(server.listening)server.close();}};
}
module.exports={createPairedAdminSocket};
