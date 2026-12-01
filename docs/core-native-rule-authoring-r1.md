# NCC-04: Core-authoritative native advanced rule editing

> Historical candidate evidence. The architecture direction confirmed on 2026-12-01 is defined in [Core Sovereignty Contract](../AGENTS.md#3-core-主权契约core-sovereignty-contract). This receipt records its tested implementation, not approval to retain all of its mechanisms or a production activation claim.

Status: source and isolated acceptance passed; not deployed.

## Authority decision

The native editor expresses a global ordered catalog and a three-state per-owner override (inherit, on, off). Distinct authoring choices can produce identical effective rules. Per-topic effective snapshots alone cannot reconstruct that authoring state. Keep the authoring document (revision, catalog, owner overrides) in the existing Core SQLite metadata under tavern_rule_authoring_v1; no additional database or independent authority. Reuse the native Tavern rule resolver in the shared core-rules package. Derive the effective rules for all active topics and write them together with the authoring revision in a single transaction. Accepted Work snapshots remain immutable.

An ordinary owner definition write or mobile-created topic inherits canonical rules after initialization. A pre-authoring per-topic publisher cannot mutate rules after canonical initialization. Detect projection drift and fail closed instead of silently guessing or repairing it.

## Native editor integration

- The native desktop runtime installs and clears its provider with the existing Tavern IPC lifecycle. Core authoring reads use the accepted server snapshot, not the local native rule JSON files.
- Every edit submits its observed authoring revision and exact active topic-version set. The server requires the existing configuration permission, validates the mutation and commits or rejects the entire publication. A stale reader cannot elevate an unrelated local owner configuration to a current version by reading the rule catalog.
- Global replace/toggle/set and per-Agent/per-group overrides use the existing editor semantics. Explicitly reject globally ambiguous rule IDs because the existing native manager selects items by ID; override keys remain source-qualified.
- The UI waits for the confirmed response, serializes managed edits, preserves failed drafts, and does not retry a stale or unconfirmed write. Reopen to read back the authoritative state. Missing authority, uninitialized state and read-only configuration access are explicitly distinguished from an empty catalog.
- Read-only devices receive status only, not private rule bodies or editable revisions. No configuration grants are broadened. Native local workspace selection is independent of shared rule authoring.
- Existing standalone Tavern behavior remains intact.

## Initialization and upgrade boundary

Initialization is an explicit config-authorized action. Require the observed revision zero and exact current topic-version set, an empty preexisting effective-rule set on every active topic, and a nonempty catalog whose rules are all disabled. No implicit activation or inference from differing nonempty snapshots. NCC-06 must perform and verify this initialization through the actual authorized control surface, using the pinned official catalog and the current production facts; do not grant the P3 reader configuration rights merely to initialize. NCC-05 remains the review of actual private variables, capability admission and JEV settings.

After the authoring document is initialized, a pre-NCC04 program is not a safe writable rollback target: it does not understand the new authority document. Before any production initialization, prove a rollback/fencing procedure that preserves the latest authoring facts and prevents old rule writers from causing projection drift. Do not delete the authoring document or restore an obsolete database to recover program availability. A compatible recovery release or reviewed forward repair is required for writable service.

## Validation

Actual native IPC + isolated HTTPS/SQLite fixtures cover global changes, all owner topics, group overrides, concurrent stale editors, denied read-only publication, unchanged standalone JSON files, restart, new-topic inheritance, lost acknowledgement/readback, historical nonempty migration refusal, canonical projection drift, and a captured actual provider request against a synthetic provider. The native runtime lifecycle installation and shutdown were tested, and JSDOM exercised the real editor source and revision forwarding. Final focused desktop tests: 19/19; native Core tests: 20/20. These are not a physical Windows GUI or production client acceptance. No production, device grant, private configuration, plugin activation, model-provider credentials or memory mutation was performed.

The initial worktree dependency links referred to a different checkout. Isolated dependency overlays explicitly bind local shared packages to this candidate (same locked third-party dependency tree). They are generated local state, not release source. The test receipts preserve the exact overlay and source paths. Release assembly must reproduce the correct shared-package resolution and native renderer build.
