#!/bin/bash
# These three local shortcuts live beside the delivery. They never register
# a protocol handler, auto-start session or global desktop entry.
set -eu
umask 077
base="$HOME/.local/opt/vcp-unified-r3"
app="$base/current/product.sh"
show(){
    if [ -t 1 ] || [ -z "${DISPLAY:-}" ] || [ ! -x /usr/bin/zenity ]; then
        printf '%s\n' "$1"
    else
        /usr/bin/zenity --info --no-markup --title='诺宝 · R3 统一隔离版' --width=510 --text="$1" || :
    fi
}
if [[ ! -x "$app" || ! -f "$base/.unified3" ]]; then
    show '未找到统一隔离版，请先运行交付目录中安装包内的安装脚本。'
    exit 1
fi
case "${0##*/}" in
    启动统一版.sh)
        test -n "${DISPLAY:-}" || { show '请在 Linux 图形桌面中启动。'; exit 1; }
        exec /usr/bin/setsid -f "$app" start </dev/null >>"$base/state/launcher.log" 2>&1 ;;
    查看后台.sh) action=status ;;
    停止统一版.sh) action=stop ;;
    *) exit 2 ;;
esac
code=0
message=$("$app" "$action" 2>&1) || code=$?
show "$message"
exit "$code"
