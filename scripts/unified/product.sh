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
c.on('error',e=>{if(['ENOENT','ECONNREFUSED'].includes(e.code))console.log('隔离版未运行。');else throw e});
c.on('data',data=>{
    c.end();
    if(action!=='stop'){
        let h;
        try{h=JSON.parse(data)}catch{console.log('统一隔离版状态暂不可用。');return}
        const a=h.responsibilities;
        const mode=h.core!=='online'?'Core 离线':h.background?'仅后台在线':'桌面和 Core 在线';
        const trust={enrolled:'已登记', 'anchor-lost':'原信任锚不可用，禁止后台推进',unverified:'暂未核实'};
        console.log('VCP R3 统一隔离版 · '+mode+'\n签署身份 '+(trust[h.authority]||'请在桌面核对登记状态'));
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
if ! /usr/bin/env -i "${args[@]}" "$node" vcp-integrated/scripts/unified/run.cjs; then
    msg="隔离版启动或运行出错，请查看 $state/logs/launch.log 。不会重置消息和设备身份。"
    echo "$msg" >&2
    if [[ -x /usr/bin/zenity && ! -t 2 ]]; then /usr/bin/zenity --error --text="$msg" --title='VCP R3 统一 隔离版' --timeout=12 || :; fi
    exit 1
fi
