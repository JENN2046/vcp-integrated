# RFC R2：统一设备身份与短时 WebSocket Ticket

- 日期：2026-11-30（UTC+8）
- 状态：`IMPLEMENTED_IN_CANDIDATE_AND_PRODUCTION_P2_PASS_PENDING_REMAINING_ACCEPTANCE`
- 审查基线：`3c5c657f9956ed445f1442165304bfba64ab0949`
- 文档定位：保留原 RFC 的设计、边界与验收要求。2026-12-01 核对：01a899b 实施提交已进入审查基线 24b1916f 和生产观测版本 e85cc14；未据此宣称本地 main 或公开 main 已合并。
- 首个切片：remote 模式的桌面端通知与本机分布式工具两个通道。
- 发布边界：P2 生产入口切换已通过（520d5b3），e85cc14 维护回执记录 Core 与 Windows 通道恢复；实体 PWA、实际工具调用、完整生产撤权/日志验收及旧 remote 入口退场仍需对应证据，高敏生产准入未放开。见 [版本口径](../README.md) 与 [R2 传输专项](../../tests/native/core-ws-transport-final.test.cjs)。本文件其余章节保留原设计时态与目标，不代表所有验收矩阵已通过；后续生产变更仍需明确批准。

## 1. 目标与范围

目标是让桌面设备通过一次 Core 配对建立身份，按服务端授权使用原生通知和本机工具通道。
长期设备凭据不进入原生 WS URL，普通设备与高敏可信人类审批继续严格分离。
采用短时、单次使用、限定通道的 Ticket，让原生连接模块只接触连接所需的窄范围凭证。
Ticket 是现有 Core 身份的派生凭证，不是第二套账号、权限数据库或鉴权服务。

本轮保留原生消息处理、插件注册、工具路由、取消与审批机制，只补身份接入和撤销生命周期。
不改成插件逐项准入，不重建工具执行系统，不增加 Redis、JWT 服务或外部身份平台。
local 模式和未来浏览器 PWA 的 WS 凭据承载另行设计，不强行套用 remote 桌面协议。
既有 PWA Core 会话及语音通道继续使用各自已有契约。

## 2. 设计时事实与需要纠正的前提

- `pairDevice.js` 是设备配对与管理 CLI；运行时验证由 `remoteAccess.js` 和既有配对会话模块承担。
- 设备会话沿用 `core.sqlite` 中的 `mobile_sessions`；名称不代表它只能承载手机。
- 桌面长期凭据由 Electron 主进程的 Core 连接服务持有，按既有系统密钥环机制保存。
- 当前 `desktop-reader` 具有 `read` 和 `execute`，其“只读”是配置只读，不是禁止发起 Work。
- 当前 `deviceId` 来自配对会话；重新配对会产生新 ID，不承诺它是硬件终身身份。
- 新配对不得自动继承旧设备的附加权限、通知补发身份或工具节点资格。
- local 模式现有边界是本机回环地址与服务端 Key；没有可直接套用的 remote 设备会话模型。
- 提案提出时原生 WS 使用共享 VCP_Key；R2 首个切片已为 remote 桌面提供两条设备票据入口，原生独立模式与其他 Key 消费者不因该切片自动退役。
- 其他原生 Key 消费者必须按实际使用清点，不随本 RFC 一次性关闭。
- 原生普通协议心跳可能未开启，部分原生连接有不同处理路径，不能把它等同于授权复核。

## 3. 权威与权限模型

设备身份、会话有效期、作用域和存储身份的权威仍是 Core 及其现有 SQLite 数据。
客户端开关表达用户是否启用能力，不授予服务端权限。
新增作用域沿用 `shared:<workspace>:<scope>`，默认不附加，不新增权限表。

| Scope | 能力 | 不授予的能力 |
|---|---|---|
| `read` / `execute` / `config` | 沿用现有正式会话、Work 与配置能力 | 不自动取得任何新增 WS 权限 |
| `notifications` | 接收对应工作空间的原生通知和普通审批卡片 | 不批准工具、不登记节点、不放行高敏审批 |
| `approve-tools` | 对当前工作空间内符合既有审批规则的普通待审批工具请求作出响应 | 不代替高敏可信人类准入、不越过既有审批目标与时效约束 |
| `distributed-node` | 作为原生本机工具宿主登记插件并响应服务端派发 | 不取得 Core 配置权、不取得高敏审批权 |

approve-tools 已实现为独立附加作用域；默认配对、已有设备与本 RFC 本身均不因此获得授权。
使用通知通道提交普通审批响应时，同时要求 `notifications` 与 `approve-tools` 当前有效。
展示审批卡片与批准操作分开：没有批准权限的设备不能因收到卡片而获得执行放行能力。
高敏操作始终经过既有 ToolApprovalManager、ApprovalReceiptAuthority、HumanClientAdmission。
`vcp_chat.c2` 等应用凭据和可信人类准入保持独立；Ticket 不能替代它们。

## 4. CLI 管理变更

桌面配对码签发可显式附加 `--notifications`、`--distributed`、`--approve-tools`。
默认角色及其现有作用域保持不变；设备可用能力必须来自明确的配对或后续管理员操作。
现有 CLI 提供 `ws-grant <deviceId> <scope> on|off`，只接受本 RFC 列出的附加作用域。
`list` 显示设备元数据、有效期和作用域；`revoke` 继续撤销既有会话。

附加权限变更必须使用事务或比较后交换，基于已读取的当前行更新：

- 会话不存在、已过期或已经被撤销时拒绝操作；禁止通过 upsert 重建它。
- 并发修改导致原行或作用域不一致时返回冲突，不能覆盖另一笔撤销或授权变更。
- 权限收回对后续签发、握手消费和已建立连接的复核使用同一权威数据。
- 修改作用域不改变设备 ID，不自动重签设备凭据，也不恢复旧会话。

## 5. Ticket 签发接口

首个切片提供 `POST /core/api/<workspace>/ws-ticket`。
请求使用现有 Core 设备 Bearer 凭据；新增端点强制要求 `X-VCP-Core-Storage-Id`。
该强制要求仅定义本次新端点，不暗中改变全部既有 Core API 的兼容行为。

```http
POST /core/api/<workspace>/ws-ticket
Authorization: Bearer <device-token>
X-VCP-Core-Storage-Id: <storage-id>
Content-Type: application/json

{"channel":"vcplog","deviceName":"VCPChat-Desktop"}
```

允许的 `channel` 只有 `vcplog` 和 `distributed`；设备名称是有长度限制的展示元数据。
客户端不能提交权威 `deviceId`、`workspace`、scope、节点身份或任意 WS 目标地址。
签发依次复用既有 HTTPS / Host / Origin、存储身份、桌面会话及 live 权限验证。
`vcplog` 要求当前 `notifications`；`distributed` 要求当前 `distributed-node`。
停止接纳新任务或服务关闭期间不再签发可建立新连接的票据。

```json
{"ticket":"<43-char-base64url>","expiresInSec":30,"wsPath":"/core/ws/vcplog"}
```

票据使用 256-bit 加密安全随机数，不落 SQLite；服务重启使旧票据自然失效。
响应使用禁止缓存语义；票据和设备凭据不得进入普通设置、渲染层状态或错误正文。
有效期不晚于签发后 30 秒，也不晚于关联会话的现有失效时间。

### 5.1 内存记录与资源边界

每张票据记录服务端确认的 `deviceId`、`workspace`、`storageId`、`channel`、`expiresAt`。
可以保存必要的会话关联，但不能依赖签发时的 scope 快照替代后续 live 授权。
每设备最多保留 4 张未消费票据；票据池同时有明确的全局总量上限。
过期记录在原管理器生命周期内回收，消费时仍独立检查时间，不能依赖清理已经发生。
先完成鉴权再占用额度；达到上限返回可区分的暂时限额错误，不撤销设备身份。
生命周期关闭时清空票据池；不引入常驻外部票据服务或独立清理进程。

## 6. WS 升级与原生接纳

允许路径固定为 `/core/ws/vcplog` 和 `/core/ws/distributed`。
Electron 主进程用 Node `ws` 的请求头传递 `X-VCP-WS-Ticket`，URL 不携带凭据。
Ticket 请求和 WS 连接均限定于当前已绑定的同一 Core origin，不跟随重定向。
服务端返回的 `wsPath` 必须通过客户端固定相对路径白名单，不能变成任意外部 URL。
高级设置中的独立原生 WS 地址不得收到 Core 长期凭据或 Core Ticket。

`WebSocketServer.js` 通过注入的 Core 授权接缝识别新路径；只使用一个原生 WS 接纳与清理生命周期。
可以借鉴 speech 接缝的请求归属和来源校验，不能照抄它另外建立第二个 WS server。
Core 接缝负责身份验证；接纳后的 transport provenance、客户端集合和消息处理复用原生实现。
拒绝握手必须在进入正常原生消息处理前完成，不能先接入再补身份。

### 6.1 消费时重新授权

1. 校验真实连接来源、可信同机 HTTPS 反代、Host 和 Origin；不能只相信客户端自报反代头。
2. 检查 Ticket 的格式、存在性、有效期、目标 channel 与当前存储身份。
3. 从 Core 再次取得关联会话，确认仍有效且当前仍具备该通道 scope。
4. 在同一不可重入的消费段内使票据不可再次使用，再执行原生升级接纳。
5. 将服务端验证的 device、workspace、storage 和通道身份绑定到连接上下文。

签发后撤销、降权、会话到期或存储身份改变，必须使未消费票据无法建立连接。
同一票据的并发握手至多一个进入接纳；不能在异步等待之间留下重复消费窗口。
升级中断、响应丢失或连接建立失败后不退还票据；重试获取新票据。
Origin 是来源检查，不是设备身份；Node 客户端可自行构造它，不能以此替代 Ticket。

## 7. 消息边界与原生能力保留

### 7.1 通知通道

`notifications` 是接收型权限；仅允许原生协议所需的连接维护和补发确认消息。
工具审批响应属于写动作，必须单独检查当前 `approve-tools` 与关联会话有效性。
响应必须精确匹配服务端 pending 请求、工作空间、时效及既有审批目标规则，并检查审批者的当前权限。
不得只凭客户端提交的 requestId 或“该连接已认证”接受批准。
任务发起设备不等同于审批设备：保留获准桌面处理同一工作空间内手机等其他端发起任务的原生流程，不新增每设备审批收件箱或禁止跨设备审批。
涉及高敏执行时，普通 scope 验证通过仍必须进入原有可信人类审批门禁。

通知补发身份使用服务端确认的 deviceId 与 storageId / workspace 组合。
`deviceName` 只用于显示，不能继续作为可冒认另一设备补发内容的权威键。
重新配对产生新 deviceId 后，不自动领取旧设备的补发队列。

### 7.2 分布式工具通道

复用原生完整 distributed handler，保留以下既有能力与对应检查：

- 插件注册与注销、工具结果回报、原生取消和执行关联。
- 节点报告、静态占位符更新、异步 callback。
- 音乐等原生扩展消息；继续受原有配置开关、消息校验和宿主能力约束。
- native conversation 使用其独立应用凭据与权限，不能由设备 Ticket 自动取得。

`serverId` 继续由服务端为每次连接生成；deviceId 是附加关联，不直接替换节点 ID。
保留现有同名分布式工具的归属规则，不借鉴权改造重设计插件调度或逐项准入。
必须验证两个真实设备、同名工具、重连替换及旧连接关闭时的归属和清理结果。
Ticket 只授予接入资格，不证明节点返回的数据可信，不放宽原有请求目标和结果匹配校验。

## 8. 活动连接边界与撤销

同一 deviceId、storageId、workspace、channel 的活动连接必须有界。
首个切片正常保留一个有效连接；允许受控的新旧连接交接，不允许无限并存。
交接成功后旧连接失去业务资格，迟到事件只能清理它自身登记，不能删除新连接的节点。
分布式工具忙碌时沿用现有拒绝切换语义，显式显示待应用或需稍后重试，不强制假装完成。

### 8.1 授权复核

新签发和新握手均实时查询当前会话；撤销不需要 CLI 向守护进程新增 IPC。
已有连接在原生 WS 管理器内进行授权复核，正常宿主运行下复核窗口不超过 20 秒。
该检查不能依赖默认关闭的普通网络心跳开关，也不能跳过带 native transport 的 Core 连接。
网络 ping/pong 与授权复核是两种判断；调度可以复用，但授权检查的开启条件必须明确。
同设备多连接可合并一次必要读取；数据库读取失败时不能把旧授权无限视为有效。

发现撤销、到期或缺少所需 scope 后，先禁止该连接继续业务、停止新派发并撤销节点登记，再发送 Close。
不能等待客户端回应 Close 才撤权；不配合关闭的连接沿用受控终止和资源清理路径。
关闭及清理必须幂等，旧连接事件不得影响已接纳的新一代连接。
在途工具按原有取消、结果核对和不确定状态规则处理；断线不等于已经取消，不自动重放。

20 秒是正常运行条件下的服务端复核目标，不是事件循环卡死、断电或网络故障下的硬实时承诺。
Core HTTP 请求、事件订阅和桌面状态分别按既有契约发现失效；不承诺空闲窗口必在 20 秒内变色。
验收分别记录撤销落库、服务端拒绝业务、撤注册、网络关闭和界面感知时间。

## 9. 错误与恢复契约

握手成功前返回 HTTP 错误与稳定机器错误码；此时不能依赖 WebSocket Close code。
握手成功后，关闭码表达已建立连接的失效原因，原因文本不得包含凭据或私人内容。

| 情况 | 处理 |
|---|---|
| 会话被撤销或过期 | HTTP `401 PAIR_REQUIRED`；已连接 WS 使用 `4401`，停止盲重连并投影需配对 |
| 会话有效，所需 scope 被移除 | HTTP `403`；已连接 WS 使用 `4403`，仅对应能力显示未授权 |
| Ticket 过期、已消费、服务重启丢失 | 专用 Ticket 错误码，重新换票并沿用退避；不标记 Core 需配对 |
| storageId 不匹配 | 复用存储身份冲突的 `409` 语义，不自动改绑或新建 Profile |
| 网络、维护或票据额度暂时不足 | 保留真实暂不可用状态和既有退避，不删除长期设备凭据 |
| 服务端尚不支持新能力 | 明确显示版本或能力不支持，不静默回退共享 Key |

暂停重连后，重新配对、重新授权后的显式应用或明确刷新可以触发一次重新核验。
客户端不得仅因通道 403 / 4403 把仍健康的 Core 显示成“需配对”。

## 10. 客户端改动

Core 连接服务在主进程内提供受限的按通道建连能力，长期凭据不交给渲染层或通用原生配置。
`nativeConnections.cjs` 和 `VCPDistributedServer.js` 都需接入新建连、错误分类及恢复流程。
换票请求、连接建立和旧回调继续受现有串行应用与代际保护，配置切换后丢弃迟到结果。
设置页和顶栏共用既有只读状态投影；不新增轮询状态服务或配置库。

既有 `/session` 响应可补充明确的通道能力版本和当前 permissions。
只有服务端声明支持新协议时，Core 模式才显示无需 Key 的通道操作。
没有权限时显示“未授权”，不能用可操作开关制造“打开就能获得权限”的假象。
具备权限的设备仍由用户显式保存并应用；配对成功不自动启用本机工具或通知。
独立原生直连保留显式高级模式；Core 模式失败不能自动降级到共享 Key。

## 11. 日志与入口迁移

承诺范围是 URL 零凭据，并验证换票响应、认证请求头、错误对象和调试日志不泄露凭据。
保留通道、结果、设备非秘密标识和耗时等诊断信息；不以“全部关日志”代替完整检查。
Header 不天然免于日志记录，Nginx / 实际代理 / 应用层都需按真正配置核对。
未来 PWA 的 `Sec-WebSocket-Protocol` 承载与回显语义延期；不把它视为已经安全解决。

首个退场范围仅为 remote 对外的 `/VCPlog/VCP_Key=*` 和 `/vcp-distributed-server/VCP_Key=*`。
在真实使用清点与新版客户端验收完成后，反代显式拒绝这两条旧入口并检查其他暴露路径。
其他 VCP_Key 消费者、独立原生服务与 local 模式不因本 RFC 自动退役或换 Key。
兼容期有明确切换验收和退出条件，不能无限保留自动双轨；实际切换需要独立生产批准。

## 12. 实施阶段与回退

1. 服务端垂直切片：作用域管理、内存票据、原生接纳、消息权限与撤销清理一起完成隔离验证。
2. 桌面接入：两类客户端使用新能力，验证设置、状态、配对恢复、忙碌拒切和混合版本行为。
3. 发布候选：形成精确提交、受限测试回执和兼容范围；不提前改生产入口。
4. 正式迁移：核实在用客户端与旧路由，批准后切换反代并验收旧入口退场。

回退保留旧程序、服务定义和必要配置，按既有部署维护流程执行。
已经发生的设备撤销和权限收回不能被回退旧数据库覆盖；不将备份恢复等同于授权恢复。
若回退需要重新开放旧入口，作为明确的生产决策处理，不由客户端自动完成。

## 13. 必须通过的验收矩阵

| 类别 | 必须验证的正向与负向结果 |
|---|---|
| 一次配对 | 有授权的空 Profile 配对后显式启用两通道，不输入 VCP_Key，真实通知与工具调用成功 |
| 身份绑定 | 新换票端点缺失或错误 storageId 均拒绝，正确身份正常工作，不改变旧端点兼容行为 |
| 默认权限 | 未授予附加 scope 的设备不能换票；reader 的既有 execute 保留，不自动取得 WS 权限 |
| 消费时授权 | 先出票再撤销、降权、到期或存储身份变化，随后握手均被正确拒绝 |
| 单次消费 | 同票并发握手至多一次；握手中断不退票，新票按受控恢复规则可用 |
| 资源边界 | 过期回收、每设备及全局票据上限、活动连接替换、旧事件不误删新节点 |
| 撤销清理 | 检查所有 Core WS；不响应 Close 的对端也不能继续派发或保留节点资格 |
| 普通审批 | 只有 notifications 的设备不能批准；有 approve-tools 仍须精确匹配 pending 目标和时效，合法跨设备审批保持可用 |
| 高敏审批 | 普通全权限设备仍被可信人类门禁拒绝；合法可信人类流程有成功对照，不能一律拒绝冒充通过 |
| 原生能力 | 两设备、同名工具、结果回报、报告、静态更新、callback 和已启用扩展保持原契约 |
| native conversation | 独立应用凭据缺失或无效仍拒绝；有效且符合原权限时正常运行 |
| 在途与忙碌 | 不把断线当取消、不重放旧 Work；忙碌工具拒切如实显示，清理不破坏新连接 |
| 客户端状态 | 401 / 4401、403 / 4403、Ticket 失效、409、暂时故障和版本不支持分别正确呈现 |
| 来源与日志 | 不向独立 WS 地址或重定向目标发送凭据；请求、响应、错误日志均不泄露测试秘密 |
| 迁移 | 新旧版本行为明确、无静默降级；批准切换后两条旧 remote 入口确实不可绕过 |

## 14. 参考入口

- [设备 CLI](../../apps/server/core/pairDevice.js) · [远程鉴权](../../apps/server/core/remoteAccess.js) · [Core 服务](../../apps/server/core/service.js)
- [配对会话](../../apps/server/Plugin/NativeSync/mobile/pairedSessions.js) · [原生 WS](../../apps/server/WebSocketServer.js) · [服务启动接线](../../apps/server/server.js)
- [原生会话传输](../../apps/server/modules/nativeConversationWebSocket.js) · [可信人类准入](../../apps/server/modules/humanClientAdmission.js) · [审批回执](../../apps/server/modules/approvalReceiptAuthority.js)
- [桌面连接](../../apps/desktop/modules/services/nativeConnections.cjs) · [桌面 Core](../../apps/desktop/modules/services/localCoreRuntime.js) · [分布式客户端](../../apps/desktop/VCPDistributedServer/VCPDistributedServer.js)
- [连接设置](../../apps/desktop/modules/settings/connection-settings.js)
- [Node ws 官方接口](https://github.com/websockets/ws/blob/master/doc/ws.md) · [WebSocket 标准](https://websockets.spec.whatwg.org/)
- [Nginx 日志模块](https://nginx.org/en/docs/http/ngx_http_log_module.html) · [OWASP WebSocket 安全指南](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)
