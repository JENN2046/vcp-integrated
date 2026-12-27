#!/usr/bin/env bash
set -euo pipefail

tmp="$(node -p 'process.env.RUNNER_TEMP.replace(/\\/g, "/")')"

reopen_release() {
  local archive_dir="$1" install_dir="$2"
  mkdir -p "$install_dir"
  (
    cd "$archive_dir"
    node --input-type=module - <<'NODE'
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const [digest, name] = fs.readFileSync('SHA256SUMS', 'utf8').trim().split(/\s+/);
assert.match(name, /^VCPChat-[a-z0-9-]+\.(zip|tar\.gz)$/);
const hash = createHash('sha256');
for await (const chunk of fs.createReadStream(name)) hash.update(chunk);
assert.equal(hash.digest('hex'), digest);
NODE
  )
  case "$RUNNER_OS" in
    macOS) ditto -x -k "$archive_dir/"*.zip "$install_dir" ;;
    Linux)
      tar -xzf "$archive_dir/"*.tar.gz -C "$install_dir"
      sudo chown root:root "$install_dir/linux-unpacked/chrome-sandbox"
      sudo chmod 4755 "$install_dir/linux-unpacked/chrome-sandbox"
      ;;
    Windows)
      local seven_zip
      seven_zip="$(node -p 'require("path").join(process.env.ProgramFiles, "7-Zip", "7z.exe").replace(/\\/g, "/")')"
      "$seven_zip" x -y "$archive_dir/"*.zip "-o$install_dir"
      ;;
  esac
}

gh run download "$PREVIOUS_RUN" --repo "$GITHUB_REPOSITORY" \
  --name "vcpchat-desktop-$DESKTOP_TARGET" --dir "$tmp/previous-release"
if [[ -n "${CANDIDATE_RUN:-}" ]]; then
  # The candidate might have failed the upgrade harness after passing the
  # ordinary packaged checks. Reopen exactly what that run published.
  artifact="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$CANDIDATE_RUN/artifacts" \
    --jq '.artifacts[] | select(.name=="vcpchat-desktop-win32-x64" or .name=="vcpchat-unverified-windows-diagnostics") | .name')"
  test -n "$artifact"
  gh run download "$CANDIDATE_RUN" --repo "$GITHUB_REPOSITORY" --name "$artifact" --dir "$tmp/candidate-release"
  reopen_release "$tmp/candidate-release" "$tmp/desktop-installed"
fi
unset GH_TOKEN

reopen_release "$tmp/previous-release" "$tmp/previous-installed"
if [[ "${VERIFY_CDS_HISTORY:-false}" == true ]]; then
  node scripts/stage-cds-continuity-runtime.cjs "$tmp/desktop-installed/win-unpacked/resources" "$GITHUB_SHA"
  node scripts/vcpchat-cds-upgrade-smoke.mjs "$tmp/previous-installed" "$tmp/desktop-installed" \
    --history-continuity --no-cds-notify
  node scripts/vcpchat-cds-upgrade-smoke.mjs "$tmp/previous-installed" "$tmp/desktop-installed" \
    --history-continuity --no-cds-notify --interrupt-after-archive
  node scripts/vcpchat-cds-upgrade-smoke.mjs "$tmp/previous-installed" "$tmp/desktop-installed" \
    --cds-disabled-rollback --no-cds-notify
  node scripts/vcpchat-cds-upgrade-smoke.mjs "$tmp/previous-installed" "$tmp/desktop-installed" \
    --cds-disabled-rollback --no-cds-notify --interrupt-before-reconcile
  exit 0
fi
# Bash 3.2 on macOS treats an empty array as unbound under nounset.
run_node=(node)
if [[ "$RUNNER_OS" == Linux ]]; then run_node=(xvfb-run -a node); fi
"${run_node[@]}" scripts/vcpchat-cds-upgrade-smoke.mjs "$tmp/previous-installed" "$tmp/desktop-installed"
"${run_node[@]}" scripts/vcpchat-cds-upgrade-smoke.mjs "$tmp/previous-installed" "$tmp/desktop-installed" \
  --history-continuity --no-cds-notify
