#!/bin/bash
set -euo pipefail
umask 077
[[ "$(hostname)" == VM-0-12-ubuntu && "$(id -un)" == ubuntu ]]
base=/mnt/datadisk0/r3-cloud-1216
[[ "$(findmnt -n -o SOURCE -T "$base")" == /dev/vdb && $(realpath "$base") == "$base" && $(stat -c '%u:%a' "$base") == 1000:700 ]]
cd "$(dirname "$(realpath "$0")")"
sha256sum --quiet -c CLOUD.sha256
rev=$(cat VERSION)
[[ $rev =~ ^[0-9a-f]{40}$ ]]
for tool in systemd-run bwrap openssl flock zstd git;do command -v "$tool" >/dev/null;done
export TMPDIR=$base
stage=$(mktemp -d "$base/.stage.XXXXXXXX")
tar --zstd --no-same-owner -xf cloud.tar.zst -C "$stage"
cmp VERSION "$stage/VERSION"
cmp FILES.sha256 "$stage/FILES.sha256"
verify(){
    (cd "$1"; nice -n 15 ionice -c3 sha256sum --quiet -c FILES.sha256)
    env -i PATH=/usr/bin:/bin "$1/bin/node" -e 'let v=require(process.argv[1]);v.assertVolumes(v.root)' "$1/vcp-integrated/scripts/cloud/volumes.cjs"
}
verify "$stage"
for dir in "$base/versions" "$base/state" "$base/state/runtime" "$base/state/home" "$base/state/logs" "$base/state/tmp";do
    if [[ ! -e $dir ]];then mkdir -m700 "$dir";fi
    [[ -d $dir && "$(realpath "$dir")" == "$dir" && $(stat -c '%u:%a' "$dir") == 1000:700 ]]
done
exec 8>"$base/state/runtime/instance.lock"
flock -n 8 || exit 3
target=$base/versions/$rev
if [[ ! -e $target ]];then mv -T "$stage" "$target";else
    [[ ! -L "$target" ]]; cmp FILES.sha256 "$target/FILES.sha256"; verify "$target"
fi
[[ ! -e "$base/current" || -L "$base/current" ]]
ln -s "versions/$rev" "$base/.candidate-$$"
mv -Tf "$base/.candidate-$$" "$base/current"
echo "$rev"
