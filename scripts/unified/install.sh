#!/bin/bash
# R3 统一 private desktop only. Install alongside existing programs and leave data in place.
set -euo pipefail
umask 077
cd "$(dirname "$(realpath "$0")")"
[[ $EUID != 0 && $(uname -m) == x86_64 ]]
base="$HOME/.local/opt/vcp-unified-r3"
[[ "$base" = /* && "$base" != *','* && "${#base}" -lt 72 ]] || exit 2
for tool in bwrap openssl zstd gnome-keyring-daemon dbus-run-session flock; do command -v "$tool" >/dev/null;done
test -u /opt/google/chrome/chrome-sandbox
mkdir -p "$base"
[[ -O "$base" && "$(realpath "$base")" == "$base" && ! -L "$base" ]]
if [[ ! -f "$base/.unified3" ]]; then
    [[ -z $(ls -A "$base") ]] || { echo '目标目录已有其他内容，保留原状。' >&2;exit 2; }
    printf 'VCP Integrated R3 统一\n' > "$base/.unified3"
fi
mkdir -p "$base/versions" "$base/state/runtime"
exec 8>"$base/state/runtime/launcher.lock"
flock -n 8 || { echo '请先正常退出 R3 统一，运行中的版本未改变。' >&2;exit 2; }
sha256sum --quiet -c Linux.sha256
revision=$(cat VERSION)
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
target="$base/versions/$revision"
if [[ ! -e "$target" ]];then
    work=$(mktemp -d "$base/versions/.install.XXXXXXXX")
    tar --zstd -xf Linux.tar.zst --no-same-owner -C "$work"
    [[ "$(cat "$work/VERSION")" == "$revision" ]]
    cmp "$work/FILES.sha256" FILES.sha256
    (cd "$work" && sha256sum --quiet -c FILES.sha256)
    mv -T "$work" "$target"
else
    [[ -d "$target" && ! -L "$target" ]]
    cmp "$target/FILES.sha256" FILES.sha256
    (cd "$target" && sha256sum --quiet -c FILES.sha256)
fi
test "$(readlink "$target/linux-unpacked/chrome-sandbox")" = /opt/google/chrome/chrome-sandbox
[[ ! -e "$base/current" || -L "$base/current" ]]
ln -s "versions/$revision" "$base/.active-$$"
mv -Tf "$base/.active-$$" "$base/current"
printf 'R3 统一 已校验并就绪。\n%s\n' "$base/current/product.sh"
