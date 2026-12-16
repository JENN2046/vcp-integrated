#!/usr/bin/env bash
# Run only inside the extracted, private CloudNext source archive on the Mac.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
root=$(pwd -P)
[[ $(uname -s) == Darwin && $(uname -m) == arm64 && -f REVISION && "$root" == "$HOME"/R3-CloudNext/* ]]
[[ $# == 2 && -f $2 && "$2" == /* ]] || { echo 'build.sh <storageId> </absolute/path/public-ca.pem>' >&2; exit 2; }
node -e 'if(process.arch!=="arm64" || process.versions.node.split(".")[0]!=="24") process.exit(1)'
export VCPCHAT_BUILD_ID=$(cat REVISION)
[[ "$VCPCHAT_BUILD_ID" =~ ^[0-9a-f]{40}$ ]]
export CSC_IDENTITY_AUTO_DISCOVERY=false RUSTUP_TOOLCHAIN=1.96.1
export ELECTRON_MIRROR=https://github.com/electron/electron/releases/download/
export npm_config_replace_registry_host=always
unset CSC_LINK CSC_KEY_PASSWORD CSC_NAME CARGO_TARGET_DIR
export npm_config_cache="$HOME/R3-CloudNext/npm-cache" ELECTRON_CACHE="$HOME/R3-CloudNext/electron-cache"
export ELECTRON_BUILDER_CACHE="$HOME/R3-CloudNext/builder-cache" CARGO_HOME="$HOME/R3-CloudNext/cargo"
export npm_config_userconfig=/dev/null
out="$root/output"
mkdir "$out"
# The existing plugin packaging hook reads the tracked plugin list. Reconstruct
# only that index from the clean Git archive, before any dependencies or builds.
[[ ! -e .git && ! -e apps/desktop/node_modules ]]
git init -q
git add -f -- apps/desktop/VCPDistributedServer/Plugin
cd apps/desktop
node -e 'require("./modules/bootstrap/mac-cloud.cjs").binding(process.argv[1],require("node:fs").readFileSync(process.argv[2],"utf8"))' "$@"
npm ci --install-links=false --ignore-scripts --no-audit --no-fund
node node_modules/electron/install.js
npm run build
node rust_audio_engine/build-runtime.js
cargo build --release --locked --manifest-path rust_assistant_engine/Cargo.toml
assistant=rust_assistant_engine/runtime/assistant_core_server-macOS-ARM64
mkdir -p "$assistant"
cp rust_assistant_engine/target/release/assistant_core_server "$assistant/"
node scripts/app-features.cjs package
node node_modules/@electron/rebuild/lib/cli.js -f --only better-sqlite3,node-pty,sharp,hnswlib-node
node ../../scripts/cloud-mac/package.cjs "$@"
app="cloud-stage/mac-arm64/VCP Integrated CloudNext.app"
archive="CloudNext-$VCPCHAT_BUILD_ID.zip"
ditto -c -k --sequesterRsrc --keepParent "$app" "$out/$archive"
mkdir "$out/installed"
ditto -x -k "$out/$archive" "$out/installed"
app="$out/installed/${app##*/}"
info="$app/Contents/Info.plist"
[[ $(/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "$info") == local.vcp.jenn.cloudnext ]]
exe="$app/Contents/MacOS/$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$info")"
[[ $(lipo -archs "$exe") == arm64 ]]
codesign --verify --deep --strict --verbose=2 "$app" 2>"$out/verification.txt"
codesign -dv --verbose=4 "$app" 2>"$out/signature.txt"
grep -q '^Signature=adhoc' "$out/signature.txt"
resources="$app/Contents/Resources"
cmp "cloud-stage/mac-arm64/${app##*/}/Contents/Resources/vcp-runtime-closure.json" "$resources/vcp-runtime-closure.json"
node ../../scripts/cloud-mac/signed-closure.cjs "$resources"
ELECTRON_RUN_AS_NODE=1 "$exe" ../../scripts/verify-packed-desktop-abi.cjs "$resources/app.asar" | tee "$out/native-abi.json"
ELECTRON_RUN_AS_NODE=1 "$exe" ../../scripts/verify-native-plugin-deployment.cjs desktop "$resources/app.asar" darwin-arm64 | tee "$out/plugins.txt"
ELECTRON_RUN_AS_NODE=1 "$exe" -e '
const {createRequire}=require("node:module");
const load=createRequire(process.argv[1]+"/package.json");
const pkg=load("./package.json"), cloud=load("./modules/bootstrap/mac-cloud.cjs");
if(pkg.productName!==cloud.productName || pkg.r3CloudNext.storageId!==process.argv[2] ||
   pkg.r3CloudNext.ca!==new (require("node:crypto").X509Certificate)(require("node:fs").readFileSync(process.argv[3])).toString())process.exit(1);
load("undici"); load("./modules/services/trustedConversation/commitments.cjs");
' "$resources/app.asar" "$@"
cp "$resources/vcp-runtime-closure.json" "$out/"
{ echo "commit=$VCPCHAT_BUILD_ID"; node -v; rustc -vV; } > "$out/BUILD.txt"
cd "$out"
shasum -a 256 "$archive" BUILD.txt signature.txt verification.txt native-abi.json plugins.txt vcp-runtime-closure.json > SHA256SUMS
shasum -a 256 -c SHA256SUMS
