#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
out=${1:?new release folder}
[[ $out = /* && ! -e $out ]]
mkdir "$out"
bash scripts/unified/assemble.sh --headless "$out/bundle"
cp "$out"/bundle/{FILES.sha256,VERSION} scripts/cloud/install.sh "$out/"
(cd "$out"; tar -C bundle --sort=name --numeric-owner --owner=0 --group=0 -cf - . | zstd -q -T2 -4 -o cloud.tar.zst
sha256sum cloud.tar.zst FILES.sha256 VERSION install.sh > CLOUD.sha256)
