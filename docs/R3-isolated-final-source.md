# R3 isolated independent document intake

This is a native **synthetic isolation** launcher, not a public endpoint or a
production connector. It requires POSIX Unix sockets, Node with `node:sqlite`,
and the existing signed, persistent, loopback-only isolated R3 Core. Use a short,
canonical private directory; do not use production directories or credentials.

## Start and send one document

From the repository root, with the same Node as the isolated Core:

```sh
lane=$(mktemp -d /dev/shm/r3-source-XXXXXX)
node apps/server/scripts/r3-final-source-cli.cjs init "$lane"
```

The printed object (also in `binding.json`) is only the public issuer fingerprint,
opaque resource, and document version. Sign a **new** one-off original duty
through the native trusted commitment confirmation with
`evidenceSource: "original-topic-owner-document-choice-v1"` and `sourceIssuer`
equal to this exact object. The signer displays the exact scope; the CLI
does not sign or modify the original duty. Existing signatures stay unchanged.
In the persistent isolated desktop, only a verified configured source appears
as a separate commissioning action. This does not change ordinary accept.
To provision this narrowly, initialize a fresh short private lane with the
CLI on the isolated host. Put only its receiver directory at
`<isolated-state>/host/r3rx`, retaining ownership and mode 0700 and marking
the transport token 0600; copy the public `binding.json` into that receiver
at mode 0600. Keep the producer private, outside the Core-readable state.
The CLI source must target that exact receiver, so use a trusted bind layout
or explicitly update only the source-side private receiver-path configuration
before starting its daemon. The persistent launcher infers nothing without
the directory; malformed/missing binding never advertises this option.
Check the exact fingerprint in the regular trusted confirmation dialog.

Add these two settings to **only** the existing isolated Core configuration,
then start/restart that isolated Core as usual with its normal signed-commitment
configuration:

```sh
VCP_CORE_R3_FINAL_SOURCE_ISOLATED=1
VCP_CORE_R3_FINAL_SOURCE_RECEIVER="$lane/receiver"
```

Run the source service in a separate local process:

```sh
node apps/server/scripts/r3-final-source-cli.cjs serve "$lane/source"
```

In another shell, use only the writer credential directory and an explicitly
selected, synthetic UTF-8 text file (maximum 4 KiB):

```sh
node apps/server/scripts/r3-final-source-cli.cjs draft "$lane/writer" ./synthetic.txt
node apps/server/scripts/r3-final-source-cli.cjs finalize "$lane/writer" <hash-returned-by-draft>
```

Draft does not deliver. Finalize is immutable and reports only the source's own
state/hash. The source reads back the committed SQLite bytes and signs the exact
issuer, resource, version and hash. The private receiver rechecks the signed
original duty, acceptance time, expiry and live authorization before recording
one readiness receipt. Local source final never implies original acceptance,
review or publication. If the receiver is unavailable the final stays durable:
the source daemon logs a sanitized transfer status and an explicit repeat of the
same finalize, or one source restart reconciliation, can replay the same
receipt. There is no periodic polling. Retry does not create another review.

The writer token works only on the source socket. The separate transport token
is never returned by writer operations; writer is not paired to the original
workspace, cannot read the original topic, and cannot directly start execution.
Both socket directories and configs are owner-only. This is application
credential/API separation for a single trusted operating-system administrator,
**not** isolation from someone who has the same OS account or can read both
private directories. Do not share the admin directory, source signer key, or
transport secret with a real producer. Removing the source admin `enabled`
marker revokes source writer/transfer use. It does not discard already verified
evidence; revoke the original duty to stop further original work.

## Reproduce the isolated smoke

```sh
node --test --test-name-pattern='R3 signed deposit.*choice-source-cli' \
  tests/native/core-chat-commitments.test.cjs
```

The smoke starts the actual source CLI in its own process, runs the independent
writer's draft/finalize commands, and connects to the native isolated Core via
the private receiver. The running same-topic work finishes first. The original
duty can elect to rest, then continue at a legitimate later opportunity, renew
its independent review and publish exactly one original-topic reply. Core and
source restart and duplicate finalize are checked. The model is scripted and no
real deployment, provider or normal daily client is used.
