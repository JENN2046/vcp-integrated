# Native AgentAssistant task sessions R1

Local side-deployment candidate only. Depends on native Agent identity binding in 187361ec. Keep the upstream task implementation and Core work/task ledgers; no new Agent, scheduler, memory owner, or task database.

`VCP_AA_DELEGATION_CONCURRENCY` is a host process startup setting, not an Agent or tool argument. Default 1 preserves serial admission and the old lock key. Value 2 uses task-specific session keys and bounds active task slots per stable native base name. All other values fall back to 1. Change in an isolated runtime at restart after tasks drain; do not reload live production.

Each task keeps its own messages, Flowlock, cancellation, unique archive, callback and native Core receipt. Waiting uses the existing cancellable wait and timeout. In-flight stop can leave an unknown dispatched result; the native receipt must not invent completion or cancellation, and it must not retry. Ordinary immediate contact and session_id behavior unchanged. One logical persona may run multiple task instances without inheriting formal conversation history or the parent's tool authority.

## Evidence

47 related tests (including the 16 pinned author Flowlock parser tests), plus one composed native task-session regression. The latter starts fresh tracked host copies under loopback-only synthetic providers: default serial, invalid high value falls back to serial, bounded concurrency 2, and actual Core self-delegation. The three standalone runs produce 40 terminal callbacks and test wait, heartbeat, in-flight cooperative cancellation, queue timeout, capacity reuse, report identity and score updates. Core completes two Work requests, accepts five AA tasks, observes two concurrent Kerr calls, verifies a queued cancellation and a dispatched unknown outcome without false archive/replay while its sibling completes. Scope binding and formal-history isolation remain intact.

## Deployment boundary

Opt-in 2 is proposed for a dedicated isolated side process only. No production configuration is written. Per-agent task concurrency is not a global CPU/model quota or proof of safe parallel engineering writes. Explicit task resources and separate worktrees remain required before actual multi-writer use; no automatic permission escalation. Natural runtime exit with residual watchers is not certified. Exact grant/enablement and cutover require separate scope decision.
