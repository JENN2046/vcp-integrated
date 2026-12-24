#!/bin/bash
# Start the isolated release from its own directory. Never inherit a daily
# profile, API key, pairing code, development switch or debug flag.
set -euo pipefail
umask 077
ulimit -c 0
dir=$(cd "$(dirname "$(realpath "$0")")" && pwd)
base=$(cd "$dir/../.." && pwd)
state="$base/state"
node="$dir/bin/node"
case "${1:-start}" in
 status|stop)
    exec /usr/bin/env -i PATH=/usr/bin:/bin "$node" - "$state" "$1" <<'JS'
const fs=require('node:fs'),net=require('node:net');
const [root,action]=process.argv.slice(2),path=root+'/runtime/control.sock';
const c=net.connect(path,()=>c.write(action));
c.on('error',e=>{
    if(!['ENOENT','ECONNREFUSED'].includes(e.code))throw e;
    let issue;
    try{issue=fs.readFileSync(root+'/runtime/last-start-issue','utf8')}catch{}
    console.log('隔离版未运行。'+(issue==='locked'?'上次未能解锁或核对原设备，请先恢复原密钥环。':
        issue==='original-data'?'原实例数据不完整，请核对挂载与原始资料。':''));
});
c.on('data',data=>{
    c.end();
    if(action!=='stop'){
        let h;
        try{h=JSON.parse(data)}catch{console.log('持久隔离版状态暂不可用。');return}
        const a=h.responsibilities;
        const mode=h.core!=='online'?'Core 离线':h.background?'仅后台在线':'桌面和 Core 在线';
        const trust={enrolled:'已核对原登记','not-enrolled':'尚未登记，请在桌面本人确认',
            revoked:'身份已撤销，原签署不再生效，请勿补签或重复登记',
            'anchor-lost':'原信任锚缺失，保留原资料，禁止重新登记',
            'identity-mismatch':'原身份或版本不匹配，请恢复原成套资料后重开',
            'volume-unavailable':'原持久卷未就绪，挂载原盘后完整重开',
            'volume-mismatch':'挂载来源不符，请核对原盘和 UUID',
            'volume-permissions':'原卷权限或归属异常，请恢复私有权限后重开',
            unverified:'无法核实，后台暂停，请核对原盘和登记'};
        console.log('VCP R3 持久隔离版 · '+mode+'\n签署身份 '+(trust[h.authority]||'请在桌面核对登记状态'));
        if(h.authority==='enrolled' && a==='unavailable')console.log('责任库不可用，已停止派工。原身份仍可自行撤权。请先核对原库。');
        if(a && typeof a==='object')console.log('接纳 '+a.accepted+' · 已暂停 '+a.paused+' · 已到期 '+a.expired+' · 待核 '+a.unconfirmed+' · 阻塞 '+a.blocked+
            (a.nextDue?'\n下次检查 '+new Date(a.nextDue).toLocaleString('zh-CN',{timeZone:'Asia/Taipei'}):''));
        console.log('隔离工程 '+h.workspace+'\n资料请投入长期责任卡片标明的对应子目录。');
        return;
    }
    const end=Date.now()+30000;
    const watch=setInterval(()=>{
        if(!fs.existsSync(path)){clearInterval(watch);console.log('隔离版已退出。');}
        else if(Date.now()>end){clearInterval(watch);console.error('请查看主窗口是否有未完成的操作。未强制停止。');process.exitCode=1}
    },250);
});
JS
    ;;
 start) ;;
 *) echo "Use start, status or stop" >&2; exit 2;;
esac
if [[ -z ${DISPLAY:-} ]]; then echo '请在 Jenn 的 Linux 图形桌面启动。' >&2; exit 2; fi
[[ -x "$dir/linux-unpacked/chrome-sandbox" && -u "$dir/linux-unpacked/chrome-sandbox" ]] || { echo '系统 Chrome 沙箱不可用。' >&2; exit 2; }
args=(PATH="$dir/bin:/usr/bin:/bin" LANG=C.UTF-8 HOME="$state/home" DISPLAY="$DISPLAY" R11_ROOT="$state" R11_DESKTOP="$dir/linux-unpacked")
if [[ -n ${XAUTHORITY:-} ]]; then args+=(XAUTHORITY="$XAUTHORITY"); elif [[ -f "$HOME/.Xauthority" ]]; then args+=(XAUTHORITY="$HOME/.Xauthority"); fi
cd "$dir"
if /usr/bin/env -i "${args[@]}" "$node" vcp-integrated/scripts/unified/run.cjs; then exit 0; else
    code=$?
    msg="隔离版启动或运行出错，请查看 $state/logs/launch.log 。不会重置消息和设备身份。"
    if [[ $code == 21 ]]; then msg="请解锁原隔离密钥环，核对原设备和密钥环文件。未启动 Core，不会重建身份。";fi
    if [[ $code == 23 ]]; then msg="原实例资料不完整，请核对原始数据盘。不会自动初始化替代库。";fi
    if [[ $code == 20 ]]; then msg="数据卷不可用或来源异常，请恢复本实例的原盘及私有权限后重开。";fi
    echo "$msg" >&2
    if [[ -x /usr/bin/zenity && ! -t 2 ]]; then /usr/bin/zenity --error --text="$msg" --title='VCP R3 持久隔离版' --timeout=12 || :; fi
    exit "$code"
fi
