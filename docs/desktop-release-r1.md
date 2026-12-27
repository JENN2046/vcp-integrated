# Desktop release candidates

The development checkout produces a pinned archive. The daily desktop runs the
archive's Electron application. Core continues to own formal data.

## Workflows

- **Desktop Release Candidates** is called by Integration Seam on the PR merge
  tree for packaging, shared runtime, native and update risks. A renderer-only
  change can use the startup and Linux packaged checks without creating archives.
  Use **Run workflow** and select `main` to reproduce candidates after a merge.
  The jobs build on Windows x64, macOS arm64 and Linux x64 using the committed npm
  and Cargo locks. Git checkout retains committed line endings. The workflow pins
  Node and Rust, and the desktop lock selects Electron and Electron Builder.
- **VCPChat Installer** adapts the upstream Tauri workflow to the monorepo.
  Its artifacts exercise the existing source setup and recovery entry points.
  The desktop archives contain the application consumed by an end user.
- **Integration Seam Gate** aggregates the selected checks. Linux integration
  and desktop fault/restart tests run independently. Bootstrap and window
  contracts use the Linux startup install. A selected failure, cancellation or
  unexpected skip blocks the gate. Known documentation-only changes can skip
  runtime builds. Uncertain scope selects the full matrix.
- [Scope rules](../.github/ci/scope.cjs) use both sides of a rename. CDS,
  Profile and History changes run the existing archive rollback and continuity
  checks against reference run `48750163151`. Replace the reference with a
  verified compatible three-platform run before its artifacts expire. A missing
  archive fails validation. Manual candidate builds still accept a specific
  rollback reference and the archived Windows verification inputs.
- PR candidates identify the tested merge commit. Generate formal archives from
  the actual release ref. The main push still builds and tests the merged SHA.
  A passing CI run does not establish signing, deployment or live acceptance.

## Candidate artifacts

Each successful platform job uploads one archive plus `SHA256SUMS`, `BUILD.txt`,
the shipped runtime closure, and launch, ABI and plugin receipts. Verify the hash
before extraction and record the exact source commit in `BUILD.txt`. The build
job reopens the archive outside its checkout for validation. The ABI probe runs
through the packaged Electron executable and the plugin probe runs the packaged
CodeSearcher.

| Platform | Archive | Entry point after extraction |
| --- | --- | --- |
| Windows x64 | ZIP | `win-unpacked/vcp-chat-desktop.exe` |
| macOS arm64 | ZIP | Open the extracted `.app` bundle |
| Linux x64 | tar.gz | `linux-unpacked/vcp-chat-desktop` |

Use a system with the applicable Electron display, sound and sandbox dependencies.
When Linux needs the Chromium setuid sandbox, install under a trusted administrator
owned directory and set the bundled `chrome-sandbox` owner and group to root and
its mode to `4755`. Core enrollment uses the existing `VCPCHAT_APP_DATA_DIR`
configuration, the system keyring and a dedicated Profile. Keep the Profile and
keyring when replacing application files.

The archive receipts describe the GitHub runner environments. Signing,
notarization, network updates and A→B Profile continuity are separate acceptance
steps.

## Mac desktop development and local updates

The macOS package can open an existing, paired
`~/Library/Application Support/VCPChat/profile` directly. It checks the remote
marker and device file metadata before taking the existing Profile lock. It
refuses conflicting bindings or a second populated default directory. An
explicit `VCPCHAT_APP_DATA_DIR` still selects an isolated profile. Keep the
previous program and launcher until the new entry has been verified. Do not
erase a binding or re-pair as an upgrade workaround.

In a compatible, user-owned Mac bundle, select **从本地安装更新…**, choose the
local ZIP, and select a trusted SHA256SUMS file containing the exact archive
name. Compare the displayed SHA-256 against the independently obtained release
record before accepting. A checksum from the same untrusted source cannot
establish publisher identity. This action requires a complete local download.
It does not enable a network feed or relax macOS security policy.

The updater requires both versions to contain the Mac update components.
The first transition from older releases still needs a separately verified,
side-by-side install. Packaging compiles a small Darwin filesystem exchange
helper on the build Mac. Clients need no compiler. The updater preserves
quarantine, checks the bundle and runtime files, and uses normal application
quit. Finish terminal sessions and local operations before updating. After
exit it exchanges the bundles on the same volume and waits for a fresh launch
receipt, including CDS and existing remote session checks when enabled. On a
confirmed pre-ready exit with a free Profile lock it restores the previous
program. A timeout with uncertain process ownership does not authorize a
second launch. Inspect the private sibling `.vcp-update-*/result.json` and
the retained bundle before recovery. Never revert the Core database.

On macOS, the main chat window accepts ⌘, for settings, ⌘N for a new topic and
⌘F for search scoped to the current session when available. Closing the window
keeps the client running. Use ⌘Q to quit. The tray context menu shows the last
known notification and distributed connection states. Recovery checks the
existing Core session and observation channels without resubmitting Work.
