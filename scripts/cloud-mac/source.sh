#!/usr/bin/env bash
# Export tracked desktop sources and build dependencies without a second checkout.
set -euo pipefail
cd "$(dirname "$0")/../.."
commit=$(git rev-parse HEAD)
git archive --format=tar.gz --add-virtual-file="REVISION:$commit" "$commit" \
    apps/desktop apps/server/scripts/build_rust_plugin.js packages scripts/cloud-mac \
    scripts/verify-packed-desktop-abi.cjs scripts/verify-native-plugin-deployment.cjs \
    provenance/native-plugin-deployment.json LICENSE LICENSES NOTICE.md
