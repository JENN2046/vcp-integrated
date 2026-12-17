'use strict';
// Run both native entry points in the same mount namespace. Keep child
// output on stderr (private log), reserving stdout for startup readiness.
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
let ready = 0, stopping = false;
function launch(file, marker) {
    const worker = spawn(process.execPath, [file], { stdio: file==='server.js' ? ['ignore','pipe',2,3,'ipc'] : ['ignore','pipe',2] });
    const lines = createInterface({ input: worker.stdout });
    lines.on('line', line => {
        console.error(line);
        if (marker && line.includes(marker)) {
            marker = null;
            if (++ready === 2 && !stopping) console.log('ready');
        }
    });
    worker.once('exit', (code, signal) => {
        console.error('R3_SERVICE_EXIT', JSON.stringify({file, code, signal, stopping}));
        if (!stopping) {
            process.exitCode = code ?? 1;
            stop();
        } else if (code !== 0 && !(file === 'adminServer.js' && signal === 'SIGTERM')) {
            process.exitCode = code ?? 1;
        }
    });
    return worker;
}
const core = launch('server.js', '中间层服务器正在监听端口 ' + process.env.PORT);
const admin = launch('adminServer.js', '管理面板独立进程已启动，监听端口 ' + (Number(process.env.PORT) + 1));
function stop() {
    if (stopping) return;
    stopping = true;
    process.stdin.destroy();
    admin.kill('SIGTERM');
    core.kill('SIGTERM');
}
core.on('message',message=>{
    if (['registration-ready','r3:status-result'].includes(message?.kind)) console.log(JSON.stringify(message));
});
createInterface({input:process.stdin}).on('line',line=>{
    if(!stopping && core.connected) core.send(JSON.parse(line));
});
// bwrap itself does not forward SIGTERM. The outer launcher owns this pipe.
process.stdin.once('end', stop).resume();
