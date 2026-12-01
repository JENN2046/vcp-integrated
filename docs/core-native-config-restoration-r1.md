# NCC-05 configuration domain restoration

> Operational tooling now lives in [scripts/ops/ncc-05](../scripts/ops/ncc-05); old paths below identify the recorded historical candidate. No production recovery payload was relocated or modified.
>
> Historical candidate evidence. The architecture direction confirmed on 2026-12-01 is defined in [Core Sovereignty Contract](../AGENTS.md#3-core-主权契约core-sovereignty-contract). This receipt records its tested implementation, not approval to retain all of its mechanisms or a production activation claim.

Status: real noncredential private guidance restored into an operator-only staged configuration on Tencent Cloud; production installation remains NCC-06.

## Actual restoration

The existing native config parser was used on the actual native configuration and existing Core environment on the same host. Only allowlisted short descriptive values VarHome and VarUser were carried over unchanged. Their actual bytes were never exported, included in receipts, or added to Git. The native default and report timezone were verified as Asia/Shanghai and restored. VarSystemInfo is rebound to the current Core-centered Linux/desktop/PWA deployment; VarRendering is narrowed to cross-client-safe text rather than copying the native desktop-specific HTML/JavaScript/interactive rendering instructions. VarVCPGuide is rebound to the current real tool-discovery and execution boundary.

The first staging attempt rejected VarHome because its ordinary ASCII mathematical symbol was outside the conservative text whitelist. No prepared directory or private payload was created by that attempt. Metadata-only review identified the symbol class; the revised whitelist admits only the additional safe literal symbols +, = and ~, not quoting, path, shell separators or credential markers. Regression evidence and the original failed public stage are retained.

Actual root-owned prepared directory:
- /var/backups/vcp-integrated-core/r2-ncc05-config-restore-r2-20261201/prepared
- core-guidance.env: 25 additive settings, mode 0600; actual private values readback-equal to native source.
- TVStxt/CoreAvailableTools.txt and CoreJevStatus.txt: two reviewed new templates, not replacements of existing TVStxt.
- ToolConfigs/jev_third_party_policy.json: explicit selected-empty policy.
- RESULT.json and parent STAGE-RECEIPT.json: metadata only, no private values.
- Existing core.env, original native config, live TVStxt, policy state, service PIDs and database metadata were unchanged by staging.

The helper restoreNativeGuidance.cjs is staging-only and uses the native parser. It validates all inputs before creating output, never copies complete env files, refuses conflicting existing values or policy/assets, and never overwrites a prior stage. The output is a restricted literal EnvironmentFile fragment; production must still validate actual systemd environment loading as part of controlled deployment. No provider key was copied or used.

## Resource admission decisions

| Domain | Observed state | Decision |
|---|---|---|
| Diary/RAG | Core dailynote directory empty; legacy has 11 direct subdirectories; Core native-capability-grants.json absent; diary plugin manifests blocked | Preserve guidance fallback until actual data migration and explicit stable owner grants. Reuse native read/search guards; review diary mutation authority separately. |
| Forum | Native forum stores under knowledge-root/dailynote; plugin mixes read, creation, reply and local image operations; Core plugin blocked | Do not admit a mixed write capability or copy forum data merely to restore a prompt. Review resource and operation scope. |
| Stickers | Core nativeStickers projects message-owned assets to authenticated mobile route; Core image root absent and ImageServer blocked; original native image root has 26 direct subdirectories | Reuse native message-resource route when approved resource root and authorization are established. Do not copy old Image_Key or expose it in prompts. |
| Rendering | Native inline guide contains HTML, JavaScript, formula and interactive instructions; PWA NativeStickerText uses text interpolation plus controlled sticker images | Use current cross-client guidance; original desktop guide remains intact pending client-specific capability review. |
| JEV | Existing native tool provider provisioned; both Core credential slots absent; no existing selected policy file | Stage public defaults and explicit deny-all. Operator provision and synthetic external provider test remain required. SuperDice direct protocol independent of invalid JEV enum declaration. |
| Toolbox / TVStxt | Existing toolbox map byte-equal; preprocessor/approval policies and several native template bodies differ | Preserve live files and 79 blocked manifests; only add the two new public templates and absent selected-empty policy. |

## Release gate

NCC-06 must use the complete candidate chain, not activate the fragment on the old e85cc14 program which lacks NCC-04/05 authority guards. Reverify staged values and current conflict-free config; include both environment and persistent template assets in cold backup and rollback procedure; check actual service-account readability and systemd environment-file roundtrip; verify initialized rule authority rollback compatibility; complete physical Windows and PWA acceptance. Production release filesystem had about 1.30 GB free at read-only audit. No removal of retained rollback releases or overwrite of a live release is authorized by this staging operation. Actual provider and tool roundtrip remain outstanding.

Final native isolated regression: 36/36 passed, including 3 restoration tests and earlier Core rule/admission/native execution tests. No production deployment or device grant change; no external provider request made by this task.
