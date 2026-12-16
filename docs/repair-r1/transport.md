# 文件、桌面与原生回执

## D01、D02 的配置影响

隔离基底 950ce81b 的 ServerFileOperator 在空白目录配置下能读取合成文件，批读全失败还会返回 success。旧版允许绝对路径绕过只读范围。新版两端共用 `@vcp/core-rules/file-operations`，发布闭包需包括该导出及文件。管理端保存目录前检查有效性，空集可用于撤权。

| 输入或现象 | 新行为 |
|---|---|
| 无配置、明确空值 | 分别显示 unconfigured、empty，均不授权。服务端插件显式空值压过环境默认，未指定时仍按宿主环境取值。桌面延续进程环境优先于托管配置的顺序。 |
| 原来的相对根、目录不存在、链接根或多个根中有无效项 | invalid，整组停用。切换前请检查已有绝对目录、包含的 Canvas 和下载目录。未自动打开原桌面 Canvas 目录。 |
| 有效范围 | 按平台路径层级、根的设备号、inode 和创建时间检查。现有链接和多硬链接文件不可访问，复制、移动两端和自动改名目标都检查。未证明可抵抗外部进程在检查和系统调用之间恶意换目录。 |
| 根、注册或设备变化 | Core 接纳时保存不含凭据的绑定，执行还需核对活动清单和当前目标。新设备不会接收旧操作。桌面 FileOperator 属于常驻模块，配置生效需要按原宿主约定重新加载，未把 ProjectForge 的工作区映射视为文件授权。 |
| 终端故障 | Linux PTY 在建立会话前区分缺少可执行终端与启动目录不可用。命令返回 127 是排查提示，不能排除先前写入。 |

## D03、D04 的装配与授权

2026-12-16 脱敏加载名单的 52 个名称在离线发行清单各有一份匹配。按无私有配置的离线条件，LinuxShellExecutor、PluginManager、MediaRenderer 三项声明 requiresAdmin，UserAuth 不在该加载名单。ServerFileOperator 缺少范围。其余 48 项仅完成名称对照，未由此推断健康、依赖完备或可执行。

原生插件管理器将来源、设备连接代号、已报告的平台、范围版本、初始化或静态刷新失败及管理前提提供给插件列表与工具描述。托管配置仍由 nativePluginState 管理，目录帮助文字变更只接受对应旧契约，其他变化仍用旧拒绝路径。Core 发现本地 UserAuth 未登记、加载异常或缺少原件时在审批前报错，不触发补生成。普通批准、配对和可信人类签署均不提供管理身份。未生成或启用真实管理认证，未进行管理写入正例。

## E01、E02 的判定

Core 连接认证、原生请求号、目标连接、注册身份、调用号、范围版本、原命令序列及逐项结果须对应。服务端从已发出的指令推导纯读，忽略客户端自报的效果。WebReadFile 会落盘，归入可能变更。原生 stdio 只认内置目录和执行入口。成功写标为 accepted，表示收到原生受理或成功响应，下载任务仍需另行核实完成。已配对设备负责自身插件的实际执行，未对设备进程做远程证明。

- TOOL_NOT_SENT 仅代表传输发出前的确定失败。已发送后断连、超时、取消及证据不符不能据此结算。
- TOOL_READ_FAILED 和 TOOL_READ_RETURNED 对应受信纯读。单读和批读同义。同一执行上下文内，完全相同的失败参数不再次派发。
- TOOL_PARTIAL 记录写相关错误和已返回的子项，保留未决保护。旧桌面缺逐项依据时，报错和可能误报成功的文件批次保留原保护。未改写旧库。
- 可按提交回退运行时代码。已有受理与未决记录应保留，切勿重投；回退前确认旧端读取兼容性和目录授权，旧版空值存在开放风险。

## T03、T05、T06 与 G04 的验证边界

使用 Node 24.22.1、独立合成 HOME、TMPDIR，全部网络试验限本机回环。构建前运行 `node apps/desktop/scripts/build-shared-renderer-rules.cjs` 和 `node scripts/build.mjs --mobile`。日志在独立施工树同级 evidence 目录。

- `node tests/run-host-suite.cjs native --test-force-exit -- core-native-execution.test.cjs core-ws-transport-final.test.cjs core-file-transport.test.cjs core-single.test.cjs`。真实 TLS、WS、桌面执行适配器、文件插件、Core SQLite、手机 API、独立批准与本地合成模型，验证缺文件反馈、同话题下一问、无重投、换机、旧节点、伪造回执、未发出、断连与写后失败。另含原生普通审批、取消、超时、函数注入及压缩。37 项通过，见 host-repeat.log。前次误将没有设备连接的 TopicSponsor 视为桌面目标，已修正并复验。
- 两端文件专项 15 项通过，含文件 URL、跨设备移动回退、解析器和替换。Electron ABI 149 以 Node 模式运行 Linux 原生 node-pty，合成 HOME 实测启动目录、缺 shell、缺目录及 127，见 pty.log。
- `node --test --test-force-exit apps/server/tests/{trustedDiaryWriteApproval,signedHumanApproval}.test.js tests/native/core-ws-review.test.cjs` 使用测试专属 /tmp 子目录，15 项通过。先前非 /tmp 目录被原生测试信任策略拒绝，未修改策略。见 trusted-final.log。
- `node --test apps/desktop/tests/{native-connections,core-ws-client,native-context-compaction-boundary,distributed-bind-address,native-result-delivery,native-websocket,native-websocket-redaction}.test.cjs apps/desktop/tests/connection-settings.test.mjs apps/server/tests/{distributedReconnectAndHeartbeat,pluginEmptyConfigGlobalFallback}.test.js` 共 201 项通过。给旧 VM 夹具补入当前宿主依赖后复验。覆盖独立开关、撤权、断线重连、旧票据、回执与展示失败。普通通知有响应不能证明用户看见。见 g04-fixed.log。
- 未验 Windows 真机、正式配置、真实管理身份、生产插件全量加载、真实外部模型和通知实际触达。历史 Windows 路径与 PTY 故障仍不能归因到具体设备。
