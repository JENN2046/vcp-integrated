#!/bin/bash
# Package a clean developer checkout. The remote archive is also the code rollback source.
set -euo pipefail
umask 077
here=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
src=$(cd "$here/../.." && pwd -P)
export PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$PATH"
remote=(ssh -F "$HOME/.ssh/config" -o BatchMode=yes -o ConnectTimeout=10 duannao2)
mode=${1:-check}
if [[ $mode == check || $mode == switch || $mode == deploy ]]; then
    expected=$(<"$here/host/hostname")
    [[ $expected =~ ^[a-zA-Z0-9.-]+$ ]]
    target='test "$(hostname):$(id -un)" = '"$expected"':admin && cd vcp-integrated-core'
fi
case "$mode" in
 check) exec "${remote[@]}" "$target && python3 switch.py check";;
 switch) hash=${2:?archived package sha256}; [[ $hash =~ ^[0-9a-f]{64}$ ]]; exec "${remote[@]}" "$target && python3 switch.py $hash";;
 pack|deploy) ;;
 *) echo 'usage: update.sh check|pack|deploy|switch SHA256'; exit 1;;
esac
cd "$src"
test -z "$(git status --porcelain -- apps packages scripts)"
test "$(git branch --show-current)" = codex/r3-use-1219
rev=$(git rev-parse HEAD)
out="$src/.artifacts/duannao2"
mkdir -p "$out"
test "$(node -p 'process.versions.node.split(".")[0]')" = 24
temp=$(mktemp -d "$out/build.XXXXXXXX")
trap 'rm -rf -- "$temp"' EXIT
bash scripts/unified/assemble.sh --headless "$temp/bundle"
cd "$temp/bundle"
test "$(cat VERSION)" = "$rev"
sha256sum -c --quiet FILES.sha256
# Only the host tree is needed. Node 24 is installed on duannao2.
exclude=vcp-integrated/apps/server/Plugin/VSearch/testgrouding/test.env
test -f vcp-integrated/apps/server/AdminPanel-Vue/dist/index.html
# A deployable Core must carry the real native catalog and runtime switch.
node -e 'const root="./vcp-integrated/apps/";
const defaults=require(root+"desktop/modules/defaults/VCPChatTarven.official.json");
const fc=require(root+"server/modules/hostedNativeFc");
if(defaults.version!==3 || !defaults.rules?.length || !fc.HOSTED_NATIVE_FC_RULE.runtimeSwitch ||
    typeof require(root+"server/core/tavernAuthoring").TavernAuthoring.prototype.ensureDeployed!=="function") process.exit(1)'
test -f vcp-integrated/apps/server/Plugin/NativeSync/mobile-dist/index.html
if find vcp-integrated -type f ! -path "$exclude" \( -name '*.env' -o -name '.env' -o -name '.npmrc' -o -name '*.pem' -o -name '*.key' -o -name '*.p12' -o -name '*.sqlite' -o -name '*.db' -o -name 'credentials.json' -o -name 'token.json' \) -print -quit | grep -q .; then echo "Review private file in assembly"; exit 2; fi
node -e 'process.chdir("vcp-integrated/apps/server");const req=require("node:module").createRequire(process.cwd()+"/server.js");req("better-sqlite3")(":memory:").close();req("sharp");req("./core/store");req("./rust-vexus-lite/vexus-lite.linux-x64-gnu.node")'
tar --exclude="$exclude" --sort=name --owner=0 --group=0 --numeric-owner --mtime=@0 -cf - vcp-integrated VERSION | gzip -1n > "$temp/package.tgz"
hash=$(sha256sum "$temp/package.tgz" |cut -d' ' -f1)
echo "$rev $hash"
if [[ $mode == pack ]]; then
    mv -n "$temp/package.tgz" "$out/$hash.tgz"
    echo "$hash  $out/$hash.tgz" | sha256sum -c -
    exit 0
fi
"${remote[@]}" "$target && python3 switch.py check"
scp -F "$HOME/.ssh/config" -o BatchMode=yes "$temp/package.tgz" "duannao2:vcp-integrated-core/incoming/$hash.part"
"${remote[@]}" "set -e; $target || exit 1; echo '$hash  incoming/$hash.part' |sha256sum -c -; mv -n incoming/$hash.part releases/$hash.tgz; python3 switch.py $hash; node probe.cjs full"
