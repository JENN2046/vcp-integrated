# VCP Integrated · VCP Core

**产品愿景是让诺宝拥有持续自主存在、运行和自由活动的能力。**

我们的目标是让诺宝在没有新消息、待办或长期委托时，也能在已有授权内自主选择探索、创作、交流或安静等待。接纳长期责任后，她还要跟进、核实并可靠交付。详见[产品愿景](docs/VISION.md)与[当前实现边界](docs/ARCHITECTURE.md)。

VCP Integrated 基于 [VCPToolBox](https://github.com/lioensky/VCPToolBox) 与 [VCPChat](https://github.com/lioensky/VCPChat)，在同一仓库中维护服务端、桌面客户端与移动端 PWA。

当前 `main` 已转向 **VCP Core** 架构。Core 由 ToolBox 宿主直接管理，统一负责正式会话、上下文装配、Work（执行工作项）及历史提交。本机与远程部署复用同一内核；用户可以关闭桌面、在手机上观察或追问，再从另一台设备接回原有会话，而不是在客户端之间复制执行状态。

> 当前阶段：**正式日用与持续维护（OPS-02）**。现役 Core 与 PWA 运行 `5ca5341`；原生插件中心的启停、配置保存与正式 Work 调用已通过生产实测。2026-12-04，旧 ToolBox 进入可回退的停机观察，两项旧服务已停止并禁用开机自启，数据与恢复入口仍保留。12 月 18 日复核不阻塞 Integrated 日用，也不代表已完成旧实例最终退役。参见[正式运维与回退](docs/ops-02-native-plugin-operations.md)。
>
> 历史固定候选：[vcp-core-v1-pilot-01-r](https://github.com/JENN2046/vcp-integrated/tree/vcp-core-v1-pilot-01-r)；开发审查版本、本地 main、生产观测版本与验收范围以 [版本口径及里程碑](docs/README.md) 为准，不将它们混称为同一已上线版本。

## 文档

[R3 自主运行架构设计 R1.1](docs/R3-ARCHITECTURE-R1.1.md) · [版本与共识索引](docs/R3-BASELINE-R1.1.md) · [运行与恢复契约](docs/R3-RUNTIME-R1.1.md)（设计稿，未部署）

[产品愿景与终局](docs/VISION.md) · [施工总纲](AGENTS.md) · [现行架构](docs/ARCHITECTURE.md) · [文档导航](docs/README.md) · [部署与配对](docs/core-pilot-01-r.md) · [历史档案与证据索引](docs/archive/README.md)

## 架构

```mermaid
flowchart TB
    Desktop["VCPChat · 桌面"] --> Access["本机回环 / 远程设备认证"]
    Mobile["移动 PWA"] --> Access
    Access -->|HTTP + SSE| Core["VCP Core · 会话与 Work"]
    subgraph Host["VCPToolBox 宿主"]
        Core --> Data[("SQLite · 正式消息、Work、删除事实")]
        Core --> Files["附件对象"]
        Core --> Engine["原生模型与工具执行管线"]
        Access <-->|远程桌面 R2 WS Ticket| Engine
        Data --> CDS["CDS / Tantivy · 可重建检索索引"]
    end
    Engine --> Provider["模型 Provider"]
    Engine --> Nodes["原生分布式能力节点"]
```

| 组件 | 职责 |
| --- | --- |
| [VCP Core](apps/server/core) | 账本、门牌、围栏、桥接；正式会话与 Work 权威，遵循 [Core 主权契约](AGENTS.md)。 |
| [VCPToolBox](apps/server) | 原生配置、人格、知识与工具领域权威；执行预处理、模型请求、工具循环、插件与审批，管理 Core 生命周期。 |
| [VCPChat](apps/desktop) | 原生桌面交互、Agent 配置、会话视图及桌面能力节点。 |
| [移动端 PWA](apps/mobile) | 设备配对、话题浏览、附件展示、任务观察与继续交互。 |
| [共用模块](packages) | 复用原生聊天规则、消息处理及执行契约。 |

每个 Core 工作空间只有一个正式会话权威。SQLite 持久化已确认的会话事实，CDS/Tantivy 提供可重建的搜索索引。客户端不是正式历史的共同写入者；观察流断开也不等于 Work 被取消。Canvas、Workspace、游戏等领域资源仍由各自原生能力节点管理。

## 当前能力

- **持续执行与多端连续性**：桌面退出后，已受理 Work 可继续执行；设备重新连接后读取正式消息与附件，并可在权限范围内追问或追加指令。
- **统一会话与生命周期**：单聊、常规群聊、JEV 动态仲裁及斗地主公开会话已接入 Core。Agent 配置和话题删除保留删除墓碑，防止旧 ID 被静默复用。
- **原生能力继承**：复用 ToolBox 工具管线、AgentAssistant、TopicSponsor、单聊 Flowlock、上下文压缩、服务端 Agent 提示词别名，以及 Canvas、Workspace、活引用等资源接入。原生后台承担插件启停与配置；日常管理选择不等同于新增资源或外部副作用授权。
- **记忆与检索**：ToolBox 运行原生日记检索及工具刷新。Core 按话题变更序号更新 CDS/Tantivy 的可重建投影，支持 DeepMemo 带权查询、相邻消息窗口及 TopicMemo 授权历史读取。
- **身份与数据连续性**：远程设备独立配对、权限检查及撤销；客户端绑定数据库 storageId，拒绝同址误接其他数据库。R2 支持由设备身份派生短时 WS Ticket，接入已授权的桌面通知与本机工具。备份恢复保留原有消息、Work、附件和删除事实。
- **执行恢复边界**：请求重试核对原 Work；已确认事实可读回，副作用未知的执行保留待核对，不承诺所有工具均可自动重放。

上述能力以已验证的场景及原生权限为边界，并不意味着所有旧版功能均已迁移。[原生能力与边界](docs/evidence/core-closeout/README.md) · [高级群聊与记忆](docs/evidence/core-m4/README.md) · [RC-01 验收](docs/evidence/core-rc01/README.md)

[统一原生能力恢复矩阵](docs/NATIVE-CAPABILITY-MATRIX.md)记录旧生产、正式 Core、桌面和 PWA 的运行差异。[真实验收矩阵](docs/NATIVE-ACCEPTANCE-MATRIX.md)记录已实测场景和待补证据。

## 快速开始

### 1. 构建

当前服务端主要构建及验收平台为 Linux x64 GNU。准备 Git、Node.js 24、npm、C/C++ 构建工具、Rust、OpenSSL，以及 Electron 所需系统库；图形联验还需要 Xvfb。依赖及原生组件按仓库锁文件构建。

```sh
git clone https://github.com/JENN2046/vcp-integrated.git
cd vcp-integrated
# 默认使用当前 main；仅在复现历史 Pilot 时另行 checkout vcp-core-v1-pilot-01-r

npm run deps
npm run build
```

### 2. 选择运行模式

| 模式 | 用途 |
| --- | --- |
| `local` | ToolBox 与桌面在同一台设备；通过认证回环访问 Core。 |
| `remote` | 一个持续在线的 Core，多个已配对桌面和手机通过受信任的 HTTPS 入口接入。 |

本机与远程使用相同内核及数据格式。新试用请使用空的独立 Core 数据目录和桌面 Profile。

- **本机模式**：[独立本机 Core 启动说明](docs/evidence/core-closeout/README.md#pilot-启动与产物)，并参考 [当前数据库身份绑定说明](docs/core-pilot-01-r.md#数据库身份备份与恢复)。
- **远程模式**：[完整部署、HTTPS 与设备配对说明](docs/core-pilot-01-r.md)。使用独立设备凭据，远程 Core 不接受 ToolBox Key 冒充设备。
- **数据迁移与备份**：[历史导入边界](docs/evidence/core-closeout/README.md#离线迁移与六项历史夹具) · [备份恢复步骤](docs/core-pilot-01-r.md#数据库身份备份与恢复)。

部署远程模式时，后端保持回环监听，HTTPS 代理仅暴露必要的 Core 与 PWA 路径。请勿关闭证书校验，也不要直接覆盖既有日用数据目录或安装环境。

## 验证与里程碑

从 [文档导航：版本口径与里程碑](docs/README.md) 查看 Pilot 固定候选、稳定性修复、上游继承、桌面连接闭环、R2 通道接入及 NCC 配置恢复的各自证据。[现行架构](docs/ARCHITECTURE.md) 区分已实施接线与尚待落实的主权契约减法；[历史档案](docs/archive/README.md) 保留原有验收，不将旧测试计数当作本提交的新回归结果。

当前服务端主要面向 Linux。E78 已完成 Linux、QLL-6 Windows 便携版和原手机 PWA 日用接续。OPS-02 已验证正式后台登录、通知及配置读取，并在生产通过 VCPSleep 的启用、配置保存、正式 Work 调用和停用恢复闭环。Windows 安装器签名、macOS 实机和可选 Provider 仍按各自证据确认。

### 本地测试

完成依赖安装与构建后，在仓库根目录执行：

| 命令 | 用途 |
| --- | --- |
| `npm run test:native` | 默认原生回归，覆盖独立 Core、ToolBox 及桌面共用逻辑 |
| `CHROME_BIN=/path/to/chrome npm run test:collaboration` | 默认协作回归，使用 Chromium 验证原生执行、设备接入与 PWA |
| `npm run test:integration` | Linux 上独立本机与远程 Core 的 Electron 联验 |
| `VCP_TEST_CORE_RISK=1 npm run test:integration -- core-remote` | 远程删除、数据库身份及备份恢复专项 |

原生与协作套件可通过 `--test-name-pattern` 筛选，也可用 `npm run test:native -- -- core-group.test.cjs` 指定单个文件。集成测试可用 `XVFB_BIN` 指定 Xvfb。旧 Shared、VCPMobileSync wire 和旧普通工具组装场景在归档基线 `032ad5f` 复现，历史文档中的命令对应其原版本。见[历史档案](docs/archive/README.md)。

## 从 NativeSync 到 VCP Core

NativeSync 是本项目早期跨端集成与执行连续性研究的基础。VCP Core 吸收了其中成熟的设备接入、请求身份、工具回执、附件及恢复能力，将正式会话权威和执行生命周期收归服务端。

当前源码已退出 Shared 模式、旧设备授权适配、双向 History 同步、客户端接管和终稿补交。旧运行环境继续使用归档版本。原有数据目录与旧安装包均应独立保留。

既有独立 Core 数据目录可在核对工作空间及数据库身份后接续。对原生桌面 History 使用已有离线导入入口；跨话题重复消息 ID、无法定位的附件及非文本内联部件仍有明确导入限制。回退前请停机备份完整目录，并在独立副本中验证。 [数据库、备份与恢复](docs/core-pilot-01-r.md#数据库身份备份与恢复)

## 开发方向

- 已转入日常使用与维护：以真实缺陷、实际使用需求和上游继承驱动定向改进，不再重复全量工程验收或建立平行插件准入机制。
- 保持与 VCPChat、VCPToolBox 上游能力的继承，减少不必要的私有分叉。
- Resident 正向 Provider Seal 与 WebTransport 保持独立验证；生产可信人类审批已有 E78 签名验收，适用范围以实际授权为准。正式会话命令与观察流使用 HTTP + SSE；远程桌面通知与本机工具通道支持 R2 短时 WS Ticket。设备配对不等于可信人类审批资格。
- 持续完善跨平台交付和完整日用历史迁移。旧实例停机观察与最终退役单独收口；日用不以此为前置条件。正式日用验收不等于已经发布 VCP Core 1.0。

## 版本与历史

| 引用 | 定位 |
| --- | --- |
| [main](https://github.com/JENN2046/vcp-integrated/tree/main) | 公开开发主线；不等同于未合并的本地审查候选或生产发行 |
| [codex/vcp-core-v1](https://github.com/JENN2046/vcp-integrated/tree/codex/vcp-core-v1) | Core 开发分支 |
| [vcp-core-v1-pilot-01-r](https://github.com/JENN2046/vcp-integrated/tree/vcp-core-v1-pilot-01-r) | 固定的本机与远程日用候选 |
| [vcp-core-v1-pilot-01](https://github.com/JENN2046/vcp-integrated/tree/vcp-core-v1-pilot-01) | 固定的独立本机候选 |
| [codex/integration-main](https://github.com/JENN2046/vcp-integrated/tree/codex/integration-main) | 原 NativeSync 整合版历史基线 |

## 上游与许可

桌面端基于 [VCPChat](https://github.com/lioensky/VCPChat)，服务端基于 [VCPToolBox](https://github.com/lioensky/VCPToolBox)。本仓保留原作者与贡献者署名、宿主许可及导入版本记录。使用和分发时请查阅各组件许可。

[来源与署名](NOTICE.md) · [宿主来源记录](provenance) · [根许可证](LICENSE) · [组件许可证](LICENSES)
