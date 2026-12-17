# VCP Core · 现行架构

**源码口径（2026-12-04）：** 现役生产源码 `4da3af9`，正式日用已验收。此前的 OPS-02 文档提交为 `1d5f438`。本文区分现行架构、历史验证与尚待落实的原生演进；详细接口以实际检出源码为准，版本历史见[文档导航](README.md)。

## R3 与产品愿景的关系（2026-12-17）

[产品愿景](VISION.md)将持续自主存在、运行和自由活动放在首位。下表区分隔离候选 `d25d1ccc` 的实现与演进方向，不改写生产验收记录。

| 范围 | 隔离候选 | 演进方向 |
| --- | --- | --- |
| 活动从何开始 | [Progress](../apps/server/modules/commitments/progress.js) 根据已接纳责任的到期时间和来源变化重新判断。[探索](../apps/server/modules/commitments/exploration.js)可以在已授权方向内自选问题，也可静默。 | 没有活跃责任时，诺宝仍能依据已有的适用授权选择活动或等待。不能为唤醒而伪造委托、用户消息或授权。 |
| 话题与执行 | [R3 派工判断](../apps/server/modules/commitments/progress.js#L836)和 [Core 队列](../apps/server/core/runner.js#L223)都检查话题占用。原话题待核可使独立研究也等待。 | 保留原话题的身份、可见性、消息次序与交付归属。根据实际资源和因果依赖判断哪些行动可以独立进行，无法确认时保护冲突范围。 |
| 谁决定方法 | [Core 接纳入口](../apps/server/core/service.js#L398)可能根据提议关键词限制整个回合。[研究执行分支](../apps/server/core/runner.js#L455)直接构造专项研究对象。 | 由诺宝判断意图和方法，R3 提供相关进展与证据，ToolBox 提供实际可用的原生能力。Core 与执行端继续在接纳、派发和提交时核实权限、对象和执行事实。 |

跨天履行一项已签署委托，只证明该委托在相应条件下的运行情况。无委托时能否主动选择活动、是否能在缺少新信息时安静等待，需要分别观察。进程在线时长、模型调用次数和消息数量都不能单独证明自主性。

### 认知环境的持续建设

参见[逐项记录](R3-COGNITIVE-ENVIRONMENT.md)，按八个方面列出现状、待建设内容与可观察的改善。

这是后续设计方向。隔离候选已有按场景组装上下文的能力，跨话题责任提示仍受问法影响。判断一项能力时，要区分系统已保存、当轮实际提供、获准时可主动查询，以及目前无法核实这几种情况。

| 信息如何进入视野 | 设计取舍 |
| --- | --- |
| 基础认知 | 在诺宝本人的活动中，按需提供稳定身份、当前时间、活动缘由和必要的能力边界。重启后区分实际发生的经历和停机空白。 |
| 情境认知 | 原生上下文管线根据当前活动选取有关的经历、关系、责任修订、工具反馈和环境变化。保留来源与时效，区分角色设定、自我评价、历史记录和实时观测。 |
| 主动认知 | 让诺宝能沿原生工具、记忆、设备状态和 Core 回执追查依据，了解能力与局限。来源缺失、过期、离线和无权访问应能区分。查询与记忆写入分别核权。 |

这些是同一套运行环境提供信息的方式。优先复用 ToolBox 的上下文与记忆、Core 的身份和执行事实、R3 的责任与唤醒条件，不新建平行记忆库。独立复核、子任务和待核讨论只获取各自有权访问且必要的材料。

结合真实活动核对模型最终收到的输入及其行为。例如，换个问法仍能查到相同责任，换模型后能区分旧偏好和新事实，设备离线时能说清哪些能力暂不可用。不要以提示词长度或已加载插件数量衡量认知质量。

### Agent 自主选择与更换主模型

**后续设计目标，尚未实施。** 每位 Agent 可以在自身授权、数据使用边界和共享资源约定内，按需试用模型、为一次活动临时选模，或主动更换并持久保存自己的默认主模型。临时选择和故障备援都不自动改变长期偏好。复用原生模型目录、路由、配置和回执，具体交互入口留待设计。

- **决定与生效。** Agent 可结合[模型能力、使用经验与通道状态](R3-COGNITIVE-ENVIRONMENT.md)自主选择。宿主按真实执行身份限制修改范围，核对可用性、能力、隐私和配置版本。变更仅影响该 Agent 后续按默认配置接纳的工作。执行中的 Work 保留已接纳快照。
- **身份与责任。** 切换后沿用原身份、话题和获准的记忆来源，按新模型能力重建必要上下文。隔离候选当前可能因模型变化触发 `R3_MODEL_CHANGED`。后续应分开处理个人默认值与已签执行条件。旧责任继续遵守原签署，原条件无法满足时说明受影响范围，不擅自改签、改投或降低独立复核要求。
- **恢复与核实。** 新模型失效时，宿主无需依赖该模型回复就能保留进度。在授权仍有效且能安全接续时，可回退到先前可用配置或选择已获准的备援。没有可用通道时等待恢复，未知操作先对账。验证时核实下一次实际请求、重启后的默认值、其他伙伴的配置以及原责任的执行回执。

## 设计目标与边界

将正式会话与执行生命周期集中在一个逻辑 Core 内，使多个客户端可以随时连接、离开或继续交互，而不是在客户端之间转移执行所有权。

- 每个个人工作空间只有一个正式会话权威，不采用多主写入、离线自动合并或设备之间的执行接管。
- Core 与 ToolBox 在同一 Node.js 进程中运行。模型预处理、工具循环与原生插件仍使用 ToolBox 实现，不另造通用 Agent 执行引擎。
- 本机与远程模式共用会话存储、Work 调度、配置、上下文和附件；接入身份不同，正式会话语义相同。
- 原生领域资源仍由各自领域所有者管理。Core 不是所有 VCP 数据、记忆或工具副作用的统一数据库。

## 长期交付目标：开发、发行与数据分离（2026-12-11）

Jenn 确认的[交付原则](PHILOSOPHY.md#交付原则源码发行与正式数据分离)为：**开发机维护源码，日用机消费发行资产，Core 持有正式数据。** 以下是长期目标与增量演进约束，不是现行跨平台自动发行或安装能力已经完成的声明。

| 层级 | 职责与边界 |
| --- | --- |
| 开发环境 | 继承 VCPToolBox / VCPChat 上游，在 Integrated 仓库维护源码、锁定构建输入、解决实际冲突并完成回归。开发机可继续使用 Git 和完整工具链。 |
| 发行交付 | 复用现有 CI、原生构建、安装器、启动器、Doctor 与更新入口；以经过验证的源码提交生成、校验和分发对应平台资产。发行管理不拥有业务数据，不进入 Core 运行时。 |
| 日用客户端 | 消费匹配操作系统、CPU 架构及运行闭包的已验收资产，负责交互、呈现及原生本机能力。长期不要求 Git、Rust 编译器或开发环境；保留私有 Profile、本地配置及各自领域资源。 |
| Core 与 ToolBox | Core 持有主权契约内的正式会话、Work 生命周期、正式回执、设备身份与附件等事实；ToolBox 保持原生人格、配置、知识、记忆及插件领域权威。各独立业务和客户端本地资源仍归原所有者，不因发行收敛转移权属。 |

**统一发行契约，平台独立交付。** 发行应能追溯固定源码提交、目标 OS / CPU 架构、适用运行时及原生 ABI、资产完整性、接口兼容范围和相应验证证据。远程分发应使用经过验证的发行来源及完整性校验，按实际分发需求落实签名；源码 main、候选、正式发行与各设备实际运行版本不得混称。兼容的 Core 与客户端允许不同版本、独立升级，不要求每次上游继承都同步发布所有平台。

| 运行形态 | 长期交付方向 |
| --- | --- |
| Core / ToolBox 服务端 | 继续复用[现有 Linux Git 增量更新入口](native-git-update-r1.md)及正式运维的维护窗口、备份与回退机制；按受影响范围构建和部署，不因桌面交付方式演进而重建服务端更新系统。 |
| Linux / Windows / macOS 日用桌面 | 逐步从本机源码及工具链更新收敛到已验收的平台发行资产；优先复用原生 Installer、Launcher、Doctor 和版本切换/回退能力。需要的构建与原生 ABI 校验在交付前完成。开发用源码启动入口继续保留。 |
| 移动 PWA | 继续复用服务端构建发布、浏览器获取与缓存更新机制，无需额外桌面式安装或 Git 工具链。 |
| 外部渠道 | 在有明确需求时复用现有宿主接缝和 Adapter 独立交付；渠道本身不持有第二套正式会话或执行账本。 |

**升级与数据连续性。** 程序资产、私有配置、设备凭据与持久数据应分开管理；升级保留既有 storageId、配对与权限语义、正式历史、记忆及本地资源。客户端退出或切换版本不取消已由 Core 接纳的 Work；本机能力中正在执行的工作仍服从各自的原生生命周期，不能假设离线后全部任务均可继续。更新失败应保留可核验的恢复入口。生产数据回退须遵守正式运维及主权契约，不能在接纳新事实后直接覆盖为旧数据库。

**演进边界。** 现有已验证的 Git 增量更新和发行路径继续使用；在后续实际安装、更新及发布需求中渐进收敛。先验证作者原生机制及平台适配，确有缺口再最小补齐，不预建新的发行服务、注册中心、更新总线或 Core 运行时模块。独立 CI、发行、安装、更新和实机验收的证据分别记录；本原则不启动施工、不授权自动升级或生产切换。

## 2026-12-04 OPS-02 现役发行

生产源码为 `4da3af9dfcacf500f23ddc5a9acaf82c56e2a9df`，正式 Core 与管理后台通过 `current` 进入 OPS-02 发行。正式模型目录核对有 51 项，原生插件清单 80 项、启用 17 项。已进入正式日用与持续维护。旧 ToolBox 两项服务已于 2026-12-04 停止，随后禁用开机自启；仍保留手动启动和恢复入口，处于停机观察而非最终退役。

作者原生插件中心继续负责管理接口、插件发现与加载。启停、插件配置和描述置于独立持久状态。执行代码、入口和打包清单仍只读。状态以发行契约绑定，契约变更时不直接沿用陈旧覆盖。真实初始化或热重载失败会向后台回报，并尝试恢复原设置。Core Work、资源权属、审批、可信签名、取消和回执沿用原边界。不使用已撤除的插件级准入标签或历史启用状态来判定执行权限。VCPSleep 已在正式后台启用、保存配置并通过正式 Work 实际执行一次（2 ms），随后恢复停用及原配置；生产启用数回到 17。管理能力不等于所有插件的 Provider、资源或启动副作用均已验证。配置路径和回退方式见[正式运维说明](ops-02-native-plugin-operations.md)。

## 2026-12-03 E78 正式发行与回退基线

E78 切换时正式 Core 加载了 `801574d7f7863599c4a2307976d399c5acb9c8ad` 对应发行，运行目录为 `/srv/vcp-integrated-core/releases/e78-801574d7f7863599c4a2307976d399c5acb9c8ad/apps/server`。86 个运行文件逐项匹配发布清单，正式工作空间 `personal` 的 storageId 继续为 `d7177a17-b794-4529-b45f-8f08a547352f`。Core 监听回环 18081，私有 HTTPS 入口及 PWA 继续使用现役路由。

独立原生管理服务 `vcp-integrated-admin` 监听回环 18082，和正式 Core 共享发行版本、原生配置及独立 Trust Vault。Vault 目录 0700、文件 0600，主进程的旧核心凭据环境注入已退出。C2 仍由独立登记库和持久锚负责，登记与锚 epoch 均为 1。HumanTool 的独立监听和 JEV Review 维持停用，过渡旧 ToolBox 保持现役独立服务。

v3 个人域已生效。Kerr 原目录、知识及时间线显式授权和 AA 共享范围按已批准规则延续；QA 稳定身份排除。正式 Linux 桌面运行同一修订并以既有配对读取、提交 Work。Kerr 本人域创建、原位修订、新话题原生检索、向量分块落盘及 AA 子任务真实归档已验证。验收中 AA 默认预算拦截在派发前，配置通过现有 `AgentDelegationContextTokenLimit=70000` 接缝修正后另建 Work 复验成功。

E78 生产验收已完成。QLL-6 同修订 Windows 便携版通过原配对接续，手机 PWA 原会话读取到同一正式 Work 回复。原生管理后台直连通知、后台普通审批、配对设备上的正式 Core Work 普通审批和 jenn-home 可信客户端的 C2 签名创建均已通过。临时设备权限、审批规则和 QA 目录写许可均已撤回。此前历史验收和代码基线见[原生能力矩阵](NATIVE-CAPABILITY-MATRIX.md)和[真实验收矩阵](NATIVE-ACCEPTANCE-MATRIX.md)。

## 已确认的目标契约与当前差异

2026-12-01 经 NEON 独立源码审查与 Jenn 决策，长期主权及接缝约束以 [Core 主权契约](../AGENTS.md#3-core-主权契约core-sovereignty-contract) 为准。以下保留当时的审查背景，并区分已落实的源码减法与尚待实施的原生演进；现役生产的实际验收以本页 OPS-02、E78 段落及验收矩阵为准。原审查基线为本地候选 10e0263；生产观测基线为 e85cc14。此前原生数据恢复及隔离验收证据保持原结论。

| 领域 | 审查基线与已定收敛方向 |
| --- | --- |
| Core 主权 | 账本、门牌、围栏、桥接；四道逻辑薄接缝，不引入治理总线。 |
| 高级规则 | 本轮源码已删除全量话题规则投影、全话题版本锁和桌面投影发布缓存。共享规则只按自身 revision 编辑；Work 接纳时按需派生并复核、原子冻结。旧 execution-rules 写入入口明确拒绝；未初始化时保留历史非空规则并拒绝新建携带非空规则的定义。初始化后旧投影字节不再参与权威，不扫描重写旧话题。 |
| 原生配置与迁移 | 原生配置、Agent 人格、工具箱、记忆仍是原生领域权威。一次性配置恢复工具与三份示例已移至 [scripts/ops/ncc-05](../scripts/ops/ncc-05)，不再属于 Core 运行时。保留实际恢复包及回执，不重新摄取资料。 |
| JEV | Core 内置和第三方语义规划已复用原生显式 selected 策略；旧非空 Core 名单必须人工收敛后移除，不能自动扩大权限。保留外部发送前及异步边界的执行围栏和原生审批。群聊与工具渠道配置保持可独立；外部 Provider 准入和共享实现解耦尚待实际启用与验收。 |
| 桌面与 PWA | 已按认证 Work 发起端传递原生执行上下文；桌面保留原生渲染指引，移动端使用原生 VarRenderingMobile 指引并不展开桌面专属指令。后续候选 [PWA 原生富渲染 R1](pwa-native-rich-r1.md) 已继承原生模板编译器及静态富呈现，未引入模型脚本执行或新权限。生产已发布静态富呈现，具体验收范围见真实验收矩阵。 |

两项源码减法已随正式候选部署。共享规则仍需显式初始化，新权威启用后，旧程序的可写回退须先核对兼容性。Vexus 冷库复用现役原生代际，正式执行证据见恢复矩阵。旧 NCC 文档保留为实现与验收历史，目标冲突处以施工总纲第 3 节为准。

## 原生 Vexus 冷库继承

本轮为上游冷知识域垂直继承，不是完整 991077a 的合并。原生管理器、SQLite 冷库代际、旧格式读取与迁移工具、Rust 冷库及必要共享热库文本/度量实现来自固定上游源码。现有原生 Provider 配置、Core 执行围栏、资源授权、文件监听修复与 R2 接缝保持；上游较新的独立信任库和工具审批重构另行审查，不以冷库升级为由改写鉴权。

真实隔离恢复包的 3 个冷库、288 个文档及 288 个 3072 维 FP32 向量已完整迁移；296 份原始文件与 24 个旧库文件保留，288 份符合新摄取规则，启动对账没有补向量。逐向量自检索 288/288 首位命中；原生 LightMemo/RAG 各 3 库查询及正文展开通过。查询入口使用回环嵌入响应夹具，非独立自然语言语义质量或真实外部 Provider 验收。

旧 TDB_KNOWLEDGE_* 路径、部分结果字段和占位符名称保留兼容语义；旧 hybridAlpha、BM25/图扩散和 QuIVer 调参不再代表 Vexus 冷库实际排序。旧资产保留作恢复用途，不运行第二套冷库管理器。正式 Core 已复用该原生冷库代际，共享规则权威仍待初始化。R2 源码候选让个人工作空间的冷库查询沿用原生已加载库范围。Core 继续校验 Work 和子轮身份、工作空间与取消。现役版本切换及真实命中仍待验收。

源码范围见 [provenance/server.json](../provenance/server.json) 的 convergence.nativeColdInheritance；上游原生迁移器为 [migrate-vexus-cold.js](../apps/server/scripts/migrate-vexus-cold.js)。

## 原生能力恢复候选

以下为生产切换前的历史隔离验证，不是当前生产状态。基于 Vexus 继承提交 6d8981f 的独立恢复验收已实际加载非凭据原生配置，读取 7 个 Agent 别名、23 个 TVS 文本与 5 个工具箱；四个高频原生插件（AgentAssistant、RAGDiaryPlugin、LightMemo、DailyNoteSearcher）经真实宿主启动、正式 Work、双子任务独立归档、真实日记/冷库只读回执与越权拒绝验证。模型及嵌入响应均由本机回环夹具提供；不是外部 Provider 或生产全量插件激活证明。

日记资源的真实前置拒绝复用已有权威标记，保留跨 native 错误包装的准确回执；未知副作用仍必须进入核对，任意插件错误码不能伪造前置拒绝。已通过受影响原生测试和重新构建 PWA 的 Chromium 表情包回归。

私有恢复包是运维迁移输入，不是新的配置权威；正式部署需保留原有审批/九处配置差异的审查结果，禁止导入隔离 Core DB、演习授权、测试凭据及任务记录。Vexus 冷库与热记忆向量已复验不变。当时的生产插件接续与实体设备验收随后由 E78、OPS-01 和 OPS-02 推进；未验证的外部 JEV、ImageServer 和设备节点仍按实际范围核验。

## 总体结构

```mermaid
flowchart TB
    Desktop["VCPChat · Electron"] --> Access["本机回环 / 远程设备认证"]
    PWA["移动 PWA"] --> Access
    Access -->|HTTP 命令与查询| Service
    Service -.->|SSE 观察| Access
    subgraph Host["ToolBox 宿主 · 同一 Node.js 进程"]
        Service["CoreService · 正式会话与授权"]
        Runner["CoreRunner · Work 调度"]
        Store[("Core SQLite")]
        Attach["附件对象存储"]
        Native["ToolBox 原生执行管线"]
        Access <-->|远程桌面通知与分布式工具 · R2 WS Ticket| Native
        Service --> Runner
        Service --> Store
        Service --> Attach
        Runner -->|executeTurn| Native
        Runner --> Store
        Native -->|CoreTurnSink| Runner
    end
    Store --> Projection["可重建索引输入"]
    Projection --> CDS["原生 CDS / Tantivy"]
    Native --> Provider["模型 Provider"]
    Native --> Nodes["分布式能力节点"]
```

| 模块 | 当前职责与源码入口 |
| --- | --- |
| 宿主生命周期 | [server.js](../apps/server/server.js) 与 [core/host.js](../apps/server/core/host.js)：创建、排空和关闭 Core，按模式挂载访问入口。 |
| 会话服务 | [core/service.js](../apps/server/core/service.js)：命令、查询、权限复核、话题及配置访问、附件、观察流。 |
| 执行与恢复 | [core/runner.js](../apps/server/core/runner.js)、[core/turnSink.js](../apps/server/core/turnSink.js)：独立取消信号、正式终稿提交及观察事件。 |
| 持久化 | [core/store.js](../apps/server/core/store.js)：SQLite 事实、消息变更、Work、工具调用及请求回执。 |
| 工作空间与设备 | [core/localWorkspace.js](../apps/server/core/localWorkspace.js)、[core/remoteAccess.js](../apps/server/core/remoteAccess.js)：个人目录、配置、删除墓碑、远程设备权限。 |
| R2 设备与原生 WS 接入 | [wsTickets.js](../apps/server/core/wsTickets.js)、[remoteAccess.js](../apps/server/core/remoteAccess.js)、[WebSocketServer.js](../apps/server/WebSocketServer.js)：同一设备权威派生短时通道票据，复用原生 WS 接纳。 |
| 共享高级规则 | [tavernAuthoring.js](../apps/server/core/tavernAuthoring.js)、[coreRuleAuthoringProvider.js](../apps/desktop/modules/services/nativeSync/coreRuleAuthoringProvider.js)：共享编辑单文档与按需有效规则；规则编辑不改话题版本。 |
| 原生资源门禁与桥接 | [nativeCapabilityGrants.js](../apps/server/core/nativeCapabilityGrants.js)、[desktopContext.js](../apps/server/core/desktopContext.js)：按稳定身份授权及在线原生节点按需读取。 |
| 桌面与手机 | [localCoreRuntime.js](../apps/desktop/modules/services/localCoreRuntime.js)、[coreWsClient.cjs](../apps/desktop/modules/services/coreWsClient.cjs)、[coreConnectionStatus.js](../apps/desktop/modules/nativeSyncDesktopRuntime/coreConnectionStatus.js)、[App.vue](../apps/mobile/src/App.vue)：客户端接入、通道与状态投影、视图交互。 |

## 运行形态与接入

| 模式 | 访问边界 | 正式会话与执行 |
| --- | --- | --- |
| `local` | 同机认证回环，ToolBox Bearer；桌面使用独立 Profile。 | 独立 Core，不需要加载 NativeSync。 |
| `remote` | 后端回环监听；受信任 HTTPS 代理；桌面设备凭据或 PWA 会话。 | 与 local 共用 Core 实现，不需要加载 NativeSync。 |

主线接受 `local` 和 `remote`，二者使用同一个工作空间实现、SQLite 格式和执行生命周期。旧 Shared 配置须使用归档版本。启动先检查持久化权威及工作空间绑定；旧 Shared 库和来源不明的已有库在执行 schema 和 WAL 写入之前被拒绝。

远程模式面向一个个人工作空间。正式命令、查询与观察使用 `/core/api/` 和 `/mobile/`（HTTP + SSE）。远程桌面的原生通知与本机工具通道另有两个固定 WS 升级入口 `/core/ws/vcplog`、`/core/ws/distributed`；启用本机语音识别时另允许 `/mobile/api/voice` 的精确升级。专用 Core 入口应仅暴露这些必要路径，不宽泛开放原生管理、旧 WS 或任意 `/core/ws/` 路由；覆盖 Host 与转发协议信息，保留必要升级头，关闭 SSE 缓冲。ToolBox Key 不能冒充远程设备凭据。

配对由 [pairDevice.js](../apps/server/core/pairDevice.js) 生成短时一次性码，区分管理桌面、配置只读桌面、可交互手机及只读手机。远程桌面可由操作方显式附加 notifications、distributed-node、approve-tools 作用域（配对选项 --notifications、--distributed、--approve-tools），已有有效桌面的附加授权可通过 ws-grant 单独管理；agent-create 独立控制可交互手机的 Agent 创建权限。默认角色不自动获得新增权限。WS Ticket 通过已绑定的 Core 设备身份换取，Header 携带、限定通道、短时一次性消费；接纳和活动连接复核当前授权。设备配对和普通工具审批均不授予原生可信人类高敏审批资格。详见 [R2](rfcs/v2-device-identity-ws-ticket-r2.md)。

客户端绑定 origin、workspace 与数据库 `storageId`。同地址换库时拒绝静默接管；旧 Profile 的首次升级需要显式核对原库身份。恢复旧快照可能保留相同身份，所以身份绑定不能代替备份和数据核对。

具体操作见 [部署、配对及备份恢复](core-pilot-01-r.md)。

## 正式数据与领域权威

| 事实或状态 | 所有者 |
| --- | --- |
| Core 已登记话题、正式 Owner/Agent 会话级参数、正式消息及编辑删除事实 | Core SQLite；原生人格与宿主配置不归该表 |
| 已受理 Work、配置快照、请求回执及必要工具结果 | Core SQLite |
| 附件原件及消息引用 | Core 数据目录内的对象存储及正式消息绑定 |
| 会话展示、流式增量与连接状态 | 客户端视图；不是正式提交权威 |
| CDS/Tantivy 搜索索引 | 原生 CDS，从 Core 正式事实派生，可重建 |
| AgentAssistant 子任务、Canvas、Workspace、私有牌局 | 各原生领域服务或注册能力节点 |
| 原生配置、TVStxt、AgentManager 人格、工具箱、长期记忆、OneRing、VCPTavern 独立领域状态 | 原生领域所有者；不视为 Core SQLite 内的同一事务 |
| 高级规则（Tavern Rules） | 独立模式归原生桌面；Core 托管模式在显式初始化后由服务端共享编辑文档 tavern_rule_authoring_v1 持有；2026-12-01 生产观测尚未初始化。本候选在 Work 接纳时按需派生并冻结；历史投影不再作为事实源。 |

Core 正式消息不再依赖桌面 History 共同写入。SideChat 的合法原生旁路子话题仍有自己的本地写入归属，不能据此推定全部桌面领域数据已集中到 Core。

## 上游工具协议接缝

ToolBox 的原生 HTTP 入口与 Core 的同进程 `executeTurn` 共用流式和非流式处理器。请求自带工具定义时，HTTP 调用方接收原生工具调用、调用 ID 与终态，随后以相同的 `tool_call_id` 回传结果。工具批次完成后，流式 HTTP 在末尾写入一个 `[DONE]`。当原生 FC 配置为请求注入宿主工具时，ToolBox 负责识别调用、派发、接收回执并继续模型轮次。

Core 工作空间没有客户端工具执行者。需要客户端接手的调用不能触发正式终稿提交。正式 Work 和 Resident 提案继续核对模型轮次终态；流中出现可解析的工具前缀、随后断线或静默，均不足以批准该前缀执行。上下文预算、工具结果裁剪和用量校准在原生处理器执行。Core 不重复估算预算。

## Work 执行生命周期

```mermaid
flowchart LR
    A["请求受理与冻结配置"] --> Q["queued"]
    Q --> R["running"]
    R --> W["waiting_approval"]
    W --> R
    R --> F["正式终稿提交 / completed"]
    R --> C["取消 / 失败"]
    R --> U["不确定副作用 / review_required"]
```

- 请求身份与回执用于核对重复提交。每个话题由 CoreRunner 协调正式执行顺序，已受理 Work 使用其冻结配置与明确上下文边界。
- Work 直接通过原生 `executeTurn` 执行。CoreTurnSink 将文本、推理、工具展示等观察事件与正式终稿提交分开。客户端断线或退出不会因此取消 Work。
- 取消、追加输入及任务控制按实际权限与原生语义处理；并非每一种群聊或领域工作都具备相同控制能力。
- 恢复以数据库事实为准。确认未派发且仍可执行的工作可恢复队列；已有可靠终态按原身份核对；不能确定的派发或工具副作用保留待核对，不盲目重放。
- OneRing、Tavern 等交互收尾复用原生能力，正式提交后的调用是尽力而为的独立操作，并不承诺与 Core 跨域原子提交。

Core 的承诺是明确执行归属、恢复已确认事实及避免不安全的盲重试，不是恢复任意进程内状态、所有工具都恰好执行一次或重放完整流式 token。

## 存储、检索与历史迁移

Core 使用 Node 24 的 `node:sqlite`，SQLite WAL 与正式消息表配合轻量变更日志。Work、工具 invocation 与幂等回执保存必要执行事实；变更日志不作为另一份永久正文权威。

[core/cdsIndex.js](../apps/server/core/cdsIndex.js) 串行准备查询快照。以 Core 每个话题的正式变更序号识别增量，仅读取内容发生改变的话题并以原生 CDS ingest 更新其投影。首次查询、进程重启或话题布局变化通过原生 reconcile 对齐；失败后以正式数据重新准备。投影可清除后重建，授权范围及三层删除墓碑仍由 Core 约束。DeepMemo 延续原生带权、排除及相邻窗口语义，TopicMemo 直接读取授权正式历史。

TopicMemo 和 DeepMemo 沿用执行 Agent 的正式历史权限，DeepMemo 也可读取当前群会话的正式历史，并逐一校验目标话题。显式跨 Agent 读取和日记本访问只补充原生入口缺少的资源授权；同步检索共享同一份授权快照，在工具刷新或模型派发前复核。日记目录没有可信的 Agent 所有权绑定，显示名和占位符均不能授予日记访问。TopicSponsor 沿用现有来源、目标、工作区及设备校验，AgentAssistant 沿用已有委托许可、原生目标和审批。

原生别名人格在每个新 Work 接纳前经 AgentManager 解析，正文写入已有执行快照；已接纳任务及续轮保留原版本。可选的 owner/AA 日记共享绑定依据受信稳定身份与原生 alias，不以人格正文或其校验值核权。旧共享绑定须显式转换，独立授权保持兼容。见 [原生人格与稳定身份接合](native-persona-lifecycle-r1.md)。

[core/importHistory.js](../apps/server/core/importHistory.js) 负责离线历史导入。支持范围以实际格式验证为准，保留可定位附件、原有顺序及删除事实。跨话题重复 ID、非文本内联部件和缺失附件仍明确拒绝，不静默丢弃。新旧工作空间不能共同写入；完整真实日用历史尚需单独迁移验收。

备份需正常停机后保护完整 Core 数据目录（含数据库、附件和设备会话），并单独保护必要 ToolBox 配置及 Agent 文件。保留旧安装包不是新数据的回退机制。

## 原生能力与目前边界

- 单聊、常规群聊、JEV 动态仲裁、斗地主公开会话、AA 受准委派、TopicSponsor、单聊 Flowlock 与压缩已在相应范围内接入；保留原生资源所有者与授权。
- JEV 仲裁继续复用原生编排器。后台进程重启时原仲裁会话暂停，不承诺恢复任意仲裁进程状态。游戏私有牌局仍归原生 GameService；VTrade 等独立领域仍使用其入口。
- 群聊 Flowlock、压缩、Steering 没有被扩大为新的通用功能。AA 临时联系、额外工具注入与间接委派仍有限制。语音、桌宠等保留原生模块，实际设备兼容不能由单聊测试推定。
- Resident 正向 Provider Seal 和 WebTransport 保持独立验证。可信人类审批已有 E78 生产签名验收，仍仅适用于相应授权范围。正式会话命令与观察为 HTTP + SSE；远程桌面原生通知和本机工具接入使用 R2 WS Ticket。高敏权限不可通过普通配对绕过。
- Linux 后端及桌面、QLL-6 Windows 便携客户端与原手机 PWA 已有 E78 正式接续证据；OPS-02 复验了两端原配对及 PWA HTTPS 入口。Windows 安装器签名、Windows 后端、macOS、所有可选能力及长期真实负载未获完整验收。

详细阶段证据见 [历史档案索引](archive/README.md)。日用候选风险回执见 [pilot-risk.json](evidence/core-pilot-01-r/pilot-risk.json)。

## 当前纠偏路线与已知缺口

长期架构纪律以仓库根级 [AGENTS.md](../AGENTS.md) 为准。本节为历史记录，描述 2026-11-28 三步施工的实现及隔离验收范围；其中未上线、C2 停用等表述仅适用于当时版本。原生继承默认成立，新增或保留限制须以真实风险举证；禁止逐插件打洞。上游升级不作为本轮收口门槛。

1. **原生记忆回归（隔离候选已验收）。** ToolBox 负责完整 RAGDiaryPlugin 的发现、依赖初始化、RiverMemo V5 联合检索、排序、注入和工具刷新。Core 提供已认证 Work 的执行身份、设备权限和取消围栏。旧专用召回支线和暂存接线已删除。桌面、PWA 和实体 Redmi 的多端回执使用合成日记以及回环模型与嵌入端点；最终收口复验覆盖插件初始化、联合召回和撤权后的派发边界。见 [原生记忆候选说明](core-native-memory-r1.md)。
2. **原生普通执行与审批（隔离验收通过）。** Core 的分布式 WebSocket 派发、stdio 异步受理和 Archery 使用现有 Work 调用回执。分布式断连或已派发后丢失结果仍保留待核对状态；原生异步插件明确受理后自行持有后台任务，父 Work 可独立提交。Core 的 Archery 静默分支等待插件真实回执，并记录原生格式中可用的任务引用。AgentAssistant 子轮可调用工具，派发与结算由子任务现有尝试记录及原生工具记录承接。子轮与父 Work 分开取消。群聊和 Steering 每轮重新创建 TurnSink，纯推理增量以独立字段流出，显示文字沿用原生策略。

   普通审批沿用原生 ToolApprovalManager 和 VCPLog 通道。隔离 Core 实测发布审批请求、批准、拒绝、审批过期及取消 Work；拒绝、过期和取消均未派发工具，迟到响应不能恢复执行。归档基线 `032ad5f` 对应的 `test:ordinary-tools` 曾在隔离专用 UID 下通过，覆盖普通工具派发、真实工具账本、取消、超时、异常和重启恢复。验证同时保留分布式撤回与断线未知、固定上游 MimoDubbing 1.2.0 的异步受理及回调、AA 子工具的独立记账和归档，以及 RiverMemo V5 首次注入和刷新。模型及音频端点使用本机合成数据。群聊预览和群聊深度函数引用的两项既有失败继续留档。

   可信人类高敏授权作为独立工作项。当时的 `vcp_chat.c2` 为 `PRODUCTION_DISABLED`；现役生产已在 E78 完成相应可信人类签名验收。Core 始终拒绝缺少可信人类授权的高敏调用。所属设备的配对权限保持原有接入范围。定时执行与需要特定正式会话来源的原生衔接维持当前范围。
3. **Core 瘦身（隔离候选）。** ToolBox 与桌面、PWA 的正式会话入口仅接入单一 Core 内核。NativeSync 插件注册、HTTP 同步、桌面执行接管、旧 PWA Shared 目录及终稿回落均已退出。保留设备配对与撤销、路径及附件绑定、数据身份、Work 幂等回执、取消围栏、未知副作用和删除墓碑。语音识别由独立语音模块承担，表情投影由 ToolBox 模块承担，牌局提示词规则由原生游戏模块持有。Core 继续管授权、正式消息和执行交接。

   使用同一隔离远程 Core，Linux Electron、Chromium PWA 和实体 Redmi 完成三条正式 Work。合成日记经原生 RiverMemo V5 首次注入及工具触发刷新；模型输入由回环端点核对。另实测独立本机启动和重开、Chromium 待确认回执及跨标签草稿、图片和文本附件、消息编辑删除、备份与基线回退。Chromium 拒绝同址替换数据库，备份恢复后重新打开页面可读回原会话。可信高敏授权继续为 `DEFERRED_FAIL_CLOSED`。群聊预览和群聊深度函数引用的两项基线失败继续留档。

   在原生 CDS 二进制上用 24 个话题、每个 120 条合成消息做前后对照。8 次热查询平均 16.93 → 1.13 ms，读取话题历史 192 → 0 次。单话题编辑后 37.81 → 11.62 ms，删除消息后 43.32 → 9.71 ms，二者均由读取 24 个话题降至 1 个。冷启动、重启读回及删除派生索引后重建也已验证；计时限于此隔离合成集。

最终收口统一了 `npm run test:native`、`npm run test:collaboration` 和 `npm run test:integration`。独立 Core 夹具接回群聊、JEV、牌局、记忆权限、附件、设备续配及 PWA 迟到事件回归。默认原生 97 项通过，两项已知断言继续执行并报告为 TODO。默认协作 14 项通过。本机与远程 Electron 联验及远程数据风险专项通过。旧测试、命令及无消费者的同步模块从候选移除，历史复现使用 `032ad5f`。

本节隔离结果不代表日用部署；后续正式日用证据见 E78 与 OPS-02。完整历史边缘场景及长期真实负载仍按实际证据确认。

## 现行原生执行与交互

正式 Work 的模型工具声明沿用原生 `vcptools`。已注册、已认证的分布式节点由原生工具执行器调用，原生函数调用 ID 与结果留在模型协议与 Work 回执中。桌面和 PWA 使用正式结果与观察流。任意外部客户端声明和回填结果需要对应的执行所有者及授权。

普通群聊接入原生压缩、Flowlock 与 Steering。PWA 的压缩遵循现有配置和执行权限。较早群聊回复重生成以用户确认的完整消息 ID 及修订号为准，成功提交后才原子替换目标并截断后续内容。待确认重试沿用原请求和原尾部。

JEV 的纯本地参数规划沿用原生工具选择和最终审批。独立 Provider 出站仍需现有明确配置及适用授权。内联 AA 子轮与正式 Work 回执沿用同一执行链，私密问答通过该 Work 呈现。

上述路径由 `5ca5341` 正式 Core 承载。各客户端已验证的能力及运行条件见[验收矩阵](NATIVE-ACCEPTANCE-MATRIX.md)。

## 日用前稳定性收口

独立原生 Profile 的群配置变更经同一群队列发布。删除话题时，配置中的成员移除和原生墓碑一起提交；未完成的物理清理由既有 History 队列按墓碑与路径身份续作。TopicSponsor 受理证明与目标当前可写性分开核验。正式 Core 会话继续沿用 SQLite 单一权威，成员预览复用现有 work_preview 事件。四项缺陷的前后证据、适用范围及代码回退入口见 [STABILITY-R1](stability-r1.md)。

## NativeSync 的现行定位

NativeSync 提供了早期跨端工程基础。当前 Core 继续复用成熟的配对会话、请求身份、附件校验、历史与配置字段投影，以及桌面观察解析器。原有协议字段和源码目录名沿用既有契约；正式执行由 Core 的单一入口接纳，原生 ToolBox 负责模型及工具语义。

旧模式、协议及旧客户端验证由历史版本承载，阶段回执见[历史档案](archive/README.md)。恢复现有 Core 数据时保持数据库及附件、设备会话的一致备份，在备份副本核对工作空间和 `storageId` 后选择回退版本。旧 Shared 数据原样保存。
