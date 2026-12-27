#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 || ( "$1" != full && "$1" != readonly ) ]]; then
    echo 'Usage: scripts/package-core-native-memory.sh full|readonly /absolute/output.tar.gz' >&2
    exit 1
fi
profile=$1
output=$2
[[ $output = /* && $output = *.tar.gz && ! -e $output ]]
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
git diff --quiet HEAD -- apps packages scripts
commit=$(git rev-parse HEAD)
epoch=$(git show -s --format=%ct "$commit")
stage=$(mktemp -d)
archive=$(mktemp -- "${output}.XXXXXX")
trap 'rm -rf -- "$stage"; rm -f -- "$archive"' EXIT

git archive "$commit" | tar -xf - -C "$stage"
# Generate the native renderer modules from the same source tree as the archive.
# The other desktop links expose only the locked dependencies loaded by Core.
(
    cd "$stage"
    node <<'JS'
const assert = require('node:assert/strict');
const { mkdirSync, symlinkSync } = require('node:fs');
const desktop = require('./apps/desktop/package-lock.json').packages;
const server = require('./apps/server/package-lock.json').packages;
const deps = 'apps/desktop/node_modules';
mkdirSync(deps + '/@vcp', { recursive: true });
symlinkSync('../../../../packages/core-rules', deps + '/@vcp/core-rules');
for (const name of ['axios', 'cheerio', 'turndown', 'ignore', 'diff-match-patch']) {
    const key = 'node_modules/' + name;
    const locked = desktop[key];
    assert.ok(locked?.integrity && server[key]?.version === locked.version &&
        server[key].integrity === locked.integrity, 'Desktop and server lock entries differ for ' + name);
    symlinkSync('../../server/' + key, deps + '/' + name);
}
// Same worker dependencies as scripts/unified/assemble.sh. The Core worker
// uses the server lock, not a desktop Electron installation.
mkdirSync(deps + '/@eslint', {recursive:true});
for (const name of ['eslint', '@eslint/js', 'globals']) {
    const key = 'node_modules/' + name;
    assert.ok(server[key]?.integrity && !server[key].dev, 'Missing runtime dependency ' + name);
    symlinkSync((name.includes('/') ? '../' : '') + '../../server/' + key, deps + '/' + name);
}
JS
    node apps/desktop/scripts/build-shared-renderer-rules.cjs
)
# Dependencies install from the committed locks. The archive carries the relative links.
node -e "require('node:assert/strict').equal(require('./apps/desktop/node_modules/@babel/parser/package.json').version, require('./apps/desktop/package-lock.json').packages['node_modules/@babel/parser'].version)"
assets=(
  apps/desktop/VCPDistributedServer/Plugin/ProjectForge/bin/linux-x64/projectforge_indexer
  apps/desktop/node_modules/@babel/parser/{package.json,lib/index.js,bin/babel-parser.js,LICENSE}
  apps/server/rust-vexus-lite/vexus-lite.linux-x64-gnu.node
  apps/server/Plugin/DailyNoteSearcher/DailyNoteSearcher-x86_64-unknown-linux-gnu
  apps/server/Plugin/NativeSync/mobile-dist
  apps/server/Plugin/CodeSearcher/CodeSearcher-x86_64-unknown-linux-gnu
  apps/server/AdminPanel-Vue/dist
  apps/desktop/modules/services/chatDataService/bin/linux-x64
)
for asset in "${assets[@]}"; do
    [[ -e "$asset" && ! -L "$asset" ]]
    mkdir -p "$stage/$(dirname "$asset")"
    cp -a -- "$asset" "$stage/$(dirname "$asset")/"
done

if [[ $profile == readonly ]]; then
    for file in apps/server/Plugin/NativeSync/sync/releasePolicy.cjs apps/desktop/modules/services/nativeSync/releasePolicy.cjs; do
        sed -i 's/sharedReadOnly:false/sharedReadOnly:true/; s/sharedControlledText:true/sharedControlledText:false/' "$stage/$file"
        grep -q 'sharedReadOnly:true' "$stage/$file"
    done
fi

(
    cd "$stage"
    printf 'commit=%s\nprofile=%s\n' "$commit" "$profile" > RELEASE
    find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS
    tar --sort=name --numeric-owner --owner=0 --group=0 --mtime="@$epoch" -cf - .
) | gzip -n > "$archive"
mv -- "$archive" "$output"
