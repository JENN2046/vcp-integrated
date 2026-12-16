#!/bin/bash
set -euo pipefail
ulimit -c 0
umask 077
cd "$(dirname "$0")/../../apps/desktop"
# Reuse only the compiled Linux payloads of the matching public desktop revision.
assets=${R11_NATIVE_DIR:?set R11_NATIVE_DIR to verified immutable Linux runtime assets}
out=${R11_STAGE:?absolute output directory required}
[[ $out = /* && $assets = /* ]]
# The unified Rust broker protocol must match this revision.
echo "64a7e5271fbe5943d26c6d9e3e9644a9ed67bbc155fa0d19a7781f53bbc9eb60  $assets/VCPDistributedServer/Plugin/ProjectForge/bin/linux-x64/projectforge_indexer" | sha256sum --check
for file in audio_engine/bin/linux-x64/audio_server rust_assistant_engine/runtime/assistant_core_server-Linux-X64/assistant_core_server VCPDistributedServer/Plugin/ProjectForge/bin/linux-x64/projectforge_indexer VCPDistributedServer/Plugin/CodeSearcher/CodeSearcher-x86_64-unknown-linux-gnu rust_voice_input_engine/runtime/linux-x64/vcp_voice_input_engine;do
    mkdir -p "$(dirname "$file")"
    if [[ -e $file ]] && git ls-files --error-unmatch "$file" &>/dev/null; then
        cmp "$assets/$file" "$file" || { echo "Use tracked runtime: $file"; continue; }
    else
        install -m700 "$assets/$file" "$file"
    fi
done
for file in node_modules/{hnswlib-node/{build/Release/addon.node,bin/linux-x64-149/hnswlib-node.node},node-pty/{build/Release/pty.node,bin/linux-x64-149/node-pty.node}}; do
    install -D -m700 "$assets/$file" "$file"
done
node scripts/build-shared-renderer-rules.cjs
node scripts/build-portable-agent-owner.cjs .
node scripts/build-sandbox-preloads.cjs
node scripts/app-features.cjs package
export VCPCHAT_BUILD_ID="$(git rev-parse HEAD)"
node node_modules/electron-builder/cli.js --linux --x64 --dir --publish never -c.npmRebuild=false -c.electronDist=node_modules/electron/dist -c.directories.output="$out" -c.appId=local.vcp.jenn.unified3 -c.extraMetadata.name=vcp-unified-r3 -c.productName="VCP Integrated R3 统一 隔离版" -c.linux.executableName=vcp-unified-r3
bash ../../scripts/pack-ubuntu-sharp.sh "$out/linux-unpacked"
test -u /opt/google/chrome/chrome-sandbox
ln -sfn /opt/google/chrome/chrome-sandbox "$out/linux-unpacked/chrome-sandbox"
ELECTRON_RUN_AS_NODE=1 "$out/linux-unpacked/vcp-unified-r3" ../../scripts/verify-packed-desktop-abi.cjs "$out/linux-unpacked/resources/app.asar"
