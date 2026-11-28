# Linux native single-checkout update (candidate R1)

Use one detached Git checkout of an accepted Integrated commit. VCP keeps its normal server layout and its real config.env. TVStxt remains native; Agent, hot/cold originals and stores, and Core use six explicit real external paths. Do not commit the local runtime changes. PM2 uses a dedicated short PM2_HOME and the native ecosystem wrapper.

From the checkout root, using Node 24, Python 3, Git and the existing locked native dependencies:

    ./update.sh <approved-40-character-commit>

This fetches the exact origin commit and prints the update plan. It does not stop or update the instance. Resolve reported conflicts before applying. The installed revision must be an ancestor of the target.

After stopping external ingress and allowing all Work and AA activity to settle, apply with a new private backup location outside checkout and data roots:

    PM2_HOME=/var/lib/vcp-integrated-core/pm2 ./update.sh <approved-40-character-commit> --apply --maintenance --backup-dir /var/backups/vcp-integrated-core/<new-id>

The maintenance flag is an operator assertion, not a network isolation implementation. Keep ingress closed until the receipt is reviewed. Use the same service user and PM2_HOME as the installed application. Include any additional external plugin data roots explicitly; review their ownership and shutdown semantics. Use --local only for an already-fetched exact object, e.g. offline acceptance.

The updater preserves private and changed tracked native configuration, uses Git's native three-way merge only for overlapping text defaults, rejects collisions and unresolved conflicts, preserves the logical manifest enabled/blocked state, and stops/starts the native PM2 process pair. Changed build inputs invoke existing locked npm, native Vexus, Rust searcher and frontend commands. Unchanged outputs are reused. Python plugin environment changes require separate review.

Backups are private. receipt.json records the phase/result; backup.json records the previous runtime files, external roots and Core facts; build/ contains affected prior build assets; failed-data/ and failed-private/ retain failed candidate state. A successful update returns PASS. A successfully recovered failure returns ROLLED_BACK with exit 2. Any other failure or interrupted operation requires inspection and maintenance-mode recovery; do not blindly rerun. Never use git reset --hard or git clean -fdx to resolve local configuration conflicts.

This is not a generic schema migration engine. The current Core checks reject schema or confirmed fact drift, including otherwise legitimate schema changes until a reviewed migration contract is provided. Automatic restoration is only within the same closed-ingress maintenance transaction. Do not restore old data after admitting new production work.

Acceptance R1 reused the same isolated instance and prior Git-rehearsal evidence. Actual locked FileOperator npm installation (chardet 2.2.0), forced native AdminPanel build and Vexus ABI-checked Cargo build passed. The actual updater preserved overlapping TVS edits and the 4 enabled / 75 blocked plugin state. An ignored-file collision and same-line conflict were refused. An intentional npm failure restored old code/dependencies. An intentional Core SQLite schema and data mutation was rejected and the prior confirmed message restored, with the failed database retained separately. No production changes or upstream push. Root npm, additional Rust searchers and mobile build routing were plan-tested only; external plugin environments, compatible migrations, abrupt process/power loss and production service migration still require qualification.
