'use strict';
process.umask(0o077);
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { cloud, qa, host, core, origin, tls, http: port, files, model } = require('./settings.cjs');
const address = '127.0.0.1';
const server = host + '/apps/server';
const source = path.resolve(__dirname, '../../..');

const signing=cloud?require('../../cloud/authority.cjs'):require('./signing.cjs');
function launch(vault,layout) {
    const args = ['--die-with-parent','--new-session','--unshare-pid','--unshare-ipc','--unshare-uts',
        '--ro-bind','/etc/ssl/certs','/etc/ssl/certs','--ro-bind','/etc/resolv.conf','/etc/resolv.conf',
        '--ro-bind','/etc/nsswitch.conf','/etc/nsswitch.conf','--proc','/proc','--dev','/dev',...layout.mount,'--tmpfs','/tmp','--ro-bind','/usr','/usr','--symlink','usr/bin','/bin',
        '--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64','--ro-bind','/etc/hosts','/etc/hosts',
        '--ro-bind',process.execPath,'/opt/bin/node','--ro-bind',__dirname + '/loopback.cjs','/opt/loopback.cjs',
        '--ro-bind', __dirname + '/services.cjs', '/opt/services.cjs',
        '--bind',host,host,'--bind',files,files,'--ro-bind',source + '/apps/desktop',host + '/apps/desktop',
        '--ro-bind',source + '/packages',host + '/packages'];
    // Keep relative native imports and hard-coded data paths (including VCPTimedContacts)
    // intact. Only the writable layout persists outside this mount namespace.
    fs.cpSync(source + '/apps/server/ToolConfigs', server + '/ToolConfigs', {recursive: true, force: false});
    for (const name of fs.readdirSync(source + '/apps/server')) {
        if (/\.(js|cjs)$/.test(name) || ['Plugin','node_modules','AdminPanel-Vue','rust-vexus-lite','shared','vendor',
            'modules','core','routes','TVStxt','ShootingOperationsPackages','package.json'].includes(name))
            args.push('--ro-bind',source + '/apps/server/' + name,server + '/' + name);
        if (['SemanticModelRouter.json','preprocessor_order.json','rag_params.json','toolApprovalConfig.json',
            'toolbox_map.json','pluginStoreSources.json'].includes(name) && !fs.existsSync(server + '/' + name))
            fs.copyFileSync(source + '/apps/server/' + name, server + '/' + name, fs.constants.COPYFILE_EXCL);
    }
    args.push('--chdir',server,'/opt/bin/node','/opt/services.cjs');
    const env = {
        ...core, ...layout.env, VCP_FORGE_ISOLATION_FD:'3', HOME: host + '/home', TMPDIR: host + '/tmp', LANG: 'C.UTF-8', PATH: '/opt/bin:/usr/bin:/bin',
        NODE_OPTIONS: '--require=/opt/loopback.cjs', TZ: 'Asia/Taipei', DEFAULT_TIMEZONE: 'Asia/Taipei',
        PORT: String(port), VCP_LOCAL_LISTEN_HOST: address, VCP_LOCAL_TRUST_DIR: vault,
        VCP_CORE_DEFAULT_AGENT_MODEL: model, VCP_CORE_RECOVERY_ADVICE: '1', VCP_CORE_CONTINUITY: '1',
        VCP_CORE_AA_HIGHLIGHTS: '1', VCP_CORE_REMOTE_SESSION_HOURS: '720',
        VCP_CORE_CDS_BINARY: host + '/apps/desktop/modules/services/chatDataService/bin/linux-x64/vcp_chat_data_service',
        VCP_EMOJI_LIST_DIR: host + '/emoji', VCP_PLUGIN_DATA_DIR: host + '/plugins', VCP_NATIVE_PLUGIN_STATE_DIR: host + '/plugin-state',
        VCP_TOOL_CALL_RECORDS_CONFIG_PATH: host + (qa ? '/qa-records.json' : '/tool-records.json'),
        VCP_TOOL_CALL_RECORDS_DB_PATH: host + (qa ? '/records.sqlite' : '/tool-records.sqlite'),
        AA_NATIVE_STATE_DIR: host + '/aa', RAG_NATIVE_STATE_DIR: host + '/rag', ONERING_NATIVE_STATE_DIR: host + '/onering',
        KNOWLEDGEBASE_ROOT_PATH: host + '/diary', KNOWLEDGEBASE_STORE_PATH: host + '/vector',
        WhitelistEmbeddingModel: 'gemini-embedding-2', VECTORDB_DIMENSION: '3072', TDB_KNOWLEDGE_ENABLED: 'false',
        MultiModalModel: model, MultiModalPrompt: 'Describe both colors and layout of this synthetic test pattern in English in at least 30 words.',
        ApiRetries: '1', MaxVCPLoopNonStream: '5', MaxVCPLoopStream: '5'
    };
    // A provisioner may expose only the private receiver, never the writer or source.
    const receiver=path.join(host,'r3rx');
    if(!cloud && fs.existsSync(receiver)){
        env.VCP_CORE_R3_FINAL_SOURCE_ISOLATED='1';
        env.VCP_CORE_R3_FINAL_SOURCE_RECEIVER=receiver;
        env.VCP_CORE_R3_FINAL_SOURCE_BINDING_REQUIRED='1';
    }
    const log = fs.openSync(host + '/server.log','a');
    const child = spawn('/usr/bin/bwrap',args,{ env, stdio: ['pipe','pipe',log,'pipe'] });
    fs.closeSync(log);
    const broker=source+'/apps/server/Plugin/ProjectForge/isolationHost.cjs';
    require(broker)(child.stdio[3],path.dirname(host)+'/tmp');
    return child;
}

function proxy(layout) {
    const front = https.createServer({ key: fs.readFileSync(host + '/tls.key'), cert: fs.readFileSync(host + '/ca.pem') });
    const sockets = new Set();
    front.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
    function forward(req, socket, head) {
        if (!req.url.startsWith('/') || !URL.canParse(req.url, origin)) return socket.destroy();
        const url = new URL(req.url, origin);
        if (url.origin !== origin || req.headers.host !== url.host || (req.headers.origin && req.headers.origin !== origin) ||
            (!/^\/(core\/(api|ws)|mobile|admin_api|AdminPanel)(\/|$)/.test(url.pathname) &&
                !(head && layout.pairedAdmin?.ownerPanel && url.pathname==='/VCPlog/browser-notifications' &&
                    req.headers.origin===origin && req.headers.upgrade?.toLowerCase()==='websocket')) ||
            (url.pathname.startsWith('/core/api/human-client') && (cloud?!layout.env.VCP_CORE_R3_DEVICE_ID:!fs.existsSync(path.dirname(host)+'/profile/enrollment.ready')))) {
            return head ? socket.destroy() : socket.writeHead(403).end();
        }
        const headers = { ...req.headers, 'x-forwarded-proto': 'https', 'x-forwarded-host': url.host, 'x-forwarded-for': address };
        const route = layout.pairedAdmin ?
            require('../../../apps/server/modules/modelConnections/adminIngress.cjs').routeProxy(req,url,headers,layout.pairedAdmin) :
            (url.pathname.startsWith('/AdminPanel') ? 'legacy':'core');
        if(route==='deny'||(layout.pairedAdmin && route==='legacy'))
            return head ? socket.destroy() : socket.writeHead(403).end();
        const target=route==='legacy'?port+1:port;
        const back = http.request({ host: address, port: target, method: req.method, path: url.pathname + url.search, headers });
        back.on('error', () => head || socket.headersSent ? socket.destroy() : socket.writeHead(502).end());
        socket.on('close', () => back.destroy());
        back.on('response', response => {
            if (head) {
                socket.end('HTTP/1.1 ' + response.statusCode + ' Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
                return response.destroy();
            }
            socket.writeHead(response.statusCode, response.headers);
            response.on('error', () => socket.destroy()).pipe(socket);
        });
        if (!head) return req.pipe(back);
        back.on('upgrade', (response, remote, remainder) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\n');
            for (const [name,value] of Object.entries(response.headers)) socket.write(name + ': ' + value + '\r\n');
            socket.write('\r\n');
            if (head.length) remote.write(head);
            if (remainder.length) socket.write(remainder);
            socket.on('error', () => remote.destroy()).on('close', () => remote.destroy());
            remote.on('error', () => socket.destroy()).on('close', () => socket.destroy());
            remote.pipe(socket).pipe(remote);
        });
        back.end();
    }
    front.on('request', forward).on('upgrade', forward);
    front.listen(tls, address);
    return () => { front.close(); for (const s of sockets) s.destroy(); };
}

async function start() {
    (cloud?require('../../cloud/volumes.cjs'):require('./volumes.cjs')).assertData(path.dirname(host));
    fs.mkdirSync(host, { recursive: true });
    if (fs.realpathSync(host) !== host || fs.statSync(host).uid !== process.getuid() || fs.statSync(host).mode & 0o077)
        throw Error('Private host directory required');
    const fd = fs.openSync(host + '/lock', fs.constants.O_CREAT | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    execFileSync('/usr/bin/flock', ['-n','3'], { stdio: ['ignore','ignore','ignore',fd] });
    if(cloud)signing.verifyOriginal();
    const vault = await require('./prepare.cjs')();
    const layout=signing.layout(process.env.R3_SIGNING_BLOCKED);
    const child = launch(vault,layout);
    child.stdin.on('error',()=>{});
    process.on('message',msg=>{
        if(msg?.kind==='r3:status'&&!child.stdin.destroyed) {
            if(layout.authority)process.send({kind:'r3:status-result',id:msg.id,health:{authority:layout.authority}});
            else child.stdin.write(JSON.stringify(msg)+'\n');
        }
    });
    let close = () => {};
    let stopping=false;
    function stop() {
        if(stopping)return;
        stopping=true;
        close();
        child.stdin.end();
    }
    process.once('disconnect',stop);
    if(!process.connected)stop();
    process.once('SIGTERM', stop).once('SIGINT', stop);
    child.once('exit', (code, signal) => {
        process.off('disconnect',stop);
        if(process.connected)process.disconnect();
        close();
        fs.rmSync(vault, { recursive: true });
        if (cloud) console.error('R3_SANDBOX_EXIT', JSON.stringify({code, signal, stopping}));
        process.exitCode = code ?? (!cloud && signal === 'SIGTERM' ? 0 : 1);
    });
    require('node:readline').createInterface({ input: child.stdout }).on('line', line => {
        if (child.stdin.writableEnded) return;
        if(line==='ready') {
            close=proxy(layout);
            layout.start(child);
            console.log('Core ' + origin);
        } else {
            const msg=JSON.parse(line);
            if(!cloud && msg.kind==='registration-ready')signing.acknowledge(msg.fingerprint);
            if(msg.kind==='r3:status-result' && process.connected)process.send(msg);
        }
    });
}
module.exports={proxy};
if(require.main===module)start().catch(error => { console.error(error.message); process.exitCode = 1; });
