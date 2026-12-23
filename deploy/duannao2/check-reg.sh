#!/usr/bin/env bash
# Isolated development check, scripted responses only.
set -euo pipefail
umask 077
here=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
dev=$(cd "$here/../.." && pwd -P)
export PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$PATH"
node=$(command -v node)
test "$("$node" -p 'process.versions.node.split(".")[0]')" = 24
root="$(mktemp -d -t vcp-check.XXXXXXXX)"
trap 'grep -hE "^✖|^  (Error|TypeError)" "$root"/*.tap | head -20 || true; rm -rf -- "$root"' EXIT
mkdir "$root"/{home,tmp,src}
cd "$dev"
git checkout-index -a --prefix="$root/src/"
for asset in apps/{desktop,server}/node_modules apps/server/Plugin/FileOperator/node_modules apps/server/Plugin/NativeSync/mobile-dist apps/server/rust-vexus-lite/vexus-lite.linux-x64-gnu.node apps/desktop/modules/services/chatDataService/bin/linux-x64 apps/desktop/VCPDistributedServer/Plugin/ProjectForge/bin/linux-x64; do
    mkdir -p "$root/src/$(dirname "$asset")"
    ln -s "$dev/$asset" "$root/src/$asset"
done
cd "$root/src"
export PATH="$(dirname "$node"):/usr/bin:/bin"
run_isolated() { env -i R3_TEST_WALL_CLOCK=1 HOME="$root/home" PATH="$PATH" TMPDIR="$root/tmp" LANG=C.UTF-8 VCP_TEST_SERVER="$root/src/apps/server" VCP_CORE_CDS_BINARY="$root/src/apps/desktop/modules/services/chatDataService/bin/linux-x64/vcp_chat_data_service" "$node" --test --test-force-exit --test-concurrency=1 "$@"; }

run_isolated --test-name-pattern="native owner:|native path:" tests/native/core-private-activity.test.cjs > "$root/activity.tap" 2>&1 & activity=$!
run_isolated --test-name-pattern='native Chinese reviewer|R3 review identity:|post-publication [ABCDE]$|I19: same Agent|authorized Core memory|observation host exits|choice-source-cli$' tests/native/{core-chat-commitments,core-memory,commitment-host-exit}.test.cjs > "$root/jointfinal.tap" 2>&1 & joint=$!
run_isolated tests/native/core-native-capabilities.test.cjs tests/native/core-native-agent-identity.test.cjs tests/native/core-memory-revision.test.cjs tests/native/core-native-execution.test.cjs apps/desktop/tests/agent-commitments.test.mjs apps/desktop/tests/commitment-transport.test.cjs > "$root/other.tap" 2>&1
wait "$activity";wait "$joint"
for f in "$root"/{activity,jointfinal,other}.tap;do grep -E '^✔|^ℹ (tests|fail|pass|skipped)' "$f";done
