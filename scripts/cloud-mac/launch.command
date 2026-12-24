#!/bin/bash
# Install beside the operator's private connection helper on the designated Mac.
set -euo pipefail
umask 077
cd "$HOME/R3-CloudNext"
app="$PWD/candidate/output/installed/VCP Integrated CloudNext.app"
info="$app/Contents/Info.plist"
[[ "$(hostname)" = jenndeMac-Mini.local && "$(id -un)" = jenn && "$(uname -m)" = arm64 ]]
[[ "$PWD" = "$(pwd -P)" && -d "$app" && ! -L "$app" ]]
[[ "$(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$info")" = local.vcp.jenn.cloudnext ]]
/usr/bin/codesign --verify --deep --strict "$app"
echo 'R3 Next 隔离 · 腾讯开发机。请从菜单栏「R3 Next」选择「退出」。关闭聊天窗口只会隐藏窗口。'
close_connection_if_idle() {
    # A second open or an interrupted wait must not disconnect an active app.
    local count
    count=$(/bin/ps -axo comm= | /usr/bin/awk -v prefix="$app/Contents/MacOS/" 'index($0,prefix)==1{n++} END{print n+0}') || return 1
    if [[ "$count" == 0 ]]; then
        /bin/bash ./连接腾讯隔离版.sh stop
    fi
}
trap close_connection_if_idle EXIT
if ! /bin/bash ./连接腾讯隔离版.sh start; then
    echo '未能连接隔离服务。请核对本次专属通道有效期及服务器状态，不要改用日用地址。'
    exit 1
fi
# Wait for the actual application exit. Never stop a running client or the remote Core.
/usr/bin/open -W "$app"
