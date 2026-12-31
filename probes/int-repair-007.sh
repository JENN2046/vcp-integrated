#!/usr/bin/env bash
# Run only in an isolated checkout with the local synthetic provider.
set -eu
cd "$(dirname "$0")/.."
export VCP_TEST_SERVER="$PWD/apps/server"
export PF_SERVICE_BINARY="$PWD/apps/desktop/rust_projectforge_indexer/target/debug/projectforge_indexer"
test -x "$PF_SERVICE_BINARY"
node --test --test-force-exit --test-name-pattern='I18: unknown group receipt|I18: known committed group survives' tests/native/core-chat-commitments.test.cjs
node --test --test-force-exit --test-name-pattern='JSON terminal rejects blank|native mixed batch five, restart after normal settlement|native loop at configured 30 batches.*done after 30$' tests/native/core-terminal-receipts.test.cjs
