# Linux native single-checkout update

Use one detached Git checkout of an accepted Integrated commit. VCP keeps its normal server layout and its real `config.env`. TVStxt remains native; Agent, hot/cold originals and stores, and Core use six explicit real external paths. Do not commit local runtime changes. Unchanged dependencies, frontend assets, Rust binaries and knowledge indexes are reused.

## One service lifecycle

`systemd` owns the PM2 foreground process. PM2's native `pm2-runtime` owns the `vcp-main` and `vcp-admin` single-instance fork processes. The existing ecosystem wrapper disables watch and allows 75 seconds for the main application and 20 seconds for admin to stop.

`scripts/systemd/vcp-integrated-core.service` is the production-layout template. Installing it or replacing an existing production service requires the corresponding deployment approval. Preserve the host's existing resource controls. Its fixed Node interpreter, native working directory and short `PM2_HOME` are runtime settings; business configuration stays in the one native `config.env`. Do not add a second business EnvironmentFile or a competing PM2 startup/resurrect service.

The unit uses `Type=simple`, `KillMode=mixed` and a 120-second stop timeout. systemd sends SIGTERM to the foreground PM2 process, which performs the native application shutdown. The updater controls that same unit for updates and rollback; it never starts or kills a PM2 daemon from the caller. There is no direct-PM2 fallback.

Status reads use PM2's existing RPC connection without its auto-starting CLI/API path. The unit, service user, working directory, PM2 PID, application scripts, fixed interpreter and cgroup membership must match. Stopped-state queries do not create a daemon. The current Linux membership and drain check expects cgroup v2.

## Plan and apply

From the checkout root, using the existing Node 24, Python 3, Git and locked native dependencies:

```sh
./update.sh <approved-40-character-commit>
```

This fetches the exact origin commit and prints a plan. It does not stop or update the instance. Resolve reported conflicts first; the installed revision must be an ancestor of the target.

Close external ingress and let all Work and AgentAssistant activity settle. Queued, running, approval and cancellation work, pending final replies, dispatched tools and active delegations block the update. A paused review by itself can survive a compatible code update. The updater preserves its topic fence and unknown receipts without releasing or replaying them.

Run as the configured service account, with the same Node and PM2_HOME, using a new private backup directory outside checkout and data roots:

```sh
PM2_HOME=/var/lib/vcp-integrated-core/pm2 ./update.sh <approved-40-character-commit> \
  --apply --maintenance \
  --systemd-unit vcp-integrated-core.service \
  --backup-dir /var/backups/vcp-integrated-core/<new-id>
```

`--systemd-user` selects an existing user-manager unit for isolated validation. `--systemd-sudo` instead invokes `sudo -n systemctl` when the operator already has authorized control of the exact system unit. Neither option grants permissions or installs sudoers/polkit rules. Builds, Git and file operations still run as the service account. The two options are mutually exclusive.

The maintenance flag is an operator assertion, not network isolation. Keep all ingress closed until the receipt is reviewed. Include additional external plugin data roots explicitly after checking ownership and shutdown semantics. `--local` uses an already-fetched exact object for offline acceptance.

## Configuration, data and recovery

The updater preserves private and changed tracked native configuration, uses Git's native three-way merge for overlapping text defaults, rejects ignored-path collisions and unresolved conflicts, and preserves the unique enabled/blocked manifest variant. Changed build inputs invoke existing locked npm, native Vexus, Rust searcher and frontend commands. Python plugin environment changes require separate review.

Core checks cover all persistent user tables, `sqlite_sequence`, the complete SQLite schema, storage identity and every ready attachment file's size and content hash. Remote mode additionally requires the native session/pairing tables and matching authority, workspace and origin. Device scopes, recovery keys, consumed pairing records and native deletion-based revocations are protected through full row digests. Receipts contain counts and digests, not credentials or private message content.

The whole external Core directory is backed up, including attachments. Backups are private. `receipt.json` records phase, result and service lifecycle; `backup.json` records previous runtime paths, external roots and Core facts. `build/` holds affected prior outputs; `failed-data/` and `failed-private/` retain the failed candidate state. Success returns PASS; successful failure recovery returns ROLLED_BACK with exit 2. Interrupted operations or any other failure require inspection; do not blindly rerun. Never use `git reset --hard` or `git clean -fdx` to resolve configuration conflicts.

This is a maintenance-window coordinator, not a general migration engine. It rejects unreviewed schema or confirmed-fact changes, including otherwise compatible migrations. Automatic restoration is only within the same closed-ingress transaction. After admitting new production work, do not restore an old database without reconciling those new facts.

## Dependency scope

The plan and update receipt include `dependency_decisions`. Source files can be
updated without installing every optional plugin carried by the repository.
For ordinary plugins, selection follows the checkout's actual native manifest
variant after the planned merge, including `.disabled`. A tracked `.block`
renamed locally to `.json` remains enabled; the target Git default does not
override that choice. Ambiguous or symlinked manifests still require review.
When a plugin's `.block` first becomes tracked, an existing unique regular
`.json` is preserved only if its bytes exactly equal that incoming default.
The Git step then removes the newly introduced `.block`, preserving the one
existing enabled variant. A differing local manifest has no proven merge base
and stops for review; matching semantics or an example file is insufficient.
`deferred` means the optional plugin's environment is not installed or migrated
by this update; it does not authorize enabling it later without its native setup.

Host npm trees, AdminPanel/mobile, Vexus and the shared DailyNoteSearcher build
retain their build contracts. Embedded directories without a manifest are not
treated as disabled. Literal imports from host JavaScript into a plugin directory
also retain that directory's package requirements even when its plugin is blocked;
this is build ownership, not activation of the plugin pipeline. Dynamic or indirect
cross-component dependency changes still need source review.

A change confined to the build script's existing final non-mobile block does
not rebuild the unchanged PWA. This exception requires an exact recognized
mode guard, complete delimiter boundaries, the unchanged native `build:mobile`
package entry, unchanged common code and trailing
comments, and native Node module syntax checks without executing the script.
Hoisted `var`, `await`, unsupported syntax or uncertain structure keep the
conservative build decision. A change to mobile inputs, common code, the guard
or executable trailing code still selects the mobile build. The plan records
`non-mobile-block-only`; this adds no build-skip option or artifact registry.
Existing matching assets are reused under the normal unchanged-output contract.
This optimization is limited to the currently reviewed public common-prefix
SHA-256 recorded in the updater; that prefix preserves the native mode argument.
It is not a general JavaScript analyzer. Future common-prefix changes build
normally until their mode contract is reviewed, even if they look harmless.

A package with neither old nor new install requirements is metadata only. The
check includes dependency fields, workspaces, npm install lifecycle scripts and
`binding.gyp`. Removing the last dependency therefore still needs a locked clean
install; removing the package/environment is not automatic retirement approval.
Selected installs continue to use `npm ci`, require `package-lock.json` or
`npm-shrinkwrap.json`, and preserve the previous output tree for rollback.

Changes to selected Python environments still stop for native migration review.
A nested `references/` environment inside a bundle with `SKILL.md` belongs to that
skill's use, not its parent indexer's startup. It is source material unless the
normalized plugin entrypoint, npm install scripts or root requirements (including
recursive `-r`/`-c` references) explicitly refer to that skill. Other
nested environment declarations of selected plugins remain review-required;
there is no generic Python environment installer.

Regression entry:

```sh
python3 tests/native/native-update-dependency-scope.test.py --updater scripts/native-update.py
python3 tests/native/native-update-mobile-scope.test.py --updater scripts/native-update.py
python3 tests/native/native-update-manifest-admission.test.py --updater scripts/native-update.py
```

These disposable Git planning tests do not
run application services or installers. An exact production-baseline plan and
related real installation/rollback receipts must name their own start/target
commits; a documentation-only fast-forward never certifies the complete span.

## Validation boundaries

Earlier R1 acceptance covered actual locked FileOperator npm installation, the native AdminPanel build, ABI-checked Vexus compilation, tracked configuration and manifest preservation, ignored-path and same-line conflict refusal, dependency failure recovery, and recovery from an intentionally changed Core schema and message. Those existing artifacts and receipts remain valid within their original scope.

The lifecycle and remote-data increment requires real systemd start/stop/restart, precise cgroup ownership, stopped-state no-spawn, successful Git update and failed-candidate rollback on the same isolated native instance. Remote proofs must exercise actual device pairing, revocation, recovery, selection, attachment bytes, original completed Work and idempotent receipts. Synthetic local model traffic does not certify external providers, production permissions or end-to-end TLS.

Production service migration, source-state delta, private ingress, remaining plugins, root npm/additional Rust/PWA changes, compatible storage migrations, abrupt power/process interruption and complete external-plugin data ownership remain separate qualification items. Publishing a candidate and switching production require their explicit approvals.
