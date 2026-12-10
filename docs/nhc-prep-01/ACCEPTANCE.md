# NHC-PREP-01 · 验证矩阵与失败语义

本次完成固定提交的静态源码与协议核查。以下隔离与平台验收均待后续施工。真实平台须取得单独授权。

## 最小隔离验收

使用 Node 24、临时 Core SQLite、独立 DWS 配置、虚构身份、真实 v1.0.71 CLI 与本机协议夹具。受控 Provider 走真实 ToolBox，并记录调用次数与图片部分。复用现有 coreSingleHarness 和原生依赖。

| ID | 场景与通过证据 |
| --- | --- |
| I01 | 真实 CLI 验证 register DTO、control identity、capability/binding、lease 锁和 stderr。错 Profile/代数/库身份、缺能力、活动 lease 或旧实例释放未知均无新 Consumer、Work、下行。单独 IPC ready 时 transportReady 为 false；在同机真实 DSH 或代表程序存在的条件下验证原命令校验值、解析路径及进程行为，专用 DWS 只命中 Integrated 私有短命令 |
| I02 | 双发送人、两私聊、一群 @、自消息、普通群消息、坏类型、字段伪造及跨代重投。核对 Topic/Actor/Owner，群共享话题但 Work 回执和控制限原 Actor。禁跨话题和普通桌面/PWA 直读 key；关闭接入或删除后墓碑保持 |
| I03 | Kaka 同一 Owner，接纳时冻结原生 alias、模型和规则。检查配置并发、同题排序、响应丢失及并发重投，断言一条入站和一次模型执行。受控 Provider 核人格、历史；真实 ToolBox 用夹具工具验证授权内自主派发和回执 |
| I04 | 同 Owner 下桌面 D、DWS A/B，另 Owner 放私域哨兵。真实 CDS 及 TopicMemo/DeepMemo 轮换查询，断言权限、变更、撤销中断和墓碑；过滤发生于查询前。同一 Kaka 的获授权长期记忆可跨入口召回，私域哨兵不可达；验证 Kaka/AA 的日记和桌面资源求交，普通桌面搜索维持基线。以后开放跨端接续时沿用此用例，用明确获权的同一 Topic 验证历史/附件连续性、原 Work 控制和回复目标隔离 |
| I05 | 直发及引用图、授权转发定位、跨会话注入、无效格式/限额/hash。确认真实上传/claim、消息绑定、Provider 收到 image part。跨上传 TTL 重投回原接纳；不同 Actor 无权读 blob；日志和输出无密钥、签名 URL 或下载路径 |
| I06 | 原生 AA 两轮和独立 attempt/归档；低风险无需附加确认，高敏以现有可信人类批准或拒绝。普通 DWS 发信人或 operator 消息不能批准。乱序与重连读回正式状态，DWS 无推理、内部 payload、挑战卡 |
| I07 | 排队取消零 Provider，运行取消围栏拦后续派发/提交。观察断开不取消已接受 Work。父取消不连坐已接纳 AA，独立 stop 只作用原子任务。分别在 queued/派发中/已知 pending final/未知工具时重启。延迟初始化、模拟绑定读超时与断连，断言待核实无取消或新派发、pending final 与原回执保留；恢复同代后继续同一 Work，合法终稿只提交一次。注入明确撤销，核对未派发取消、未知派发 review_required 和已提交事实保留 |
| I08 | 在 commit 前后、下行占位前后、CLI 接受至落本地回执之间注入崩溃。证明 Core Work 与 DWS delivery 分离。错目标、过期代数、重投、结算失败不重发；已确认结果回读有真实消息 ID，未知保留原键 |
| I09 | 验证实际包入口、默认关闭与私有 IPC。回归 JSO order 的 callback/隔离/文本和 studio 的 Kaka 专用建议与 review。普通桌面/PWA 及可信审批保有现行入口。核对 DWS stop/restart/unbind 的协议与实际进程；同代 stop 关接入，缺少确认时不得把它当作撤销 |

在后续候选上按仓库现有入口准备 Node 24、生成资产及 CDS，随后运行目标回归：

```sh
npm run test:native -- -- core-dws-employee.test.cjs core-local.test.cjs core-single.test.cjs core-native-execution.test.cjs core-native-aa-task-sessions.test.cjs core-native-capabilities.test.cjs core-memory.test.cjs core-attachment-upload.test.cjs core-effective-rules.test.cjs core-jev-admission.test.cjs core-order-chat.test.cjs core-studio-coordination.test.cjs
npm run test:integration -- core-local
npm run test:integration -- core-remote
```

## 失败语义

| 事实 | 处理 |
| --- | --- |
| 拒绝、媒体失败、未接纳 | 无正式 Work 或工具执行，记录受控错误事实；DWS 首批业务下行只取正式终稿 |
| 接纳成功，响应或观察丢失 | 原事件定位与原请求键读回；超时不宣称取消或改键重跑 |
| 恢复时权威有效 | 原 Work 可按现有队列/提交语义续行，未知派发依 review；传输未就绪时等待下行条件 |
| 恢复时权威暂不可核实 | 原 Work、pending final、相关回执和顺序保留；暂停新的授权动作，核实同代后恢复。无撤销证据不转 cancelled，暂不可用不掩盖已有未知派发 |
| 恢复时权威明确撤销 | 原代解绑/替换、本地撤权或墓碑经权威确认后围栏生效；未派发可取消，已派发未知留 review，已确认历史和回执保留 |
| Core 失败或已取消 | 保留真实状态、消息和已确认副作用。AA 子任务按原生生命周期独立收口 |
| Core 不确定、review_required | 保留派发记录及围栏；复用原属范围和已有明确确认的 release。不得重放原派发 |
| 正式终稿已提交、下行尚未占位 | 原绑定有效且从同一事件/回执恢复时可做单次占位；无事件时等待定点核对，不做启动扫描 |
| 下行占位后超时、崩溃或无法落回执 | 投递待确认。保留原 Work、目标、幂等键和可得的原任务／消息 ID；只核对原发送结果。进程重启看到未结算占位视为未知 |
| 平台确认或明确拒绝 | 确认须关联原目标和有效 openMessageId；有拒绝证据才记拒绝。Work 保持独立；用户已读和业务效果须另验 |
| DWS stop 或 unbind 未确认 | 保留官方 lease guard/绑定、原实例关联及 Core 历史。核对原实例后恢复；禁止以 PID、空状态或超时作释放证据 |

## 真实平台验收

隔离验收通过后，用经授权的测试组织、已有已发布的 `local_agent`、隔离 DWS Profile、专用 Integrated 数据目录、现有原生 Kaka 与真实可用 Provider。记录去敏的时间线、ID 摘要和钉钉读回。

| ID | 操作与证据 |
| --- | --- |
| P01 | 官方受管 connect/status，分别记录服务端绑定、代数、实例、transport 及 executor readiness。私聊连续两轮、群 @、并行另一私聊；钉钉读回原引用和终稿，匹配 Core Work/消息、DWS 投递回执 |
| P02 | 验证平台投递权威。可见私聊到达，移出可见范围并发布后，旧窗口无入站；普通群消息和自消息不启动，原生 @ 可回复。若授权变更测试类型，验证旧绑定停止投递，再按官方流程恢复 |
| P03 | Kaka 读取直发和获授权引用图片，真实模型回答图中内容。验证一项原生低风险工具、一项 AA 协作；高敏由既有可信界面处理。业务成效以原生回执和对象读回为准 |
| P04 | 同代 stop/restart 保持话题。受控断线核对 transport 不替代 Work 授权；原 Work、下行恢复以及零重复副作用均用独立回执证明。经授权再测精确解绑/换绑、旧代下行拒绝。最终对齐实际 IM、Core 结果与 DWS 状态 |

缺少测试身份、绑定授权或素材时标记对应 P 项 NOT VERIFIED。上游和本仓历史验收只作证据线索。本轮未调用真实业务接口。
