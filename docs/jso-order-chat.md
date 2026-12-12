# JSO native order chat
Core owns the one native conversation and Work. JSO owns the entitlement, expiry, revocation and current order facts. The normal Core process and provider handle the turn. Neither side runs another model gateway or copies the model credential.

## Operator setup (disabled by default, not a deployment)
1. Install `examples/JSOBoard.txt` in the configured native Agent directory as `JSOBoard.txt` and add **one** native alias, `"JSOBoard": "JSOBoard.txt"`, using normal VCP agent management. Do not copy or edit a private agent. Register a new formal Owner and an **empty** seed topic for the same owner via existing VCP configuration, with `{{agent:JSOBoard}}` and an existing concrete chat model ID. The feature never provisions or edits owners or secrets automatically.
2. Set `VCP_ORDER_CHAT_OWNER` (stable Core Owner ID), `VCP_ORDER_CHAT_SEED` (Core topic key), `VCP_ORDER_CHAT_KEY` (JSO-to-Core credential), `VCP_ORDER_CHAT_AUTH_URL` (private JSO origin + `/internal/order-chat/authorize`), and `VCP_ORDER_CHAT_AUTH_KEY` (different Core-to-JSO credential). Credentials are app-specific, unrelated to the model key. Do not print, embed in URLs, or commit them.
3. On JSO use its existing R5 ACTIVE gate. Set `JSO_KAKA_BOARD_RUNTIME=enabled`, `JSO_KAKA_BOARD_ORIGIN` (public HTTPS order page origin), `JSO_KAKA_CORE_STORAGE_ID` (the existing Core storage identity), `JSO_KAKA_STATE_DB` (private .sqlite for JSO order entitlement; a new path, not an older Kaka preview DB), `JSO_ORDER_CHAT_CORE_ORIGIN` (private HTTPS origin or authenticated host loopback origin), `JSO_ORDER_CHAT_KEY` and `JSO_ORDER_CHAT_AUTH_KEY` (match paired values). JSO's previously used order page and browser endpoints are stable; these legacy env names do not select the private Kaka persona.
4. Both internal paths must be denied on public ingress. The Core internal route accepts only loopback transport to its existing listener, the dedicated credential, and the pinned storage ID. If JSO runs in Docker, verify private reachability to that listener and reverse-proxy ACLs before any deployment; no existing public route or listeners need to be widened. Verify callback reachability using the JSO app, not a fixture that only returns success. See the rollback procedure below.

## Boundaries and tests
- JSO maps opaque scope to verified submitter × order, assigned by its existing operator-authorized workflow. Core keeps topic ownership under its existing topic row, not an entitlement cache. Core reads no JSO database. The authenticated callback checks the live JSO entitlement, request ownership and current order; timeout, invalid response or revocation stops the attempt before the native Provider fence. No auto-resend; original receipt remains scoped. An already dispatched request cannot be recalled; browser history and receipt remain subject to live access.
- Business turn uses only native persona, its own bounded text history, and current authorized order facts. It runs through the same execution/sink, with existing text-only dispatch guard, no global prompt expansion, no private variable resolution, tools, attachments, auto-compaction, global context snapshots, model trajectory, or OneRing/Tavern settlement. Daily VCP path unchanged. Ordinary workspace device credentials cannot read an order topic.
- Focused test: `node --test --test-force-exit tests/native/core-order-chat.test.cjs`. Set `JSO_TEST_ROOT` to the companion JSO worktree to run against the actual JSO HTTP app and SQLite authority instead of the standalone callback fixture. The Provider is synthetic for both modes. Also run native persona, capabilities and model trajectory tests.


## Rollback: disable the feature, do not downgrade the live database
1. Block new order-chat submissions. Keep the JSO authorization callback up while accepted Work drains or is reconciled using the existing Core lifecycle. Stop if any order Work remains unsettled. Do not delete the owner or its topics to force a drain.
2. Disable JSO order chat and remove `VCP_ORDER_CHAT_OWNER` from the Core service configuration. Restart the **same order-isolation-capable Core build**, with the **same live SQLite database**. Do not delete any order records. Verify the internal entry is closed, private order topics and messages remain absent/inaccessible to ordinary devices, and ordinary Core chat is still available.
3. Never point an older Core build that predates `CORE_ORDER_TOPIC_ISOLATION_V1` at this database after a single order topic has been created, including tombstoned topics. The managed Git updater refuses an incompatible target or automatic reversion before it can start on order data. For manual release-pointer or systemd changes, enforce the same preflight; old binaries (and old updaters) cannot enforce it themselves. If the current build cannot run, use another reviewed isolation-capable build or keep Core stopped pending recovery. Do not restore an obsolete snapshot over confirmed live history.

The first-use JSO flow still requires an administrator to verify the submitter and issue a scoped, revocable order invitation. It does not derive order access automatically from an existing login.

## DingTalk enterprise robot Stream, phase one

Use the [sanitized environment template](examples/jso-dingtalk.env.example) with the normal `apps/server` start command and a dedicated local Core data directory. Only `VCP_JSO_DINGTALK_ENABLED=1` opts in. Startup awaits the existing Stream adapter and rejects an invalid configuration, missing seed, or failed handshake before opening the server listener. Core drain stops the connection and cancels pending transport operations.

Each member row binds the three DingTalk sender/conversation identifiers to one JSO resource and its own JSO-issued planner token. The adapter calls the existing JSO agent handler over loopback using only `read_state` and `preview_calendar`. JSO authorizes both reads. The adapter verifies the bound resource for every session before filtering. It projects only non-cancelled sessions overlapping today or tomorrow (including trailing buffers) and both days' calendar windows in JSO's business time zone. The 12,000-byte facts limit still applies; oversized results are rejected, not truncated into apparent availability. Supply secrets through the isolated service environment.

In the dedicated DingTalk host, map the native `JSOBoard` alias to [JSOBoardDingTalk.txt](examples/JSOBoardDingTalk.txt), not the order-chat example. For a scoped application lookup, JSO's legacy `order_closed` plus `shootingCompleted: true` means the shoot is complete; delivery is reported separately. The flag's absence does not establish cancellation. No file paths are forwarded.

The server lockfile pins a package built from the official SDK tag `v2.1.6` at commit `b6701926e1532ec5b8a7e1a3988a7179fd7fa2b5`. The tag's own manifest reports `v2.1.5` and npm does not publish a stable `2.1.6` tarball. The local tarball preserves the tagged manifest and license. It was built with the upstream lockfile and Rollup configuration, changing the build configuration's JSON import assertion to the Node 24 import attribute syntax. This does not change the SDK source. [Official SDK tag](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/tree/v2.1.6)

Only the robot callback topic is subscribed. The existing enterprise, robot and member binding admits private text into the Core ledger. The adapter uses callback header `messageId` for ACK after the Work receipt commits, and business payload `msgId` for deduplication. An admitted Work can outlive the Stream connection. An unacknowledged callback can be redelivered with a new header ID. Phase one opens one SDK connection per host instance and requires an explicit host restart after disconnection. [Official Node SDK v2.1.6](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs/blob/v2.1.6/src/client.ts)

Replies use the app access token and the official `/v1.0/robot/oToMessages/batchSend` endpoint with the bound sender's staff ID as the sole recipient. `processQueryKey` records API acceptance. Delivery and read status are unverified. A missing or ambiguous send result stays `unknown` in Core. Inspect the original receipt before any manual reconciliation. A crash after ACK and before outbound dispatch can leave a completed Work with no delivery receipt. Phase one provides no background replay. [App access token](https://open.dingtalk.com/document/orgapp/obtain-the-access_token-of-an-internal-app) · [Single-chat robot API](https://s.apifox.cn/apidoc/docs-site/467052/api-140273128)

On QLL-6, run the isolated planner check from this checkout with Node 24 and the companion checkout alongside it.

```powershell
$env:JSO_TEST_ROOT = (Resolve-Path ../jso-fixture).Path
node --require ./tests/collaboration/fixtures/loopback.cjs --test tests/native/core-jso-dingtalk-planner.test.cjs
```

The test uses JSO's application test composition to create and schedule one synthetic work order in a temporary Schema 12 SQLite database. It reopens the store read-only and calls the native planner HTTP handler with an ephemeral planner identity scoped to the test resource. The planner's authorization covers that resource and its assigned work. `read_state` exposes the order and session, and `preview_calendar` exposes calendar windows for the resource. The test closes both listeners and removes the temporary data.

Before enabling, confirm the intended host composition and SDK version, authorized credential injection, the enterprise robot's Stream and single-chat send permissions, the approved member scope and exact sender/robot/conversation identifiers, and live sender-to-resource mapping through the restricted JSO planner. Exercise first-launch maintenance on a supported POSIX host when validating that deployment path. Verify the SDK lifecycle, callback fields, ACK/redelivery and send receipts in an explicitly approved test tenant and member scope.

### QLL-6 offline Coffer hold

Run this command from the isolated checkout with Node 24, existing server test dependencies and the verified `../jso-fixture` companion checkout.

```powershell
node tests/run-jso-dingtalk-acceptance.cjs --offline
```

The command without `--offline` exits before creating anything. The opt-in run starts a child with a minimal environment and loopback-only TCP/DNS. It seeds one JSO order and scheduled session using JSO's business HTTP fixture, closes the writer and exercises JSO's authorized, read-only planner HTTP handler. The order is scheduled on the fixture date, 2026-10-12. Today's calendar preview uses JSO's business time zone and may have zero windows on a closed day.

Core starts closed and creates the empty `JSOBoard` seed through its existing local configuration methods. A disposable copy of the closed Core database runs the real host and native chat execution with a fake Stream client, fake DingTalk API responses and a synthetic loopback Provider. The assertions cover exact sender/conversation binding, local bearer authentication, a durable Work before ACK, the real planner facts reaching the Provider, one private reply attempt on redelivery, and Stream shutdown on drain. The exercise copy is removed. On success, keep the printed `.runs/jso-dingtalk-planner-*/hold.json` and its whole directory together. It contains the JSO order and the empty Core seed with all listeners stopped. The manifest records fixture IDs and the simulated result. Runtime tokens exist only in memory for the run.

### Sender identity before enabling the bridge

1. An authorized directory operator confirms Jenn's enterprise `userid` in the intended organization using DingTalk's user-details API or an approved directory record. Match that value exactly to the callback's `senderStaffId`. Treat `senderId` and `conversationId` as opaque values scoped to the enterprise, app and one-to-one robot chat. Directory lookup alone provides insufficient evidence for the full binding. [DingTalk user details](https://dingtalk.apifox.cn/api-139715614) · [Robot callback fields](https://s.apifox.cn/apidoc/docs-site/467052/doc-3528056)
2. Prefer existing, authorized Stream callback records from Jenn's direct chat with that exact robot. If unavailable, stop before enabling the bridge. A separately authorized operator can arrange receive-only capture via the approved robot tooling, with the bridge and outbound replies disabled and Jenn confirming the test events herself. Compare two distinct private text events for exact agreement on `senderStaffId`, `senderId` and `conversationId`, along with `senderCorpId`, `chatbotCorpId`, `robotCode` and `chatbotUserId`. Expect `conversationType` to be `"1"` and each business `msgId` to differ. Preserve identifiers verbatim in restricted configuration and record only the verification outcome in shared evidence. Exclude message bodies, webhooks and tokens from identity records. Re-verify after an account, app, tenant or conversation change. [DingTalk Stream protocol](https://opensource.dingtalk.com/developerpedia/docs/learn/stream/protocol/)

### QLL-6 private-reply launcher

Stream registration and two private inbound callbacks passed on QLL-6 in the separate receive-only capture, which has exited. Jenn confirmed the subsequent private round trip with the synthetic Provider and authorized the JSOBoard milestone on the same verified route.

With Node 24, the installed pinned CommonJS SDK and the verified `../jso-fixture` companion checkout, pass the existing, closed `.runs/jso-dingtalk-planner-*/hold.json` as `$hold`. Keep both held SQLite databases checkpointed and all processes using them stopped. Each invocation uses fresh copies under `.runs/coffer-reply-*`, an empty conversation and a fresh in-memory planner token restricted to the held resource. The JSO planner is the real loopback HTTP handler with SQLite opened read-only and writes disabled. Startup verifies the held order and scheduled session, validates both days in the JSO business time zone, and checks a cross-resource denial. All rehearsal modes use the synthetic order’s scheduled date as today. The isolated Core resolves `JSOBoard` to [the DingTalk-specific prompt](examples/JSOBoardDingTalk.txt). The native execution path must put `latestAuthorizedJsoFacts` into the turn before the loopback synthetic Provider returns its fixed test reply. This validates transport and fact plumbing. Real model behavior remains untested.

```powershell
node tests/run-coffer-private-reply.cjs --dry-run $hold
```

The launcher defaults to closed. For the live window, Jenn must authorize the time and member, and the operator must confirm the same verified enterprise, app, robot and private route, outbound one-to-one robot send permission, and access to the DingTalk gateway and API. Keep capture stopped. Inject just these runtime inputs into a private process environment using the operator's existing credential controls. Do not paste values into the command, a checkout file, or shared logs.

- `VCP_JSO_DINGTALK_ENABLED=1` and the explicit `--live` flag
- `VCP_JSO_DINGTALK_CORP_ID`, `VCP_JSO_DINGTALK_ROBOT_CODE`, `VCP_JSO_DINGTALK_CHATBOT_USER_ID`
- `VCP_JSO_DINGTALK_CLIENT_ID`, `VCP_JSO_DINGTALK_CLIENT_SECRET`
- `VCP_JSO_DINGTALK_ROUTE`, a JSON object containing exactly `senderStaffId`, `senderId`, and `conversationId`

```powershell
node tests/run-coffer-private-reply.cjs --live $hold
```

Wait for `ready`, then have Jenn send the emitted test phrase once in the verified one-to-one chat. The window selects one business message ID and leaves redelivery to Core's existing deduplication. `ack-attempted` reports a local SDK call after admission. `callback-result` reports the adapter outcome. The final `ledger` receipt reports committed Work and API acceptance, with the original `processQueryKey` retained in that run's SQLite. API acceptance and Jenn seeing the reply are separate observations. End the window with Ctrl+C after Jenn confirms visibility or when a failure appears. The launcher requests shutdown after 120 seconds from launch and gives cleanup up to 10 more seconds. A `closed` receipt confirms the worker completed shutdown. Preserve the run copy if a receipt is missing or `unknown`, or if shutdown had to be forced. Inspect the original Work and record the outcome without replay or alternate send. Close the private environment to remove the runtime bindings. The run never opens a Core listener and doesn't start the production server.

### QLL-6 JSOBoard two-turn acceptance

```powershell
node tests/run-coffer-private-reply.cjs --agent-preflight
node tests/run-coffer-private-reply.cjs --agent-dry-run $hold
node tests/run-coffer-private-reply.cjs --agent-dry-run-unknown $hold
```

The two dry runs use the existing closed Coffer hold, a fresh Core copy and the real local, read-only JSO planner. The first question asks about today's schedule and carries a unique run marker. The second message is exactly `那明天呢`. The held order's date anchors today at 2026-10-12 in JSO's `Asia/Shanghai` business time zone. Each Work reads the resource state and a calendar preview for October 12 and 13. The offline mock checks the scoped order and session, both dates' calendar windows, the selected model ID and the prior user and assistant messages in turn two. Its replies use the session time and the next day's verified working windows. The dry runs restrict TCP/DNS to loopback and stub both DingTalk operations. They cover two committed replies in one private topic and a separate run where the second delivery remains `unknown` after redelivery with a single send attempt.

For a supervised run on QLL-6, use the same verified enterprise, robot, staff ID, sender ID and private conversation as the Coffer round trip. In addition to the Coffer inputs above, the run requires Jenn's existing approved isolated Provider and these settings in the private process environment.

| Input | Required value |
| --- | --- |
| `VCP_JSO_DINGTALK_PROVIDER_URL` | The approved isolated Provider origin, without credentials, path, query or trailing slash. The native client posts to `/v1/chat/completions` and rejects redirects. The launcher accepts HTTPS origins and explicit-port HTTP origins on `127.0.0.1`. |
| `VCP_JSO_DINGTALK_PROVIDER_MODEL` | The exact approved model ID accepted by that Provider. Core freezes this model on Work admission using the existing native `JSOBoard` alias. |
| `VCP_JSO_DINGTALK_PROVIDER_API_KEY` | The existing isolated Provider bearer credential, injected through the operator's private credential controls. |

Preflight checks only the origin and model ID format. A ready receipt leaves the credential, endpoint reachability and model availability unchecked. It opens no listeners, reads no key and makes no network requests. The offline worker used Node 24.21.0. Its Provider URL and model ID were missing, and the bearer credential and network were unchecked.

When the approved isolated inputs are available, use `node tests/run-coffer-private-reply.cjs --agent-live $hold` in the supervised window. Send the emitted first question once. After `follow-up-ready` and after Jenn sees the first reply in the same private chat, send the emitted follow-up once. Record API acceptance and Jenn's observed reply text separately. The process closes after the second result, a non-accepted primary result, disconnect or the existing 120-second window. A hold records one live run claim before Stream connects. If delivery is ambiguous, preserve the claim and the referenced run ledger and inspect the original Work and chat. Do not replay a message or use a fresh hold to retry it.

### QLL-6 resume after the accepted Mini first turn

Keep the original run and its writers stopped. With Node 24, check the original claim and ledger offline before scheduling the supervised window.

```powershell
$hold = '.runs/<held-folder>/hold.json'
node tests/run-coffer-private-reply.cjs --agent-resume-check $hold $sourceRun $originalWorkId
node tests/run-jso-dingtalk-acceptance.cjs --offline
```

Set `$sourceRun` to the basename of the stopped first-run directory and `$originalWorkId` to its accepted Work ID from the local receipt. It copies the stopped Core database and any WAL, rebuilds the WAL index and checkpoints only the fresh copy. It verifies the hold's storage ID and exact seed, one completed Work, its two committed history rows, accepted API delivery and the isolated JSO database. The check requires no credentials or Stream connection. The offline suite also exercises a synthetic first turn whose acceptance record exists only in the WAL.

For the authorized window, use the original verified robot and member settings and the same approved isolated Mini Provider and model in the private environment.

```powershell
node tests/run-coffer-private-reply.cjs --agent-resume-live $hold $sourceRun $originalWorkId
```

The resume opens a new verified snapshot and matches the configured member to the original native topic before Stream connects. Its planner gets a fresh in-memory token scoped to the held resource and runs read-only with write admission disabled. Once `follow-up-ready` appears and Jenn has confirmed that the first reply is visible in the original private chat, send the emitted phrase exactly once. It is `那明天呢` with a fresh marker so an older copy of that question cannot enter this run. The first question never needs to be sent again.

Keep the `original-receipt` and `second-receipt` separately. DingTalk API acceptance and a reply visible to Jenn are separate observations. Keep `jso-agent-resume.json` in the hold and the copy it references, including after disconnect, timeout, or unknown delivery. The claim allows one resume window. If a check fails or a result is uncertain, inspect the retained ledger and chat before deciding whether to authorize a clean new two-turn run.
