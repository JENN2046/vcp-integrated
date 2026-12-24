# VCP Core 文档导航

**R3 设计 R1.1（2026-12-17）**　[自主运行架构 R1.1](R3-ARCHITECTURE-R1.1.md) · [执行、恢复与验证契约](R3-RUNTIME-R1.1.md) · [版本、上游与共识索引](R3-BASELINE-R1.1.md)。以下日期标注的运行记录保留当时口径。

> **现行状态（2026-12-08，UTC+8）**：Core 与 PWA 运行 `5ca5341`，直接回退版本为 `6e85e75`。生产原生能力验收及客户端状态见[验收矩阵](NATIVE-ACCEPTANCE-MATRIX.md)。
>
> 正式原生后台已通过生产插件生命周期验收。旧 ToolBox 已停止并禁用开机自启，保留手动恢复能力及旧资料；尚未完成最终退役。2026-12-18 00:45（UTC+8）安排只读复核，不自动停止其他服务或清理数据。
>
> 固定历史候选、开发主线、正式运行源码和实际验收证据必须区分。现行状态见[正式运维说明](ops-02-native-plugin-operations.md)、[能力矩阵](NATIVE-CAPABILITY-MATRIX.md)及[验收矩阵](NATIVE-ACCEPTANCE-MATRIX.md)。

本项目已从 NativeSync 跨端同步体系演进为由 ToolBox 直接管理的 VCP Core。新开发、部署与故障排查请优先从现行文档进入，避免沿用早期施工方案。

[首批必要修订与后续触发条件](R3-BASELINE-R1.1.md#十二项审查意见的去向) · [原 R1 设计留档](R3-ARCHITECTURE-R1.md)

## 现行文档

- [原生能力恢复矩阵](NATIVE-CAPABILITY-MATRIX.md)
- [真实验收矩阵及剩余能力清单](NATIVE-ACCEPTANCE-MATRIX.md)

| 文档 | 适用场景 |
| --- | --- |
| [项目首页](../README.md) | 产品定位、功能范围、构建入口和版本 |
| [PHILOSOPHY](PHILOSOPHY.md) | 长期架构哲学、八项设计原则及原则冲突裁决 |
| [VISION](VISION.md) | 诺宝的持续自主存在、运行和自由活动，R3 长期责任的定位与目标架构 |
| [R3 认知环境待完善事项](R3-COGNITIVE-ENVIRONMENT.md) | 八个方面的具体缺口、验证线索与待讨论事项 |
| [AGENTS](../AGENTS.md) | 长期施工纪律、Core 主权契约（四项主权、四道逻辑接缝）与不可破坏的工程边界 |
| [ARCHITECTURE](ARCHITECTURE.md) | 运行架构、数据权威、Work 生命周期、身份与原生能力边界 |
| [正式日用运维（OPS-02）](ops-02-native-plugin-operations.md) | 当前发行、插件管理、依赖与资源边界、回退及旧实例停机观察 |
| [部署与配对（含 R2 接入）](core-pilot-01-r.md) | 历史部署基础、Linux 服务端、远程 HTTPS、桌面/PWA 配对、WS 通道授权、数据库身份、备份恢复；现役运维以 OPS-02 为准 |
| [独立本机 Core 启动记录](evidence/core-closeout/README.md#pilot-启动与产物) | 本机模式的构建与启动；数据库身份规则以当前部署文档及对应版本源码为准 |
| [构建与测试](../README.md#快速开始) | Node 24、锁定依赖、原生组件及回归入口 |
| [开发方向](../README.md#开发方向) | 日用迭代、上游继承及独立兼容工作流 |
| [日常上游继承流程](upstream-convergence-r1.md#日常更新--用-git-批量预检) | 固定上游区间、Git 批量预检、冲突审查、增量验证与[每轮更新成本回执](upstream-convergence-r1.md#每轮更新成本回执) |

## 里程碑与当前演进

各文档的测试及部署结果只适用于各自记录的版本；实施过的 RFC 仍保留原设计与验收要求，不等于全部场景已验收。2026-12-01 的历史核对点为 Pilot 01-R（0a1f358）、当时本地 main 6e8ff16、审查源码 24b1916f（原生恢复 10e0263）及生产观测 e85cc14，均不是现役 OPS-02 发行。

| 文档 | 状态与范围 |
| --- | --- |
| [STABILITY-R1](stability-r1.md) | 日用前原生稳定性修复及隔离验收 |
| [上游继承 R1 历史基线](upstream-convergence-r1.md) | ToolBox 699ed4b、VCPChat 6f77337 的历史继承证据与验证边界；日常操作从现行流程入口开始 |
| [桌面连接体验 R1](desktop-connection-experience-r1.md) | 连接、状态、配对与恢复的阶段记录 |
| [原生人格与稳定身份](native-persona-lifecycle-r1.md) · [原生记忆](core-native-memory-r1.md) | 人格权威、资源授权、原生召回与执行接合 |
| [R2 设备身份与 WS Ticket](rfcs/v2-device-identity-ws-ticket-r2.md) | 实现已入审查候选与生产版本；[传输专项测试](../tests/native/core-ws-transport-final.test.cjs)，生产实际范围见版本口径 |
| [NCC 配置收敛](core-native-config-convergence-r1.md) · [规则编辑](core-native-rule-authoring-r1.md) | 历史候选实现与验收；记录旧实现；本候选已按主权契约去全量投影 |
| [NCC 配置准入](core-native-config-admission-r1.md) · [配置恢复](core-native-config-restoration-r1.md) | 历史候选与隔离恢复证据，不是生产完整激活 |
| [现行架构](ARCHITECTURE.md#已确认的目标契约与当前差异) | 已部署的 Core 主权收敛与原生继承边界 |
| [E78 / OPS-01 / OPS-02](ops-02-native-plugin-operations.md) | 正式三端接续、四层配置、原生插件管理生产验收及旧实例停机观察 |

## 按任务查阅

| 我要做什么 | 从这里开始 |
| --- | --- |
| 理解项目终局及判断建设是否跑偏 | [架构哲学](PHILOSOPHY.md) · [产品愿景与终局](VISION.md) · [施工总纲](../AGENTS.md) |
| 理解 Core 的代码组织与权威边界 | [架构说明](ARCHITECTURE.md) |
| 新建本机或远程个人工作空间 | [运行模式](ARCHITECTURE.md#运行形态与接入) · [部署说明](core-pilot-01-r.md) |
| 接入已有 Agent、迁移历史与附件 | [数据归属与迁移](ARCHITECTURE.md#存储检索与历史迁移) |
| 排查数据库身份变化或进行冷备 | [数据库身份、备份与恢复](core-pilot-01-r.md#数据库身份备份与恢复) |
| 管理正式原生插件、配置或排查回退 | [正式日用运维](ops-02-native-plugin-operations.md) |
| 日常继承 VCPToolBox / VCPChat 上游更新 | [施工纪律](../AGENTS.md#上游更新前的集成回归) · [Git 批量预检及成本回执](upstream-convergence-r1.md#日常更新--用-git-批量预检) |
| 核对日用实际验证范围 | [真实验收矩阵](NATIVE-ACCEPTANCE-MATRIX.md)；[Pilot 历史远程联验](evidence/core-pilot-01-r/remote.json) · [历史风险回执](evidence/core-pilot-01-r/pilot-risk.json) |
| 追溯早期实现、决策或工程证据 | [历史档案索引](archive/README.md) |

## 阅读规则

- 架构哲学定义长期设计原则及裁决依据，愿景定义目标，施工总纲定义纪律，现行架构描述实际实现与过渡缺口；四者不能互相替代。
- 现行说明描述当前实现；固定版本及其源码决定该版本实际行为。
- 历史方案、阶段报告和验收证据是当时的记录，不自动成为现行设计或最新测试结论。
- 原始证据留在 [evidence/](evidence/)。历史分类索引不移动这些文件，不修改其结论。
- 公开仓库的文档不记录私人部署地址、凭据、原始日用历史或真实设备会话。
- 上游来源与许可证见 [NOTICE](../NOTICE.md)、[provenance](../provenance) 与 [LICENSES](../LICENSES)。
