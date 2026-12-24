#!/bin/bash
# These three local shortcuts live beside the delivery. They never register
# a protocol handler, auto-start session or global desktop entry.
set -eu
umask 077
base="/srv/r3data/private/product"
app="$base/current/product.sh"
show(){
    if [ -t 1 ] || [ -z "${DISPLAY:-}" ] || [ ! -x /usr/bin/zenity ]; then
        printf '%s\n' "$1"
    else
        /usr/bin/zenity --info --no-markup --title='诺宝 · R3 持久隔离版' --width=510 --text="$1" || :
    fi
}
if [[ ! -x "$app" || ! -f "$base/.cold3" ]]; then
    show '原数据盘或持久隔离版未就绪，请先核对挂载。不要在空挂载点重装。'
    exit 1
fi
case "${0##*/}" in
    启动持久版.sh)
        test -n "${DISPLAY:-}" || { show '请在 Linux 图形桌面中启动。'; exit 1; }
        exec /usr/bin/setsid -f "$app" start </dev/null >>"$base/state/launcher.log" 2>&1 ;;
    查看后台.sh) action=status ;;
    停止持久版.sh) action=stop ;;
    *) exit 2 ;;
esac
code=0
message=$("$app" "$action" 2>&1) || code=$?
show "$message"
exit "$code"
