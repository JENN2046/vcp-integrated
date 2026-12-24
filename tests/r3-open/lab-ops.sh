#!/usr/bin/env bash
# 2026-12-17 synthetic acceptance guest only. No production or personal profiles.
set -euo pipefail
umask 077
ulimit -c 0
cd "$(dirname "$(realpath "$0")")/../.."
export R3_LAB=/dev/shm/r3-open-1217-lab R3_DISKS=/home/jenn/.codex/worktrees/r3-open-1217-lab/test-volumes
export PATH=/home/jenn/.nvm/versions/node/v24.22.1/bin:/usr/bin:/bin
test "$(stat -c %a "$R3_LAB")" = 700 && test -O "$R3_LAB" || exit 1
export R3_DEPENDENCIES=$(realpath ../../r3-next-1217/vcp-integrated)
export R11_NATIVE_DIR=$(realpath ../../r3-cold-1216/vcp-integrated/apps/desktop)
export R3_ASSET_SHA256=/home/jenn/Documents/Codex/2026-12-16/R3-持久可信身份与整机重启恢复-Linux/安装包/FILES.sha256
src=/home/jenn/.codex/worktrees/r3-open-1217/vcp-integrated
guest(){ bash tests/r3-open/lab-guest.sh "$@"; }
model="$R3_LAB/model"
control="$model/ssh.sock"
cmd=${1:?package|install|check|up|link|unlink|shutdown|lab}
shift
case "$cmd" in
 package|install)
  rev=$(git -C "$src" rev-parse --verify "${1:-HEAD}^{commit}")
  git -C "$src" merge-base --is-ancestor 86e6bdb1 "$rev"
  out="$R3_LAB/$rev"
  if [[ "$cmd" == package ]]; then
    [[ ! -e $out ]]
    test "$(df -BM /dev/shm --output=avail |tail -1 |tr -dc 0-9)" -gt 8500
    nice -n 10 bash tests/r3-open/lab-package.sh "$src" "$rev" "$out"
    echo "$out/release"
  else
    # The compressed upload goes to the disposable system volume, never to the data volume.
    [[ "$(cat "$out/release/安装包/VERSION")" = "$rev" ]]
    (cd "$out/release"; sha256sum --quiet -c SHA256SUMS)
    guest lab 'hostname; id -un; test "$(hostname)" = r3-open-qa && test "$(id -un)" = lab'
    if ! guest lab "test -f release-$rev/SHA256SUMS"; then
      test "$(df -BM "$R3_DISKS" --output=avail |tail -1 |tr -dc 0-9)" -gt 3000
      tar -C "$out/release" -cf - . | guest lab "set -eu; umask 077; mkdir release-$rev; tar -C release-$rev -xf -"
    fi
    guest lab "set -eu; cd release-$rev; sha256sum --quiet -c SHA256SUMS; bash 安装包/安装持久版.sh; cd /srv/r3data/private/product/current; test \"\$(cat VERSION)\" = $rev; cat VERSION; bin/node -v; test -u linux-unpacked/chrome-sandbox; sha256sum --quiet -c FILES.sha256"
  fi ;;
 lab) guest lab "$@" ;;
 check)
  guest lab 'set -eu; hostname; id -un; ./qa exec xdpyinfo | grep dimensions; curl -fsS --unix-socket /run/user/1601/cold3-model.sock http://localhost/v1/models; echo; findmnt -n -o TARGET,SOURCE,FSTYPE /srv/r3data; findmnt -n -o TARGET,SOURCE,FSTYPE /srv/r3anchor; date -Is'
  guest lab -O check -o ControlPath="$control"
  df -h "$R3_DISKS" /dev/shm ;;
 up)
  guest start
  for n in {1..60}; do
     if guest lab 'hostname; id -un; test "$(hostname)" = r3-open-qa && test "$(id -un)" = lab' 2>/dev/null; then
        guest lab './qa screen'
        echo "Reconnect the model with link."
        exit 0
     fi
     sleep 4
  done
  exit 1 ;;
 link)
  [[ ! -e $control && ! -e "$model/newapi.sock" ]]
  guest lab 'set -eu; p=/run/user/1601/cold3-model.sock; if [ -S "$p" ];then
    test "$(stat -c %u "$p")" = 1601
    sockets=$(ss -xln)
    if printf "%s\n" "$sockets"|grep -Fq "$p"; then exit 1; fi
    unlink "$p"
  fi; test ! -e "$p"'
  setsid node "$src/scripts/unified/managed-channel.cjs" "$model" </dev/null >>"$model/channel.log" 2>&1 &
  echo "$!" >"$model/host.pid"
  for n in {1..15};do [[ -S "$model/newapi.sock" ]] && break; sleep .2; done
  [[ -S "$model/newapi.sock" ]]
  guest lab -fN -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -o ControlMaster=yes -o ControlPath="$control" -R /run/user/1601/cold3-model.sock:"$model/newapi.sock"
  ;;
 unlink)
  if [[ -S "$control" ]]; then guest lab -O exit -o ControlPath="$control"; fi
  sleep 1
  if [[ -S "$model/newapi.sock" ]]; then
    pid=$(cat "$model/host.pid")
    [[ $pid =~ ^[0-9]+$ ]]
    grep -azqFx "$model" "/proc/$pid/cmdline"
    grep -azq 'managed-channel.cjs$' "/proc/$pid/cmdline"
    kill -TERM "$pid"
  fi ;;
 shutdown)
  [[ ! -S "$control" && ! -S "$model/newapi.sock" ]]
  guest lab 'set -eu; hostname; id -un; cd /srv/r3data/private; if [ -d product/state ];then test ! -S product/state/runtime/control.sock; for lock in product/state/runtime/launcher.lock product/state/host/lock; do if [ -f "$lock" ];then flock -n "$lock" true; fi; done; fi'
  guest provision 'set -eu; hostname; id -un; test "$(hostname)" = r3-open-qa; test "$(id -un)" = provision; sudo -n systemctl poweroff'
  for n in {1..40};do [[ ! -e "$R3_LAB/guest.pid" ]] && break; sleep 1; done
  [[ ! -e "$R3_LAB/guest.pid" ]]
  echo 'Guest stopped.' ;;
 *) exit 2 ;;
esac
