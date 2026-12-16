#!/bin/bash
# Only signed-off local build inputs. Never include the instance directory.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
stage=$(realpath -e "$1")
out=${2:?new delivery path required}
[[ $out = /* && ! -e "$out" && ! -e "$stage/state" && -f "$stage/FILES.sha256" ]]
test "$(cat "$stage/VERSION")" = "$(git rev-parse HEAD)"
git diff --quiet HEAD -- apps packages scripts
(cd "$stage"; sha256sum --quiet --check FILES.sha256)
mkdir -p "$out/安装包"
for name in 启动统一版 查看后台 停止统一版; do
    install -m700 scripts/unified/entry.sh "$out/$name.sh"
done
install -m700 scripts/unified/install.sh "$out/安装包/安装统一版.sh"
cp "$stage"/{VERSION,FILES.sha256} "$out/安装包/"
(cd "$out/安装包"
    tar --sort=name --owner=0 --group=0 --numeric-owner -C "$stage" -cf - . | zstd -q -T3 -4 -o Linux.tar.zst
    sha256sum VERSION FILES.sha256 Linux.tar.zst > Linux.sha256
    sha256sum --quiet -c Linux.sha256
)
