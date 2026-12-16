#!/usr/bin/env bash
# Export only tracked desktop sources and the release workflow's build dependencies.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
commit=$(git rev-parse HEAD)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git archive "$commit" apps/desktop apps/server/scripts/build_rust_plugin.js packages scripts/cloud-mac \
    scripts/verify-packed-desktop-abi.cjs scripts/verify-native-plugin-deployment.cjs \
    provenance/native-plugin-deployment.json LICENSE LICENSES NOTICE.md | tar -xf - -C "$tmp"
echo "$commit" > "$tmp/REVISION"
tar -czf - -C "$tmp" .
