#!/bin/bash
# jenn-home only. The sole connection is to this private, locally pinned VM.
set -euo pipefail
umask 077
ulimit -c 0
root=/home/jenn/.local/share/r3-open-1217-experience
install=$(cd "$(dirname "$(realpath "$0")")/../Linux" && pwd -P)
ctl=$root/controller
g=$root/guest.sh
export PATH=/home/jenn/.nvm/versions/node/v24.22.1/bin:/usr/bin:/bin
cd "$root"
[[ -O $root && $(stat -c %a "$root") = 700 && -O $ctl && $(stat -c %a "$ctl") = 700 ]]
guest(){ "$g" jenn "$@"; }
show(){
    printf '%s\n' "$1"
    if [[ ! -t 1 && -n ${DISPLAY:-} ]]; then zenity --info --no-markup --title='诺宝 · 本机体验' --text="$1" || :; fi
}
fail(){ show "$1"; exit 1; }
is_up(){
    [[ -f guest.pid ]] || return 1
    local pid; pid=$(cat guest.pid)
    [[ $pid =~ ^[0-9]+$ && -O /proc/$pid ]] && grep -azqFx r3-experience "/proc/$pid/cmdline"
}
wait_up(){
    for n in {1..55}; do
        if [[ $(guest 'hostname; id -un' 2>/dev/null || :) = $'r3-experience\njenn' ]]; then return 0; fi
        sleep 1
    done
    fail '独立来宾没有就绪。请保留原盘和身份，核对状态。'
}
live(){ guest -O check -S "$ctl/$1.ctl" 2>/dev/null; }
disconnect(){
    if live "$1";then guest -O exit -S "$ctl/$1.ctl"; fi
}
tunnel(){
    local name=$1; shift
    if ! live "$name"; then
        # Stale paths after an earlier shutdown may remain in this private directory.
        for file in "$ctl/$name.ctl" "$ctl/$name.sock"; do
            if [[ -S $file && -O $file ]];then
                if ss -xlnH | grep -F "$file" >/dev/null;then fail '原转发仍在运行，请先完整停机。'; fi
                unlink "$file"
            fi
        done
        guest -fNM -S "$ctl/$name.ctl" -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ExitOnForwardFailure=yes "$@"
    fi
}
model(){
    local script="$install/宿主模型通道/managed-channel.cjs"
    if ! [[ -S $ctl/newapi.sock ]] || ! ss -xlnH | grep -F "$ctl/newapi.sock" >/dev/null; then
        (cd "$install"; grep -F '  ./宿主模型通道/' SHA256SUMS | sha256sum --check --quiet)
        if [[ -S $ctl/newapi.sock && -O $ctl/newapi.sock ]];then unlink "$ctl/newapi.sock"; fi
        setsid /usr/bin/env -i PATH="$PATH" HOME="$ctl" node "$script" "$ctl" 9>&- </dev/null >>"$ctl/relay.log" 2>&1 &
        echo "$!" >"$ctl/relay.pid"
        for n in {1..20};do [[ -S "$ctl/newapi.sock" ]] && break; sleep .2; done
        [[ -S "$ctl/newapi.sock" ]] || fail '受管模型通道暂不可用。'
    fi
    if ! live model; then
        guest 'set -eu; p=/run/user/1741/cold3-model.sock; if [ -S "$p" ];then
          test "$(stat -c %u "$p")" = 1741
          sockets=$(ss -xln)
          if printf "%s\n" "$sockets"|grep -Fq "$p";then exit 1;fi
          unlink "$p"
        fi'
        tunnel model -R /run/user/1741/cold3-model.sock:"$ctl/newapi.sock"
    fi
    guest 'curl -fsS --unix-socket /run/user/1741/cold3-model.sock http://localhost/v1/models >/dev/null'
}
stop_links(){
    disconnect display
    disconnect model
    if [[ -f $ctl/relay.pid ]];then
        local pid; pid=$(cat "$ctl/relay.pid")
        if [[ $pid =~ ^[0-9]+$ && -O /proc/$pid ]] && grep -azqFx "$ctl" "/proc/$pid/cmdline" &&
           grep -azqFx "$install/宿主模型通道/managed-channel.cjs" "/proc/$pid/cmdline";then
            kill -TERM "$pid"
        fi
    fi
}
view(){
    local viewer=$root/viewer
    exec 9>&-
    exec /usr/bin/env -i PATH=/usr/bin:/bin DISPLAY="$DISPLAY" LANG=C.UTF-8 XAUTHORITY="${XAUTHORITY:-$HOME/.Xauthority}" \
        HOME="$viewer/home" LD_LIBRARY_PATH="$viewer/usr/lib/x86_64-linux-gnu" \
        "$viewer/usr/bin/xtigervncviewer" -SecurityTypes None -SendClipboard=0 -AcceptClipboard=0 \
        -SendPrimary=0 -SetPrimary=0 -ReconnectOnError=0 -RemoteResize=1 "$ctl/display.sock"
}
exec 9>"$ctl/action.lock"
flock -n 9 || fail '另一项启动或停机操作尚在处理，请稍后查看状态。'
# Child services must never inherit the action lock.
case ${1:-} in
    status)
        is_up || { show '体验来宾已关闭。'; exit 0; }
        show "$(guest './desktop status')" ;;
    start|view|editor)
        [[ -n ${DISPLAY:-} ]] || fail '请在本机图形桌面中打开。'
        if ! is_up;then
            if [[ -f guest.pid ]];then fail '上次启动记录仍在，请先核对独立来宾，勿重建原盘。'; fi
            "$g" start 9>&-
        fi
        wait_up
        guest './desktop screen'
        tunnel display -L "$ctl/display.sock":/run/user/1741/desktop.sock 9>&-
        if [[ $1 == start ]];then
            model 9>&-
            guest './desktop start'
        elif [[ $1 == editor ]];then
            guest './desktop editor'
        fi
        view ;;
    stop)
        if is_up;then
            guest './desktop stop' || fail '产品还没有完整退出，请先核对窗口。'
            guest './desktop idle' || fail '请先保存并关闭来宾记事本，确认产品已退出后再停机。'
            stop_links
            "$g" provision 'set -eu; test "$(hostname)" = r3-experience; test "$(id -un)" = provision; sudo -n systemctl poweroff'
            for n in {1..45};do [[ ! -f guest.pid ]] && break; sleep 1;done
            [[ ! -f guest.pid ]] || fail '来宾仍在停机，请保留原盘并稍后查看状态。'
        else
            stop_links
        fi
        show '体验来宾已关闭。' ;;
    *) exit 2 ;;
esac
