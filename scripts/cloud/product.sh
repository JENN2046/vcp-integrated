#!/bin/bash
set -euo pipefail
umask 077
ulimit -c 0
base=/mnt/datadisk0/r3-cloud-1216/next-1217
dir=$(dirname "$(realpath "$0")")
[[ "$dir" == "$base"/versions/* && "$(realpath "$base/current")" = "$dir" ]]
root=$base/state
bin=$dir/bin/node
unit=vcp-r3-cloudnext-1217.service
src=$dir/vcp-integrated/scripts/cloud
clean=(/usr/bin/env -i PATH="$dir/bin:/usr/bin:/bin" HOME="$root/home" LANG=C.UTF-8 TMPDIR="$root/tmp" TZ=Asia/Shanghai R3_CLOUD_INSTANCE=cloudnext R11_ROOT="$root" R11_TLS_PORT=20156 R11_HTTP_PORT=20157)
control(){ "${clean[@]}" "$bin" "$src/control.cjs" "$1"; }
# During restart backoff both file locks may be free while the unit still owns
# this release. The user manager also cancels that pending start on stop.
unloaded(){ [[ $(systemctl --user show "$unit" --property=LoadState --value) == not-found ]]; }
cd "$dir"
case "${1:-status}" in
 status|models|probe|pair|client-info|volumes) control "$1";;
 bind)
    exec 8>"$root/runtime/instance.lock"
    flock -n 8 || { echo 'Stop this instance before binding.' >&2; exit 1; }
    unloaded || { echo 'Stop this instance before binding.' >&2; exit 1; }
    control bind;;
 start)
    if control status >/dev/null;then control status;exit;fi
    control volumes >/dev/null
    systemd-run --user --quiet --collect --unit="$unit" -p Type=exec -p Nice=10 -p CPUQuota=120% -p MemoryHigh=850M -p MemoryMax=1200M -p MemorySwapMax=0 -p TasksMax=256 -p KillMode=mixed -p TimeoutStopSec=60 -p SendSIGKILL=no \
        -p Restart=on-failure -p RestartSec=10s -p StartLimitIntervalSec=15min -p StartLimitBurst=3 \
        -p UMask=0077 -p LimitCORE=0 -p WorkingDirectory="$dir" -p StandardOutput="append:$root/logs/daemon.log" -p StandardError="append:$root/logs/daemon.log" /usr/bin/flock --no-fork --nonblock "$root/runtime/instance.lock" "${clean[@]}" "$bin" "$src/daemon.cjs"
    for ((i=0;i<90;i++));do
        sleep 1
        if control status >/dev/null;then control status;exit;fi
        if unloaded;then break;fi
    done
    echo 'Core not ready. Check the private instance logs.' >&2;exit 1;;
 stop)
    # Cancel a queued restart through the manager, even when the socket is gone.
    if ! unloaded;then systemctl --user stop --no-block "$unit" || unloaded;fi
    control data >/dev/null
    for ((i=0;i<120;i++));do
        if unloaded && flock -n "$root/runtime/instance.lock" true && flock -n "$root/host/lock" true;then
            printf '{"core":"offline","root":"%s"}\n' "$root";exit
        fi
        sleep .5
    done
    echo 'Still busy. No forced termination.' >&2;exit 1;;
 *) exit 2;;
esac
