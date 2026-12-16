#!/bin/bash
# R3 持久 private desktop only. Install alongside existing programs and leave data in place.
set -euo pipefail
umask 077
cd "$(dirname "$(realpath "$0")")"
[[ $EUID != 0 && $(uname -m) == x86_64 ]]
base="/srv/r3data/private/product"
[[ "$base" = /* && "$base" != *','* && "${#base}" -lt 72 ]] || exit 2
for tool in gdbus bwrap openssl zstd gnome-keyring-daemon dbus-run-session flock; do command -v "$tool" >/dev/null;done
test -u /opt/google/chrome/chrome-sandbox
# Before creating even an empty application path, verify the real data volume.
sha256sum --quiet -c Linux.sha256
check=$(mktemp -d)
trap 'unlink "$check/node" 2>/dev/null || :; unlink "$check/volumes.cjs" 2>/dev/null || :; rmdir "$check" 2>/dev/null || :' EXIT
tar --zstd -xf Linux.tar.zst -C "$check" --strip-components=2 ./bin/node
tar --zstd -xOf Linux.tar.zst ./vcp-integrated/scripts/unified/host/volumes.cjs > "$check/volumes.cjs"
for file in bin/node vcp-integrated/scripts/unified/host/volumes.cjs;do
    hash=$(awk -v name="./$file" '$2==name{print $1}' FILES.sha256)
    [[ $hash == "$(sha256sum "$check/${file##*/}"|cut -d' ' -f1)" ]]
done
"$check/node" -e 'try{require(process.argv[1]).assertData(process.argv[2])}catch(e){console.error(e.message);process.exit(20)}' "$check/volumes.cjs" "$base/state"
mkdir -p "$base"
[[ -O "$base" && "$(realpath "$base")" == "$base" && ! -L "$base" ]]
if [[ ! -f "$base/.cold3" ]]; then
    [[ -z $(ls -A "$base") ]] || { echo '目标目录已有其他内容，保留原状。' >&2;exit 2; }
    printf 'VCP Integrated R3 持久\n' > "$base/.cold3"
fi
mkdir -p "$base/versions" "$base/state/runtime"
exec 8>"$base/state/runtime/launcher.lock"
flock -n 8 || { echo '请先正常退出 R3 持久，运行中的版本未改变。' >&2;exit 2; }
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
printf 'R3 持久 已校验并就绪。\n%s\n' "$base/current/product.sh"
