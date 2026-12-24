#!/usr/bin/env bash
# Guest-side QA only. Never exported into the product.
set -euo pipefail
umask 077
[[ $(hostname) == r3-open-qa && $(id -un) == lab && $(id -u) == 1601 ]]
export DISPLAY=:91 XAUTHORITY=/run/user/1601/r3-open.xauth
base=/srv/r3data/private/product
case ${1:-} in
 screen)
  [[ ! -e $XAUTHORITY ]]
  touch "$XAUTHORITY"
  printf 'add :91 . %s\n' "$(mcookie)" | xauth -f "$XAUTHORITY" -q
  systemd-run --user -u r3-open-x11 Xvfb :91 -screen 0 1650x1100x24 -nolisten tcp -auth "$XAUTHORITY"
  for ((n=0;n<30;n++));do xdpyinfo >/dev/null 2>&1 && break; sleep .2; done
  xdpyinfo | grep dimensions
  systemd-run --user -u r3-open-wm --setenv=DISPLAY="$DISPLAY" --setenv=XAUTHORITY="$XAUTHORITY" openbox
  ;;
 start)
  [[ -S /run/user/1601/cold3-model.sock && -f "$base/.cold3" ]]
  cd "$base/current"
  dir=$(pwd -P)
  ulimit -c 0
  setsid -f /usr/bin/env -i PATH="$dir/bin:/usr/bin:/bin" LANG=C.UTF-8 HOME="$base/state/home" \
      DISPLAY="$DISPLAY" XAUTHORITY="$XAUTHORITY" R11_ROOT="$base/state" R11_DESKTOP="$dir/linux-unpacked" \
      R11_TEST_PORT=19951 "$dir/bin/node" vcp-integrated/scripts/unified/run.cjs \
      </dev/null >>"$base/state/launcher.log" 2>&1
  ;;
 status|stop) exec "$base/current/product.sh" "$1" ;;
 exec) shift; export PATH="$base/current/bin:$PATH"; exec "$@" ;;
 *) echo 'screen | start | status | stop | exec command' >&2; exit 2 ;;
esac
