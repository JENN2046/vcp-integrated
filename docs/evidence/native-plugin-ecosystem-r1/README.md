# Native plugin ecosystem R1 — source inheritance checkpoint

Date: 2026-11-29. Product baseline: a6a8ca5fde8a86278cd9abfe55707c898a9ef496.
Pinned upstream source: 699ed4b3a0c0b08124cb8f8cf14f7e154f00af24.
Status: SOURCE_INHERITANCE_PASS / RUNTIME_ACCEPTANCE_PENDING.

## Scope and ownership

VCPToolBox owns the original plugin discovery, execution, approval, configuration and domain state. Core retains official conversation / Work facts and common execution contracts. No Core, host loader, desktop or existing plugin implementation changed. This is a source-inheritance candidate, not a parallel plugin engine. Native .block manifests are temporary staging state; no per-plugin Core allowlist or production activation is introduced.

Linux service does not need the Windows host PowerShellExecutor or server VCPEverything (Everything HTTP on the local host). OldPowerShellExecutor, Windows ScreenPilot, WindowSensor and Wallpaper Engine VCPWEWallpaper / VCPWEWallpaperUI remain desktop-domain capabilities and are not copied into the server. Existing desktop sources are not deleted. Desktop VCPEverything already has Linux/macOS implementation; CodeSearcher and MediaShot have cross-platform code. Do not classify those as Windows-only. Do not reintroduce NativeSync shared execution.

Platform evidence at pinned revisions: upstream Plugin/PowerShellExecutor/PowerShellExecutor.js (powershell.exe, where.exe); Plugin/VCPEverything/local-search-controller.js (local Everything HTTP); integrated apps/desktop/VCPDistributedServer/Plugin/{OldPowerShellExecutor,ScreenPilot,WindowSensor,VCPWEWallpaper,VCPWEWallpaperUI,VCPEverything,CodeSearcher,MediaShot}. ScreenPilot README identifies Windows-only Win32/DXGI/UIA; WindowSensor sensor-wrapper.js + sensor.ps1 identify Windows collector; wallpaper README identifies registry and Wallpaper Engine runtime. Platform omissions apply to Linux service packaging, not client retirement.

## Reconcile 79 previously enabled manifests

- 27 already present as blocked in product baseline: retained unchanged.
- 39 missing plugin directories: imported native fixed source (293 files). LinuxShellExecutor/config.env omitted; no live credential/config copying. SSHManagerService was already blocked at upstream.
- 5 source-only plugins: original matching shared source preserved; 17 missing source/manifest/resource files restored (EmojiListGenerator, ImageProcessor, PlaceholderExplorer, PlaceholderExplorerCommand, WeatherReporter).
- 2 existing customized implementations: AgentAssistant and DailyNoteSearcher require precise seam review before restoring native manifests. Do not overwrite existing lifecycle or add Windows executable artifacts to Linux service.
- 1 retired NativeSync: no restoration.
- 1 SkillBridge: pending native package/build-output separation, not excluded by platform.
- 2 desktop execution ownership cases: CodeSearcher, PluginSourceViewer remain client-side pending route review; no duplicate server execution.
- 2 private provenance cases: JennShootingOperations, VCPQQBotServer require source provenance. No private production code copied in this task.

44 plugin directories received additions, 310 new files. All added active upstream manifests staged as native .block; none enabled. Existing 27 blocked manifests unchanged. The grouping describes coverage, not proof of runtime compatibility.

## Validation and open gates

Source exact Git blob match: 293/293 in first batch; JavaScript --check 126, Python AST 29, no syntax failures. Second batch: 16 preexisting shared blobs and 17 new blobs exact, new source syntax checked. No ignored import path or credential-pattern match detected by limited static scan; this is not a general secret/security audit.

DynamicToolBridge upstream manifest references nonexistent noop.js; upstream itself does not contain it. Native dynamicToolRegistry / semantic modules and admin route are already in the baseline, and server.js initializes registry. Do not fabricate noop.js; verify the original registry/config execution contract before enabling. UserAuth lacks communication field in upstream manifest; verify actual loader semantics rather than rewriting it. Current system python3 has numpy but not scipy/sympy (SciCalculator requirements); isolated candidate dependency environment remains to be verified. The initial source plan failed before any source write on an over-strict UserAuth check; retry recorded original manifest without modification.

Next gate: isolated native plugin loader/discovery plus real native execution, with existing generic ToolApprovalManager, Work and distributed ownership boundaries. Start with memory native plugin injection (LightMemo, RAGDiaryPlugin, DailyNote), then Agent/variable and tool workflows. Resolve source and dependency exceptions, run focused real tests, and only then approve production deployment. Do not enable all plugins as a batch or duplicate original APIs, data stores, or retired Shared mode. No production deployment, persistent VCP memory write, push, or private data modification.
