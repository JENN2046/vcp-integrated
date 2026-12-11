# Desktop release candidates

The development checkout produces a pinned archive. The daily desktop runs the
archive's Electron application. Core continues to own formal data.

## Workflows

- **Desktop Release Candidates** runs automatically on relevant pull requests.
  Use **Run workflow** and select `main` to reproduce candidates after a merge.
  The jobs build on Windows x64, macOS arm64 and Linux x64 using the committed npm
  and Cargo locks. Git checkout retains committed line endings. The workflow pins
  Node and Rust, and the desktop lock selects Electron and Electron Builder.
- **VCPChat Installer** adapts the upstream Tauri workflow to the monorepo.
  Its artifacts exercise the existing source setup and recovery entry points.
  The desktop archives contain the application consumed by an end user.
- **Integration Seam Gate** continues to validate integration with Core and the
  other clients.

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
