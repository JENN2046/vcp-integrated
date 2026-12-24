#!/usr/bin/env bash
# Build in a fresh scratch directory. Use only the approved dependency / binary inputs.
set -euo pipefail
umask 077
ulimit -c 0
src=${1:?absolute source tree}
rev=${2:?full commit id}
out=${3:?fresh output path}
deps=${R3_DEPENDENCIES:?matching Linux dependency tree}
assets=${R11_NATIVE_DIR:?verified desktop binaries}
manifest=${R3_ASSET_SHA256:?original package FILES.sha256}
[[ $src = /* && $out = /* && ! -e $out && $rev =~ ^[0-9a-f]{40}$ ]]
[[ $(node --version) == v24.22.1 ]]
[[ $(cat "$deps/apps/desktop/node_modules/electron/dist/version") == 44.9.3 ]]
mkdir "$out"
export TMPDIR="$out/tmp" HOME="$out/home" R11_STAGE="$out/desktop"
mkdir "$HOME" "$TMPDIR"
git clone -q --no-checkout --shared "$src" "$out/src"
cd "$out/src"
git checkout --quiet --detach "$rev"
git diff --exit-code dad114fe "$rev" -- apps/desktop/{audio_engine,rust_*,VCPDistributedServer/Plugin/{CodeSearcher,ProjectForge},package-lock.json} apps/server/{AdminPanel-Vue,package-lock.json,Plugin/FileOperator/package-lock.json} apps/mobile/package-lock.json apps/server/{rust-vexus-lite,Plugin/CodeSearcher,Plugin/DailyNoteSearcher} >"$out/native-change.log"
for rel in apps/{desktop,server}/package-lock.json apps/server/Plugin/FileOperator/package-lock.json; do
    cmp "$deps/$rel" "$rel"
done
(
  cd "$assets"
  sed -n 's@^\([0-9a-f]*  \)\./linux-unpacked/resources/app.asar.unpacked/@\1@p' "$manifest" | \
    grep -E '^(.*  )(audio_engine/bin/linux-x64/audio_server|rust_assistant_engine/runtime/assistant_core_server-Linux-X64/assistant_core_server|VCPDistributedServer/Plugin/(ProjectForge/bin/linux-x64/projectforge_indexer|CodeSearcher/CodeSearcher-x86_64-unknown-linux-gnu)|rust_voice_input_engine/runtime/linux-x64/vcp_voice_input_engine|node_modules/(hnswlib-node|node-pty)/(build/Release/(addon|pty)|bin/linux-x64-149/[^/]+)\.node)$' > "$out/desktop-native.sha256"
  [[ $(wc -l <"$out/desktop-native.sha256") == 9 ]]
  sha256sum --check "$out/desktop-native.sha256"
)
(
  cd "$deps"
  sed -n 's@^\([0-9a-f]*  \)\./vcp-integrated/@\1@p' "$manifest" | \
    grep -E '  apps/(desktop/(modules/services/chatDataService/bin/linux-x64/|VCPDistributedServer/Plugin/ProjectForge/bin/linux-x64/projectforge_indexer)|server/(rust-vexus-lite/vexus-lite.linux-x64-gnu.node|Plugin/(CodeSearcher/CodeSearcher|DailyNoteSearcher/DailyNoteSearcher)-x86_64-unknown-linux-gnu|AdminPanel-Vue/dist/))' > "$out/runtime-native.sha256"
  [[ $(wc -l <"$out/runtime-native.sha256") -ge 7 ]]
  sha256sum --quiet --check "$out/runtime-native.sha256"
)
for rel in apps/desktop/node_modules apps/server/{node_modules,Plugin/FileOperator/node_modules}; do
    mkdir -p "$rel"
    rsync -a --exclude=.cache --exclude=.env --exclude=.npmrc "$deps/$rel/" "$rel/"
done
while read -r hash rel;do install -D -m700 "$deps/$rel" "$rel"; done <"$out/runtime-native.sha256"
for rel in apps/server/node_modules/@vcp/{core-rules,native-history-window} apps/desktop/node_modules/@vcp/core-rules;do
    [[ $(realpath -e "$rel") = "$out/src/"* ]]
    realpath -e "$rel"
done
mobile=$(realpath "$assets/../mobile")
cmp apps/mobile/package-lock.json "$mobile/package-lock.json"
mkdir -p apps/mobile/node_modules
rsync -a --exclude=.vite --exclude=.cache --exclude=.env --exclude=.npmrc "$mobile/node_modules/" apps/mobile/node_modules/
node apps/desktop/scripts/build-shared-renderer-rules.cjs
npm run build:mobile
bash scripts/unified/build-desktop.sh
bash scripts/unified/assemble.sh "$out/desktop/linux-unpacked" "$out/stage"
diff -qr apps/server/Plugin/NativeSync/mobile-dist "$out/stage/vcp-integrated/apps/server/Plugin/NativeSync/mobile-dist"
test -z "$(find "$out/stage" -xtype l -print -quit)"
bash scripts/unified/release.sh "$out/stage" "$out/release"
install -D -m600 scripts/unified/managed-channel.cjs "$out/release/宿主模型通道/managed-channel.cjs"
install -D -m600 scripts/unified/relay.cjs "$out/release/宿主模型通道/relay.cjs"
(cd "$out/release"; find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS; sha256sum --quiet -c SHA256SUMS)
