#!/bin/bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
if [[ ${1:-} = --headless ]];then
    stage=cloud
else
    stage=$(realpath -e "${1:?packaged linux-unpacked path}")
fi
out=${2:?destination}
test ! -e "$out" && [[ "$out" = /* ]] || exit 2
git diff --quiet HEAD -- apps packages scripts deploy/duannao2/CoreAvailableTools.txt
mkdir -p "$out/bin" "$out/vcp-integrated"
install -m700 "$(node -p process.execPath)" "$out/bin/node"
install -m600 "$(dirname "$(node -p process.execPath)")/../LICENSE" "$out/bin/LICENSE.node"
if [[ $stage = cloud ]];then
    install -m700 scripts/cloud/product.sh "$out/product.sh"
else
    cp -a "$stage" "$out/linux-unpacked"
    install -m700 scripts/unified/product.sh "$out/product.sh"
fi
git archive HEAD apps/server apps/desktop/scripts/build-shared-renderer-rules.cjs apps/desktop/modules apps/desktop/Groupmodules/jevGroupSessionOrchestrator.js apps/desktop/Groupmodules/modes/jevDecisionMode.js apps/desktop/VCPDistributedServer apps/desktop/package.json apps/desktop/package-lock.json packages scripts/unified scripts/cloud deploy/duannao2/CoreAvailableTools.txt |tar xf - -C "$out/vcp-integrated"
dest=$out/vcp-integrated
# Fresh unified releases ship the same brief as duannao2. Existing operator
# templates and ToolConfigs are carried forward by the host switcher.
install -m600 "$dest/deploy/duannao2/CoreAvailableTools.txt" "$dest/apps/server/TVStxt/CoreAvailableTools.txt"
node "$dest/scripts/unified/brief-defaults.cjs" "$dest/apps/server"
for rel in apps/server/Plugin/NativeSync/mobile-dist apps/server/AdminPanel-Vue/dist apps/desktop/modules/services/chatDataService/bin/linux-x64; do
    mkdir -p "$dest/$rel"
    cp -a "$rel/." "$dest/$rel/"
done
for file in apps/server/rust-vexus-lite/vexus-lite.linux-x64-gnu.node apps/server/Plugin/{CodeSearcher/CodeSearcher,DailyNoteSearcher/DailyNoteSearcher}-x86_64-unknown-linux-gnu; do
    install -D -m700 "$file" "$dest/$file"
done
for rel in apps/server/node_modules apps/server/Plugin/FileOperator/node_modules; do
    mkdir -p "$dest/$rel"
    rsync -a --safe-links --exclude=.cache --exclude=.npmrc --exclude=.env --exclude=/ssh2/test "$rel/" "$dest/$rel/"
done
for side in desktop server; do
    p="$dest/apps/$side/node_modules/@vcp"
    mkdir -p "$p"
    ln -s ../../../../packages/core-rules "$p/core-rules"
done
ln -s ../../../desktop/modules/chat/historyWindow "$dest/apps/server/node_modules/@vcp/native-history-window"
pf=apps/desktop/VCPDistributedServer/Plugin/ProjectForge/bin/linux-x64/projectforge_indexer
install -D -m700 "$pf" "$dest/$pf"
mkdir -p "$dest/apps/desktop/node_modules/"{@babel,@eslint}
cp -a apps/desktop/node_modules/@babel/parser "$dest/apps/desktop/node_modules/@babel/"
ln -s ../../../server/node_modules/@eslint/js "$dest/apps/desktop/node_modules/@eslint/js"
for dep in axios cheerio turndown ignore eslint globals diff-match-patch glob; do
    ln -s "../../server/node_modules/$dep" "$dest/apps/desktop/node_modules/$dep"
done
(cd "$dest"; "$out/bin/node" apps/desktop/scripts/build-shared-renderer-rules.cjs)
# Exercise the same group entry points that headless Core loads on first use.
(cd "$dest/apps/server"; VCP_CORE_JEV_API_KEY=fixture "$out/bin/node" -e '
 const {CoreJev,configuredJev}=require("./core/jev");
 const service=configuredJev();
 if (!service || !new CoreJev({},service).native) process.exit(1);
')
git rev-parse HEAD > "$out/VERSION"
(cd "$out"; find . -type f ! -path ./FILES.sha256 -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > FILES.sha256)
