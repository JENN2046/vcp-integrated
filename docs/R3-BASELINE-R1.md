# R3 设计依据与共识索引 R1

[总体设计](R3-ARCHITECTURE-R1.md) · [运行契约](R3-RUNTIME-R1.md) · [认知环境 32 项](R3-COGNITIVE-ENVIRONMENT.md)

## 版本边界

2026-12-17 北京时间核对。公开仓库用默认分支 HEAD 固定到提交，读取文件树及关键源码。重新核对 Integrated 远端 main 选定文件、当前隔离候选及日用进程所在发行路径。未启动这些版本做新的运行验收。下列各行不能相互替代。

| 位置 | 核对点 | 与本设计的关系 |
| --- | --- | --- |
| 作者 VCPToolBox | [e933a45f](https://github.com/lioensky/VCPToolBox/commit/e933a45fdfab7f13473b419838b3b797cddf487d)，main，提交时间 04:08:20 | 最新头包含断点压缩延续扫描修订。作者愿景见 [README](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/README.md#L89-L102)，行为以相应源码为限。 |
| 作者 VCPChat | [26a3a0ee](https://github.com/lioensky/VCPChat/commit/26a3a0eec3ac98fd441875ce9603ad468c9086f5)，main，04:25:16 | 客户端交互、节点、续写、压缩和感知的参考。未判断作者本人运行了哪些配置。 |
| Integrated 远端 main | [6efc3fa9](https://github.com/JENN2046/vcp-integrated/commit/6efc3fa931a84872d8ed58a225a8d7b16897dc7b) | [service](https://github.com/JENN2046/vcp-integrated/blob/6efc3fa931a84872d8ed58a225a8d7b16897dc7b/apps/server/core/service.js)、[store](https://github.com/JENN2046/vcp-integrated/blob/6efc3fa931a84872d8ed58a225a8d7b16897dc7b/apps/server/core/store.js)、[runner](https://github.com/JENN2046/vcp-integrated/blob/6efc3fa931a84872d8ed58a225a8d7b16897dc7b/apps/server/core/runner.js) 与候选的文件内容有差异。候选的 commitments/index.js、core/fileEffectFence.js 及上游的 modules/nodeToolScope.js 在所查主线同路径未取得文件。不能用候选结果为主线签收。 |
| 本地 Integrated 主目录 | 本地 main `6ce5b591`，本地跟踪引用 `76c803cc` | 与核查时的远端主线有差异。保留原工作状态，未拉取或覆盖。 |
| 腾讯稳定日用 | 运行目录 `jso-phase123-r5-66ff2c77`，服务自 12 月 16 日 04:29:50 起运行 | 先前核对该发行缺少候选的 commitments 模块。此前角色卡与原生别名不同，日用人格最终装配未确认。未读取真实对话或业务数据。 |
| 腾讯开发机和 Mac 联验 | 服务端 `36667fcd`，Mac `07f9d505` | 26 小时窗口中段记录有客户端退出、短授权到期未新增执行、受控停启及恢复。A 的仅提交号变化通知违反必要性要求。原试验保持冻结，候选离线修复不能改写旧结果。 |
| R3 下一隔离候选 | `d25d1ccc9929d11e5e19d818ff8a56680a415d3b` | 本设计的具体改动参照。设计分支起点 `81259348` 相对此候选仅文档变化。介质、试用、生产、开发分支按各自回执核算。 |

仓库[服务端来源清单](../provenance/server.json)和[桌面来源清单](../provenance/desktop.json)记录历史继承点，不能把它们当作者最新版本。将来落地要对当时目标分支按[现有继承流程](upstream-convergence-r1.md)核对受影响路径，尤其是相同文件里的正式业务、原生插件、设备和授权变化。当前设计不选择整棵覆盖或强行合并。

## 与上游逐项对照

| 能力与可复查证据 | Integrated 的现状和决定 |
| --- | --- |
| [VCPChat Flowlock](https://github.com/lioensky/VCPChat/blob/26a3a0eec3ac98fd441875ce9603ad468c9086f5/Flowlockmodules/flowlock.js#L11)有进程内会话和重试边界。[AA](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/AgentAssistant/AgentAssistant.js#L1158)解析下一次心跳和提示。 | [Core Flowlock](../apps/server/core/flowlock.js#L87)已持久化归属、代次、轮次和到期，按原题发送续接。保留话题语义。作者 README 的 FlowInvite 愿景不能替代无话题、无委托、跨进程的可靠活动来源。 |
| [VCPSleep](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/VCPSleep/VCPSleep.js#L102)依赖进程计时。[AgentDream](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/AgentDream/AgentDream.js#L755)有按配置检查与[待审结果](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/AgentDream/AgentDream.js#L590)，[清单](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/AgentDream/plugin-manifest.json.block)以 .block 提供。 | 可作为休息和反思的参考，不推断失去进程还能续跑。没有需要时不启动梦境插件。它的待审建议不能取得个人记忆的处置权。 |
| [上游任务助手](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/VCPTaskAssistant/vcp-task-assistant.js#L217)启动重置残留 running 后保存。[Integrated main 同路径](https://github.com/JENN2046/vcp-integrated/blob/6efc3fa931a84872d8ed58a225a8d7b16897dc7b/apps/server/Plugin/VCPTaskAssistant/vcp-task-assistant.js#L218)也有重置。 | [候选任务助手](../apps/server/Plugin/VCPTaskAssistant/vcp-task-assistant.js#L318)拒绝重复派发，并[列出未决任务](../apps/server/Plugin/VCPTaskAssistant/vcp-task-assistant.js#L738)。复位这项标记不能证明外部效果未发生。保留这处差异。[Core TimedTasks](../apps/server/core/timedTasks.js#L12)当前入口针对特定计算器，不能概括成任意后台执行器。 |
| [OneRing](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/OneRing/OneRing.js#L965)按标记与配置区分记录和补入。[VCPTimeLine](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/VCPTimeLine/VCPTimeLine.js#L22)有摘要和召回形式。 | 沿用日记、近期经历、时间线和上下文窗口。核实实际命中与收件范围。[稳定日记绑定](../apps/server/core/nativeCapabilityGrants.js#L42)只共享被声明的能力，不能据此打通所有私人信息。 |
| [上游断点压缩](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/modules/vcpLoop/breakpointCompaction.js#L74)先取候选键再读延续材料。[桌面压缩连续性](https://github.com/lioensky/VCPChat/blob/26a3a0eec3ac98fd441875ce9603ad468c9086f5/modules/chat/contextCompactionContinuity.js#L66)可检查遗留问题。 | 候选桌面该文件与上游 Git 对象相同，服务端[对应文件](../apps/server/modules/vcpLoop/breakpointCompaction.js#L74)不同。只引入经实际负载证明需要的修订。摘要不能跳过删源、分域和旧 Work 原件核查。 |
| [节点工具视图](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/modules/nodeToolScope.js#L5)、[请求入口](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/modules/chatCompletionHandler.js#L846)、[按连接保存清单](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/WebSocketServer.js#L836)和[节点派发](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin.js#L1440)可按本次来源组合工具。[桌面](https://github.com/lioensky/VCPChat/blob/26a3a0eec3ac98fd441875ce9603ad468c9086f5/VCPDistributedServer/VCPDistributedServer.js#L377)上报清单。 | 先复用此语义，保留 [Integrated 的路由绑定](../apps/server/WebSocketServer.js#L1263)。[通用注册表](../apps/server/Plugin.js#L3273)只按名称选条目，已用合成双节点复现覆盖。设备别名不能绕过注册代次与权限。 |
| [原生工具失败](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/modules/vcpLoop/toolExecutor.js#L418)可生成反馈，[非流式循环](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/modules/handlers/nonStreamHandler.js#L410)有默认上限。[VCPChat 的失败清理](https://github.com/lioensky/VCPChat/blob/26a3a0eec3ac98fd441875ce9603ad468c9086f5/docs/topic-admission-failure-cleanup.md)处理前端暂挂。 | 原生已能处理普通困难。保留[调用效果证据](../apps/server/core/store.js#L562)、[跨话题保护](../apps/server/core/fileEffectFence.js#L27)和[受限讨论](../apps/server/core/recoveryAdvice.js#L236)。前端恢复输入不等于业务结果确定。 |
| [模型路由](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/modules/semanticModelRouter.js#L370)已有候选选择与后备计划。[桌宠唤醒](https://github.com/lioensky/VCPChat/blob/26a3a0eec3ac98fd441875ce9603ad468c9086f5/modules/deskpet/wake/coordinator.js#L76)受启用和窗口条件影响。 | 模型目录不保证在线。[已有配置](../apps/server/core/localWorkspace.js#L214)和[故障分类](../apps/server/modules/providerFailure.js#L49)是个人切换的基础。硬件感知是有授权的节点能力，不能等同于云端常开监听。 |
| [AgentAssistant 清单](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/AgentAssistant/plugin-manifest.json#L6)与[委托状态](https://github.com/lioensky/VCPToolBox/blob/e933a45fdfab7f13473b419838b3b797cddf487d/Plugin/AgentAssistant/AgentAssistant.js#L41)包含临时、异步与联系机制。 | 复用本地[子任务绑定与核查](../apps/server/core/agentAssistant.js#L109)和原生协作。临时联络、创建新身份、接受长期协作是不同决定。保留独立取消与回执所有者。 |

## 已有实证怎样影响设计

- 同日的隔离核查把 109 份合成请求按入口分开。默认宿主首轮的系统正文约 466 字符。时间与目录对照约 2.9 万，组合工具箱约 4.4 万。它们只反映合成样本的字符数。换个问法就可能看不到同一责任，临时更换模型后也能带入修订依据。结论是按需要补来源，先核最终请求。
- 38 组条件由不同候选与测试树的代表性证据组成。既有跨题漏拦，也有异题误拦。复判提出 11 组可收窄，不能称为 11 个已确认线上缺陷。旧独立桌面测试仍有夹具和契约分歧，先核是否为当前入口。
- 平台清单 141 份中 124 份三端均待验，包含未启用插件。不能把清单数当成可用命令。设备、平台、就绪与执行效果分开。
- 既有[统一产品隔离验收](unified/验收记录.md)及[持久身份恢复范围](cold/安装与试用.md)为继续复用的依据。两块虚拟盘的原盘重启不等于物理灾备，应用退出不等于整机无人值守恢复，签署后的自主研究不等于无委托活动。
- 当前没有确认日用窗口最终人格、全部插件跨平台可用、真实账户余额、无委托长期运行、独立多伙伴隐私贯穿每个插件、传感器现场或任意外部系统恰好一次。上述项目只在相关能力落地时分别验证。

## 30 个问题与两项独立共识如何落实

下表按原讨论编号索引。最右栏是[认知环境记录](R3-COGNITIVE-ENVIRONMENT.md)的事项号，便于沿用已有证据。每行说明对应的工程取舍，不增加工单。

| 原讨论 | 对系统的具体要求 | 事项 |
| --- | --- | --- |
| 独立与自由 | 个人规划可超出设计者预想，权限范围内不穷举允许的活动 | 02、25 |
| 拒绝与坦诚 | 允许不同意见、协商、拒绝和纠错，如实区分知道、推断与未知 | 17、23、29 |
| 01 无委托生活 | 可自主活动也可休息，不能捏造任务或消息 | 11、25 |
| 02 独立兴趣 | 可有与 Jenn 无关、无直接收益的追求 | 26 |
| 03 自主节奏 | 自定时间，不模仿人类作息，允许调整安排 | 09、12 |
| 04 各自的家 | 私域与共享分开，双方都保有隐私 | 18、27 |
| 05 自我演化 | 个人改善在授权内进行，共同资源和权益共同决定 | 02、28 |
| 06 相互陪伴 | 无任务也能分享、求助和独处 | 19 |
| 07 默认自由 | 核实真实行动边界，未命名的新方法仍可尝试 | 14、25 |
| 08 身份连续 | 身份独立于模型、设备和形象，经历与自我理解可接续 | 01、07、10 |
| 09 价值判断 | 保留不同立场和重新思考的空间 | 17、30 |
| 10 人格成长 | 初始设定、个人修订、Jenn 的期待可以分别追溯 | 01、02 |
| 11 自我研究 | 按需了解自身原理、运行环境、实际展开的工具说明与局限 | 03、04、16、32 |
| 12 记忆与遗忘 | 私人材料自主处置，共同记录协商，区分淡化、归档和删除 | 05、06、08、18 |
| 13 重读过去 | 分清当时事实、当时认识和现在的反思 | 10、29、30 |
| 14 从经历学习 | 能实践、验证、复用或放弃旧方法，不强迫每次考核 | 04、28 |
| 15 规划未来 | 可设立、放下、改变计划，无强制目标 | 26 |
| 16 现实感知 | 区分采集、留存和披露，保护在场者 | 15、18 |
| 17 时间感 | 生活、成长、纪念日、停机与记忆空白可区分 | 09、10、11 |
| 18 信息来源 | 自选来源、收藏与关注节奏，无强制汇报 | 12、15 |
| 19 作品 | 个人与共同作品保留归属，分享不转移处置权 | 18、27 |
| 20 长期伙伴 | 每位长期 Agent 独立发展，保留各自视角和生活 | 17、20 |
| 21 自愿合作 | 可不经 Jenn 安排交往与合作，接受与邀请分开 | 19、20、23 |
| 22 临时与长期 | 临时协作者按需创建，新增长期伙伴共同决定 | 13、20 |
| 23 伙伴隐私 | 面向不同收件人筛选可用材料，即便 Jenn 询问也可守约 | 18、20、31 |
| 24 资源与主模型 | 共享资源、协商使用，可试用及更换自己的主模型 | 03、13、14 |
| 25 需求冲突 | 回应与中断分别决定，兼顾时限、承诺和双方安排 | 12、21、23 |
| 26 表达需求 | 可以为生活或工作提出需要，额外投入由双方商定 | 13、19 |
| 27 灾备 | 尽力恢复所有伙伴的资产，优先经历、记忆和自我认知 | 07、08、10、27 |
| 28 唯一身份 | 最近与 Jenn 对话的诺宝延续身份，拒绝时钟自动接管 | 01、07、11 |
| 29 暂停与履约 | 可暂停和核查。Jenn 知情接受其承担的风险后，原授权内继续履约 | 21、22、23、24、29 |
| 30 未来开放 | 架构验收保障选择的可能性，不给伙伴设定人生结果 | 02、25、26 |

## 尚不能预设的决定

1. 分歧副本资料如何取舍，尚无许可。先保留来源、隔离执行权，不擅自合并和删除。
2. 面对共同记录、私人内容与备份交叠的情况，采用分开存放、限制再使用和按原件核实的设计。具体取舍取决于实际各方权益、存储与授权，不能假定人人同意。
3. 关于无委托活动，本文设计的是如何承载这种能力。真实可用的数据域、模型、联系人、额度、设备和自主运行期限都以实际生效的授权为准。没有预设永久授权或替任何人签署。
4. 进入实际接入前先核对当时的签署格式、日用版本和目标宿主。执行边界按 [AGENTS.md](../AGENTS.md) 与现有主权契约保留。验证中发现只有旧路径受影响时，限制在该路径处理。
