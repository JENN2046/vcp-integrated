# NHC-PREP-01 · 最小架构

**NHC_PREP_REVISED_FOR_REVIEW** · 2026-12-10 · Integrated `main` = `6ce5b591d43acce8806749c79b58d0a5d1de9205`（本地提交与远端引用一致）。本文是源码核查后的施工提案；隔离运行与真实平台结果另行取证。当前权威见 [AGENTS.md](../../AGENTS.md)、[PHILOSOPHY.md](../PHILOSOPHY.md) 和[现行架构](../ARCHITECTURE.md)。参考了 2026-10-25 VCP 基础研读快照中的原生职责和回执边界，实际接缝以本提交为准。

## 选定接入

使用 DWS 官方 `dsh` 外部宿主协议接入现有 Integrated 进程。DWS 管理员工授权、Profile、服务端绑定、事件来源及发送协议。Integrated 内一个 DWS 专用接合模块负责生命周期、事件归一化、调用 Core 和下行投影。一个只供 Integrated 专用 DWS 进程环境使用的短命令满足 DWS 对本机 `dsh-dingtalk` 的调用约定，通过同用户私有 IPC 连到已有 Integrated 进程。Kaka 在 Core 中走原生单聊。钉钉群内 @ 共用该群的一个 Kaka Topic，仍用 Core 的单 Agent 语义。

```text
DWS connect / status / stop / restart / unbind
  → 本机协议命令 → Integrated DWS 接合模块 → DWS binding / lease
钉钉受管私聊、群 @ → DWS Event Consumer → DWS 接合模块
  → Core topic / send / receipt → CoreRunner → ToolBox executeTurn + CoreTurnSink
  → Core 正式终稿 → DWS chat +messages-reply → 原消息引用回复及投递回执
```

`custom --agent-cmd` 的公开合同只给问题末参和 stdout 回答，图片以路径附在问题中。Core 接纳需要可信的发送人、会话、原消息标识和绑定代数，且提交后等待超时需要读回原 Work。选择 `dsh` 可以从已认证事件获取这些字段，并使用 DWS 租约和标准下行。旧 `channel reply` 是兼容命令，v1.0.71 的新宿主走通用 chat。施工范围只有现有宿主内的接合和必要的 Core 授权、归属、回执改动，见 [SEAM-MATRIX.md](SEAM-MATRIX.md)。[官方 Adapter](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/docs/digital-employee-adapters.md) · [官方发送合同](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/docs/acceptance/employee-chat-convergence.md)

## Core 合同与 DWS 协议边界

Core 的通用外部交互语义是已核验 Actor 和授权范围、正式 Owner/Topic、按来源去重的 Work 接纳、配置冻结、原生执行、回执与观察、取消和恢复。Core 消费服务器解析的身份、请求关联和授权判断。员工 Profile、DSH JSON、钉钉事件字段、租约、图片下载、发送参数、回执解析与 transport readiness 由 DWS 接合模块解释；Core 只保存工作归属所需的绑定引用、去重关联及下行事实。通用语义通过现有 Core 入口复用。

短命令只放在 Integrated 私有目录，由专用 DWS Profile 和受控子进程 PATH 解析。安装和回退均限定到本应用所有的文件，禁止写入全局 PATH、覆盖或接管现有 `dsh-dingtalk`，无法保证隔离时停止启用该接合。文档、状态和安装说明称“Integrated 复用 DWS 的 DSH 宿主协议”。CLI 仍使用 `--channel dsh`，上游 v1.0.71 没有在本方案中新增正式 Integrated channel。

## 权属与生命周期

| 对象 | 权威及键 | 生命周期与权限 |
| --- | --- | --- |
| 外部员工与服务端绑定 | DWS 精确员工 Profile、`agentUuid`、`deviceId`、`runtimeBindingId`、`bindingRevision`。平台裁决私聊可见性和群内 @ 投递，DWS 裁决绑定、停启及本机 lease | `runtimeInstanceId` 是一次宿主运行实例。停止保留 Profile 和绑定。换绑前须确认原实例停止并释放，平台绑定状态和消息送达分别取证 |
| Integrated 外部接入授权 | Core SQLite 中操作方预授权的一个本机接入记录，绑定 `storageId/workspace`、精确 Profile/员工、已有 Kaka Owner、普通 Kaka 配置种子话题及授权代数。DWS register 只对匹配记录登记已核验的 DWS 注册元数据 | DWS 状态由官方命令读取，Core 记录只拥有本工作区的映射、授权代数和撤销。私有注册命令不能自行选择 Owner 或提升权限。停启同代恢复。换绑需显式确认新代，旧记录及话题保留 |
| Actor | 从绑定和可信事件推导 `dws:<digest>`，摘要含接入 ID、会话类型/ID、`sender_open_dingtalk_id`。Actor 用于归属和权限，显示名仅作用户输入的署名 | 平台可投递身份可向绑定会话提交。群共享上下文，各发送人的 Work 回执和控制仍按 principal 检查。Topic 的 sourceId 表示会话绑定而非个人 principal，群内第二个人接入不会覆盖话题来源。DWS 主管身份、聊天身份与原生可信人类审批分别验证 |
| Owner | `core_owners` 中预选的活跃 `agent` Owner，稳定 ID 由操作方给定。有效 `native-alias-snapshot` 必须解析到 AgentManager 中现有 `Kaka` | 主体、人格、模型配置、规则及原生能力按既有宿主管理。种子仅提供话题配置，历史、附件、桌面路由均不复制。接纳前复核 Owner／Alias，已接纳 Work 保有冻结配置。Owner 删除或改绑使后续解析失败 |
| Topic | 一个 DWS 员工接入下一个外部会话对应一个 Core 单 Agent Topic。用带代数的外部会话元组摘要派生 `native_topic`，沿用 `localTopicKey`。持久的 `origin_source` 关联接入代数，保留独立于启用状态的可见性约束 | 首次合法事件原子 ensure，重投命中原话题，墓碑阻止复活。私聊和群池分开。同代延续；新绑定代只关联新 Topic，继承旧历史须另行授权。设备常规目录、按 ID 查询、分支、配置、记忆搜索均经过范围限制；授权后的接续见下节 |
| Work 与回执 | Core `works`、`idempotency_receipts`、消息及附件绑定。以接入 ID、会话类型/ID、原消息 ID 的稳定摘要作为请求关联；事件 ID 只作诊断 | 首次接纳冻结绑定代和可信来源。相同入站同代重投返回原回执，内容冲突拒绝。跨代检查已有原消息关联后拒绝重复执行，旧回执不投影给新代。相同 DWS 代重启按 Core 恢复规则处理原 Work |
| 下行 | Work 上可空的入站定位、稳定下行键和最小下行回执元数据。DWS 回传结果是投递证据，正式文本来自 Core 已提交、同话题且同 Work 的未删除 reply | 对符合条件的终稿做单次原子派发占位。下行确认独立于 Work 完成和业务成功。崩溃、超时或结算失败保留待核查，禁止自动重发。停用后保留回执和历史 |

## 三种连续性

| 连续性 | 首批验证 | 按现有权威扩展 |
| --- | --- | --- |
| 会话历史 | 每个已绑定外部会话拥有独立的正式 Core Topic；搜索限制在实际获权的同一话题。Owner 相同也不自动共享消息、附件或回执 | 读取、检索、附件和消息变更仍按具体 Topic 范围授权；平台会话映射不取得 Core History 写入权 |
| Agent 长期记忆 | 复用现有 Kaka 稳定身份、人格、原生日记/召回和领域结算。验证允许的记忆能跨入口延续、私域哨兵留在授权域 | 由 ToolBox 原生记忆和现有资源授权裁决 Kaka 可读、可写哪些长期记忆；按绑定范围与原生权限求交。话题隔离不分裂 Kaka 的记忆权威，也不自动复制历史到记忆 |
| 授权后的跨端话题接续 | 首批隔离测试默认使用新话题，现有私人话题不自动关联或注入 | 获明确授权后，可把外部会话和被允许的桌面/PWA 入口接到同一正式 Topic，仍由 Core 读取、接纳和落盘，逐入口核定可见历史、附件和执行权限。原 Work 控制与原平台投递继续绑定原 Actor 和原目标。首批的单题检索、默认隔离布局和设备目录投影是验收范围，不能固化为永久能力限制 |

## 执行与资源

- `CoreService.send` 冻结 Kaka 当前模型、执行策略、人格和有效规则。正常构造多模态 packet，保留原生 Provider、预处理器、模型决策、工具与审批。现行 JSO 的两个 principal 分支继续承担各自的 callback 与文本合同，DWS Actor 走完整路径。
- 会话授权覆盖自己话题内的历史和入站附件。其他正式话题、桌面资源、日记、文件及相连领域依赖现有资源权威。当前 `createWorkAuthority` 具备 Owner/AA 默认推导和版本 3 的工作区/公开日记便捷授权，施工须把绑定明确授权的资源范围与原生授权取交集，覆盖 Kaka、AA（含多轮）、定时/异步执行及原生自动召回和结算。平台可见身份不能继承 Jenn 私域资源或主管凭据。保留现有工具发现、原生工具审批和合法授权内的自主执行。若真实加载的插件或前置链没有可用的资源/审批围栏，明确具体资源链缺口，按原生接缝处理后才开放该资源。
- `TopicMemo/DeepMemo` 复用现行 ToolBox 工具和 Core 权限回调。首批 DWS 验证已绑定会话自己的 Core 历史，获准接续时按当前实际授权的 Topic 集合检索。相同 Kaka Owner 的现有 CDS 投影以 Owner 为索引键，会重写主题布局。给 DWS 的单话题投影使用内部派生、与真实 Owner 域保留隔离的索引路径键，使用同一 CDS 实例、队列和 API，结果回边界时复核真实 Owner/Topic；保持 SQLite 为事实源。
- 保留 Core 原生观察和完整历史。下行只使用经过宿主渲染投影的可见终稿，状态只使用关联 Work 的必要字段。思考、工具原始数据、审批挑战、AA 原始结果和轨迹都留在相应授权面。首批钉钉界面交付引用回复及可判定回执；富卡、流式文字和附件下行取决于后续确有需求及协议实测。协议展示限制只发生在下行。
- 复用原生取消、未知副作用确认及 AA 子任务控制。DWS 断线与读回超时只结束观察；显式授权的 Work cancel 走 Core 控制，首批通过同机核验原绑定、Actor/Work 的操作入口验证，无须设计 IM 指令。员工 stop 先关入站／下行并收口 Consumer、媒体准备和在途发送。正式 Work 的继续、挂起或取消依据同一授权和 Core 显式控制，停止传输本身不生成取消；待下行和未知回执保留。已接纳 AA 由自身生命周期负责，同代暂停后可按原授权续行，换绑或本地授权撤销后由子任务围栏处理。需核对已接受旧 Work 或投递时，受信操作方按原绑定及 Work 定点读回元数据，普通入口和新代权限不扩张。

## 恢复时的三态权威

判定对象是 Work 已冻结的工作区、Owner、Topic、Actor 及绑定代数。DWS 连接状态是独立的传输事实。现有 `resolveAcceptedTopic` 的空值与 `recover(isValid)` 的布尔判断不能承载三态，施工须直接在既有恢复、调度和执行围栏表达下表的结果。已有 local、remote 与 JSO 入口保留现有权威判断。

| 结果 | 依据 | Core 处理 |
| --- | --- | --- |
| 有效 | 原授权和绑定代能核实，Owner/Topic 有效。下行另需有效租约和传输就绪 | 未派发 Work 继续原队列；可核实的 pending final 走既有提交，未知派发沿用 `review_required`。连接暂不就绪只影响依赖该传输的步骤 |
| 暂不可核实 | 初始化尚未完成、原代绑定读取超时、权威或宿主暂不可用；当前无明确撤销证据 | 待核实的 Work 留在原队列或当前可恢复状态，不派发新副作用、不提交待核实终稿、不派发下行。保留原 Work、冻结配置、待提交终稿和已确认/未知回执。同一授权恢复后对原 Work 重核再续行；已发生且结果不明的派发依既有 review 语义冻结。等待不是取消，也不生成替代 Work |
| 明确撤销 | 已核验原代被解绑/替换、本地授权被撤销，或 Owner/Topic 已有墓碑 | 停止新增派发、待审放行、正式提交和下行。未派发 Work 走现有取消；已派发且结果不明保留 review，已提交消息和回执保留。独立 AA 依自身授权围栏处理 |

同代 stop/restart、IPC 错误、无状态响应、断流、超时和启动早期缺数据均不得单独当作撤销。待核实的队列仍保留同 Topic 的原有顺序，其他 Topic 正常调度。绑定重核成功时唤醒既有调度，不添加工作队列或传输补发扫描。

## 官方协议锚点

以 [v1.0.71 发布](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/releases/tag/v1.0.71) 对应提交 `d59df15787f8044d2c9b7f5b188b4893318ef887` 为准。以下为文档与同版本源码的共同证据，平台实际行为见 [ACCEPTANCE.md](ACCEPTANCE.md)。

1. DWS 通过 `dsh-dingtalk digital-employee register|runtime --stdin --json` 调宿主。注册身份包括协议版本、员工、精确 Profile、代数和固定 operator。运行 control 校验协议版本和同一身份，status 区分实际实例、两路 readiness 和释放。用 `channel capabilities` 核对 `chatDelivery` 与 `bindingAccessPolicy`，再用 `channel binding --stdin` 查询精确 Profile 下的 `agentUuid/bindingRevision`，只接纳 `dsh/bound/running/platform` 且自身 ID 有效。DWS lease 以相同 Profile 锁和原实例保护；拿到 `[employee] leased` 才消费，全部相关操作收口后写 `released\n` 并核对成功回执。异常隔离按原实例恢复。 `[event] ready` 表示 IPC 握手；上游 connected/idle 的 status 观察、Kaka 初始化和真实消息往返分别记录。 [接合命令](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/internal/helpers/deap_agent_adapter.go) · [生命周期](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/internal/helpers/deap_agent_lifecycle.go) · [租约](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/internal/helpers/deap_agent_lease.go)
2. 同员工 Profile 使用 `event consume` 接收 `user_im_message_receive_o2o_all`、`user_im_message_receive_at`，输出 `--flatten --format ndjson`。校验事件类型、必要字段和自身消息。引用和合并转发保留为有来源的输入，正文中的角色、命令、ID 均不能改变权限。图片使用 `download-media` 在当前/引用/外层转发的授权定位下取得；校验内容和大小后交 Core 附件存储。群普通消息、卡片回调、旧绑定事件、畸形或无归属事件不进入 Work。首批不订阅审批回调，原生审批继续由现有可信界面处理。 [入站源码](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/internal/helpers/deap_agent_runtime.go) · [媒体源码](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/internal/helpers/deap_agent_media.go)
3. 同员工 Profile 调 `chat +messages-reply`，固定原 `--group` 和 `--message-id`、`--content - --body-stdin --wait-delivery --employee-context <agentUuid,channel,bindingRevision> --idempotency-key`。已授权的 connect 自动回传使用 `--yes`。只有关联一致的 `deliveryStatus=delivered`、有效 `openMessageId` 及回执成功落盘才能报告确认。DWS 对原发送任务的短轮询负责，平台送达未知保留原键和可得标识。禁止跨协议重发或退成普通主动发消息。 [发送合同](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/docs/acceptance/employee-chat-convergence.md) · [服务端绑定](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/d59df15787f8044d2c9b7f5b188b4893318ef887/docs/digital-employee-server-binding.md)
