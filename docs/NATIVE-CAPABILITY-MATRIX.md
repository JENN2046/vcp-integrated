# NATIVE-PARITY 原生能力恢复矩阵

盘点日期为 2026-12-02（新加坡时间）。[AGENTS.md 第 1–4 节](../AGENTS.md)约束施工，[真实验收矩阵](NATIVE-ACCEPTANCE-MATRIX.md)记录证据及剩余项。

## 运行基线

| 表面 | 实际观测 |
| --- | --- |
| 旧生产 VCPToolBox | 165a126b5b43a743822047801efc2b6d5e436f48，服务 active。101 份清单中 79 份为启用形态。 |
| 正式 Core | ea1403d9af4b11251a57aa0a8c056f620eb42c37，Core 和 HTTPS active。现场确认十份清单启用，AgentAssistant、AnySearch、DailyNoteSearcher、EmojiListGenerator、LightMemo、RAGDiaryPlugin、SciCalculator、SkillBridge、WeatherInfoNow、WeatherReporter。内建路径单独列于下表。 |
| 桌面 | QLL-6 ea1403d，同一日用 Profile 冷开通过，配置权限回读正常。39 份分布式清单中 VCPSuperDice 为启用形态，节点使用须另有证据。jenn-home 对同一版本实测正式历史表情包和 AA。 |
| 正式 PWA | 独立发布 e913d5d 的 43 项 PWA 资产已通过 HTTPS 校验，实体 Android 证实 native-rich-r4 已激活。Core 仍为 ea1403d。实体 Android 的正式话题截图确认表情包与窄屏卡片。 |
| 正式权限与账本 | 23 个完成 Work、46 条消息、4 条设备会话。Kerr v2 授权无冷库授予。外部 JEV 允许列表为空，共享高级规则权威尚未初始化。 |

清单启用形态描述部署配置。真实通过指表中明确的端、场景和资源范围。E 编号对应[真实验收矩阵](NATIVE-ACCEPTANCE-MATRIX.md)。

## 能力、接线和边界

| 能力 | 源码入口、关键依赖与数据权威 | 旧生产 VCP | 正式 Core | 桌面与 PWA | 结论、缺口与权限 |
| --- | --- | --- | --- | --- | --- |
| 表情包目录、注入和历史读取 | [EmojiListGenerator](../apps/server/Plugin/EmojiListGenerator/emoji-list-generator.js)、[原生投影](../apps/server/modules/nativeStickers.js)、messageProcessor。原生 image 是事实源，索引可重建。 | 生成器及 ImageFileServer 清单启用 | 生成器恢复，8 套 652 张；模型按原生变量取得文件名 | QLL-6 冷开读图通过，手机正式截图通过 | 已恢复且真实验收通过。图片绑定话题、消息及索引，保持原图床密钥边界。E01、E02 |
| AA 委派、归档和重启回读 | [AgentAssistant](../apps/server/Plugin/AgentAssistant/AgentAssistant.js)、[归档桥](../apps/server/core/agentAssistant.js)。原生任务身份、状态目录与归档哈希是权威。 | 清单启用 | Kerr v2 绑定，正式 AA 分派与归档通过 | 桌面历史按钮通过，PWA 隔离实体机报告读取通过 | 已恢复且真实验收通过，范围为正式委派及桌面归档。手机正式冷开和历史报告尚待核验。E01、E03、E04 |
| Markdown、表格、代码、公式、SVG、Mermaid 和静态卡片 | [原生编译器](../apps/desktop/modules/renderer/renderTemplateCompiler.js)、[PWA 投影](../apps/mobile/src/nativeRichContent.js)。正文由 Core 持有，客户端负责展示。 | 原生格式与渲染指引 | 结构化消息和端别指引 | 桌面走原生渲染，PWA 共享编译器、静态投影和 CSP | 部分继承。正式窄屏卡片通过，全格式手机覆盖待补。E02、E04 |
| 复制、报告按钮、媒体预览与播放 | [原生内容增强](../apps/desktop/modules/renderer/contentProcessor.js)、[媒体生命周期](../apps/desktop/modules/renderer/mediaLifecycle.js)。交互状态归客户端。 | 原生宿主消息与工具 | 保留内容和归档接口 | 桌面有复制、媒体、副屏及报告入口；PWA 复制为本轮候选 | 部分继承。纯本地交互使用已有客户端方法，聊天发送走正式 Work。E01、E11 |
| Widget、交互 HTML、Canvas、实时引用 | [隔离 HTML](../apps/desktop/modules/renderer/isolatedHtmlFrame.js)、[资源桥](../apps/server/core/desktopContext.js)。各节点持有作品与文件。 | 桌面原生宿主 | 已有身份和资源桥，正式节点可用性须实测 | 桌面保留原生入口，PWA 使用静态预览或来源提示 | 因真实风险需要独立准入。脚本、文件读取、桌面操作保持原边界。E08 |
| Agent、话题创建和配置 | [配置入口](../apps/server/core/localWorkspace.js)、[设备角色](../apps/server/core/pairDevice.js)。正式 Owner/Topic 及原生人格分别归其权威。 | VChat 原生本地配置 | 管理桌面具备 config，手机建 Agent 独立授权 | QLL-6 配置及阶段 D 建题通过，更多操作需实测 | 部分继承。保留 create-agent、配置版本和删除墓碑。E03、E05 |
| 发送、终态、跨端接续和恢复 | [Work API](../apps/server/core/service.js)、[原生执行](../apps/server/core/runner.js)、[桌面客户端](../apps/desktop/modules/services/nativeSync/coreSingleClient.js)。正式事实归账本。 | 原生工具循环与桌面 History | Work、SSE、幂等、取消和结算 | 已有手机追问同题与桌面回读，复杂重连与 Steering 以候选测试为主 | 已恢复且真实验收通过，范围见 E03。隔夜重连与真实连续日用独立验收。E06 |
| 编辑、删除、重新生成和消息引用 | [消息路由](../apps/server/core/service.js)、[桌面会话操作](../apps/desktop/modules/chatManager.js)。账本和墓碑由 Core 持有。 | 桌面原生入口 | 编辑、删除、redo API 已存在 | 桌面有入口，PWA 缺同等历史消息操作菜单 | 缺少客户端入口。现有编辑、删除接受有 execute 权限的设备并校验消息版本；群聊 redo 当前为桌面专用。PWA 投影脱敏正文，编辑富消息前需核对原始内容的可编辑边界。E08 |
| 分支、历史搜索和附件 | [桌面话题管理](../apps/desktop/modules/topicListManager.js)、[原生附件接口](../apps/server/Plugin/NativeSync/mobile/attachmentRoutes.js)。CDS/Tantivy 可重建，附件绑定归账本。 | 原生 History、CDS 和附件 | 正式历史、增量索引和对象授权具备源码 | 桌面保留原生路径；PWA 有话题搜索、附件，缺完整分支及消息搜索 | 部分继承。按工作空间、话题和附件所有权验证。E06、E08 |
| 长会话压缩与回读 | [Core API](../apps/server/core/service.js)、[桌面原生压缩](../apps/desktop/modules/chat/contextCompactionService.js)。原消息和压缩快照分别可回读。 | 桌面原生压缩 | 具备压缩、回读和取消候选 | 桌面入口与跨端回归证据已归档，正式长会话场景待补 | 部分继承。验证时保留原消息及同步游标。E06、E08 |
| RAG、LightMemo、原生日记检索与 Vexus 冷库 | [RAG 插件](../apps/server/Plugin/RAGDiaryPlugin/RAGDiaryPlugin.js)、[LightMemo](../apps/server/Plugin/LightMemo/LightMemo.js)、[权限](../apps/server/core/nativeCapabilityGrants.js)。日记及热、冷代际属原生。 | 三项清单启用 | Kerr 的知识召回、冷库前置拒绝已有正式证据 | 两端读正式结果，范围随执行主体 | 部分继承。读路径已验，独立 Kerr 语料缺失，记忆前处理与管理需分开验收。E03、E07 |
| OneRing、ContextFoldingV2、MemoryThinkingTray、VCPTimeLine | [原生前处理](../apps/server/modules/chatCompletionHandler.js)、[配置恢复](core-native-config-restoration-r1.md)。各域分别持有状态和后置结算。 | 所列清单启用 | 所列清单未启用 | 共享历史已可见，原生认知链需真实复验 | 已实现但未启用。复用前处理、作用域和提交后结算。E07、E08 |
| 日记管理、语义分组与思维簇 | [日记 API](../apps/server/routes/dailyNotesRoutes.js)、[RAG 管理](../apps/server/routes/admin/rag.js)。原生目录与配置持有写入事实。 | 相应管理插件清单启用 | 原生路由已存在，管理插件未全部启用 | 管理入口与会话展示分域 | 部分继承。核对管理员角色、受控写入、索引收敛及回读。E07 |
| 人格、提示词与 Agent 状态 | [AgentManager](../apps/server/modules/agentManager.js)、[人格生命周期](native-persona-lifecycle-r1.md)、执行快照。 | 原生 Agent、OpenHerPersona | Kerr 别名真实绑定，OpenHerPersona 清单未启用 | 配置桌面可绑定；原生编辑和多端状态需复验 | 部分继承。人格文本不构成执行或资源身份。E03、E05 |
| 群聊、JEV、规则与牌局 | [规则权威](../apps/server/core/tavernAuthoring.js)、[原生 Tavern](../apps/server/Plugin/VCPTavern)。本地领域状态与正式规则修订分域。 | Tavern 清单启用 | 正式规则尚未初始化，外部 JEV 允许列表为空 | 桌面原生规则候选，PWA 显示适用房间及邀请 | 部分继承。验证单文档规则、群聊顺序和真实外发权限。E08 |
| 日用计算、搜索、天气、记录和简报 | [PluginManager](../apps/server/Plugin.js)、[普通工具回执](evidence/ordinary-tools/desktop/receipt.json)。Provider 和工具记录归原域。 | 代表清单启用 | 普通工具通用接线存在，多数代表插件未启用 | 原生工具结果可展示，设备和 Provider 需实测 | 已实现但未启用。先验受控代表流程，外部请求沿用现有审批。E08、E09 |
| 摄影业务、图像生成及处理 | [原生多模态](../apps/server/modules/chatCompletionHandler.js)、[插件和恢复配置](core-native-config-restoration-r1.md)。订单等业务事实归原业务系统。 | JennShootingOperations、ImageProcessor 和生成工具清单启用 | 对应代表插件未启用，当前 Core 清单无 JennShootingOperations | Windows 节点和附件可承接入口，真实摄影业务待验 | 部分继承。先核真实业务的只读接口；订单、收费、发布另核权限。E09、E10 |
| Archery、定时和异步回调 | [执行期围栏](../apps/server/modules/requestExecutionContext.js)、[原生回调](../apps/server/modules/asyncResultStore.js)。父 Work 和原生任务独立。 | 多个异步与定时清单启用 | 通用接线及候选证据存在，正式各入口待核 | 具备任务状态与部分结果读取 | 因真实风险需要独立准入。实测受理、结果、取消和不确定状态的恢复。E08、E09 |
| 高敏审批和分布式本机操作 | [票据](../apps/server/core/wsTickets.js)、[可信人类身份](../apps/server/modules/trustedClientImplementationProfile.js)、[普通权限回归](../tests/collaboration/ordinary-tool-boundary.test.cjs)。 | 原生审批及节点权限 | 正式会话与可信人类授权分离 | QLL-6 设备已核验，本机工具按节点和实际权限运行 | 因真实风险需要独立准入。原生审批、派发围栏和独立授权均保留。E05、E08 |
| 旧 NativeSync、移动镜像与旧图床 | [现行架构](ARCHITECTURE.md)、[正式入口](../apps/server/core/remoteAccess.js)。正式会话权威为 Core。 | 原生独立服务继续运行 | 已迁移会话走设备绑定、SSE、原生 Work 和按消息读图 | 桌面与 PWA 接续同一正式话题 | 已被现有机制替代，范围为已迁移的会话与读图。旧公网实际使用者和替代覆盖待核。E01、E03、E09 |

## 三条主线的当前合并候选

| 主线 | 本批接线与实际验证 | 发布前仍缺的能力与依赖 |
| --- | --- | --- |
| PWA 渲染与交互 | 复用桌面的按钮消息格式、高亮库和工具结果编译器。明确的 data-send 动作进入现有草稿，再由用户通过原发送流程确认；现有草稿保留。HTML 围栏在静态投影中预览。模型形式的音视频只提供用户主动打开的链接。流式段复用原生编译器和节流更新，用户已上翻时保留滚动位置。工具结果按展开动作走安全投影。候选 Worker 为 native-rich-r4。 | 交互图表依赖 Electron ChartController 的按图表身份签发的快照入口，PWA 尚无对应的资源读取授权。媒体内联播放仍缺现有附件 MIME 中的音视频及可验证来源。任意模型脚本继续受原隔离限制。实体 Android 已在隔离候选验证编辑、重开读回、AA 归档，独立桌面认证路径读回同一修订。正式地址 r4 已激活，正式手机会话本次未认证。E12、E15 |
| 原生记忆与日用工具 | OneRing 状态和管理员配置统一解析到其原生目录，时间线配置、汇总及自动同步状态用同一个原生目录。两条时间线声明入口共用已冻结人格；OneRing 读写按本轮绑定校验。DailyNoteManager 的 list 复用已有日记读权限，隔离实测越权和指向外部日记的链接拒绝。OneRing 实测原生预处理和独立库重开回读。 | 旧端四份 OneRing 库和四份 memo 仍由旧端负责。正式接通需选择权威来源，并核对时间线定时配置、原生日记写入及整理移档的结算。现有读取授予不延伸为写入。SciCalculator 的独立 Python 依赖已安装到正式主机，Core 服务账户已通过原生计算入口的固定输入探针。正式工具启用前仍需核对符号表达式及统一审批。进程和工具清单保持原现役状态。E13 |
| 跨端普通聊天 | PWA 用现有 execute、请求 ID 和 revision 入口编辑或删除普通用户正文。遇上桌面先修改，候选回读并提示用户重新核对；删除需单独确认。编辑及删除回归均未触发模型。富消息投影、流程控制消息与原生资源引用保留原入口。 | 群聊 redo 的现有路由限桌面，补手机需核对并复用原 Work 分派合同；富消息编辑需先解决安全投影与原始编辑内容的差异。实体设备间的真实编辑收敛尚未验收。E12 |

本批三条线均有独立提交和回归。成熟客户端修复已独立发布到正式 PWA。e913d5d 的服务端候选仍未启用，Core 继续运行 ea1403d。正式记忆及日用工具的剩余项按各自生命周期和权限实证推进。

### 正式日用插件回执

SciCalculator 已在正式 Core 通过现有 PluginManager 装载。独立运行器使用已验收的科学计算依赖，限制计算进程的内存与 CPU 时间，符号字符串走数学语法解析。正式 Work ecf0345a…41da 的工具账本记录 returned，原生结果与回复均含 323。第一次验收 9514763c…494e 输出了 seed:tool_call 正文，未派发工具。E18

AnySearch 的正式搜索 Work 7bc5f781…dbf6 返回 SQLite 官方来源，正式网页提取 Work 9de8c43c…4747 返回 SQLite 官方备份文档正文。首次启动缺少 Node 命令，原 Work 8ef5e86a…9723 已经从桌面人工核对入口解除暂停，调用证据仍为 unknown。原生 UrlFetch 的浏览器模式仍缺受托管的浏览器运行时。E19、E22、E24

WeatherReporter 与 WeatherInfoNow 已正式热装载，生产原生目录出现启用后的新 UAPI 观测。原生 Kerr 人格引用了实时短报。正式模型回复的天气描述与温度匹配生产缓存。管理页路径仍待实测。E20、E25

SkillBridge 已在正式宿主热装载，复用现有 11 份技能文件。PluginManager 对清单变化作出响应，刷新了权限为 0600 的持久索引。目录使用相对路径，技能使用继续沿用现有执行授权。现有动态折叠在正式 Work 展开了 PDF 技能，模型使用了实际重排分支；相关脚本或文件处理权限独立验收。E23、E25

旧 OneRing 保持唯一写入权威。实际切换顺序为核对旧服务调用者及状态代际，安排停止旧 OneRing 的写入边界，核对 SQLite 及配套 memo，建立一致性备份并修订新旧入口，离线验证回读后才启动新实例。回退先停止新写入，再以当前已确认状态核对兼容性，避免用旧快照覆盖新确认记录。在线演练已完成四份 SQLite 的一致备份和完整性检查、四份 memo 的 JSON 和字节校验。旧生产继续写入，最终交接仍需停写后重新生成一致性快照。E16、E21

### 原生记忆维护窗口

旧主服务和旧管理服务保留入口。现有访问日志无法唯一识别相关调用方，窗口前协调仍在使用旧入口的客户端或自动化，并记录替代入口或约定的短时中断。旧端和正式 Core 分别核对进行中的模型请求、Work、AA 与未结算调用。E26

1. 在窗口内冻结旧主服务与管理服务发起的记忆写入以及正式入口的新执行，等已有结算完成。正常停止旧进程和相关写入任务，核对 OneRing 数据库、WAL、SHM、memo 和时间线状态均无写入句柄。保留原清单和配置，以便恢复。
2. 停写后重新生成四份 SQLite 一致备份及四份 memo，并备份旧时间线摘要、配置和已存在的进度文件。校验 SQLite 完整性、JSON 和校验和。时间线正式配置与旧端相同，旧端有摘要、无自动同步进度。采用正式独立状态目录，迁移旧摘要，保持已观测的自动同步设置。
3. 在受控入口用生产基线和已核验增量启动 Core，沿用现有正式日记、RAG 向量及权限。六份同路径异内容的日记和一份仅旧端存在的日记保留来源证据。日记管理读和联想沿用正式读取授予。创建、更新和整理归档须符合现有写入权限与高敏审批。
4. 确认旧 OneRing 和旧时间线写入已停用并验证无句柄后，恢复旧入口其他服务。核对 Kerr 的原生触发声明及托盘来源，使用正式绑定用户验证已有 OneRing 数据可读、一次授权的新轮只在正式代际落盘、时间线展开、上下文折叠、记忆托盘、日记读取与拒绝越权。没有正式权限的日记写入保留待验。
5. 开放写入前失败，停止已启动的候选写入方并恢复旧入口和配置。新代际产生正式状态后，保留当前正式数据，先判断向前修复或以当前状态受控迁回的可行性。E26、E27

## 施工顺序

1. 表情包和 AA/PWA 已同窗发布。补验正式手机冷开和历史报告读取。
2. 审查共享编译器与各端交互。先验 PWA 代码复制候选，再逐项核验正式富渲染和桌面原生交互。
3. 用既有 API 补跨端普通消息菜单，先在候选中核对版本、删除墓碑和 redo 分派。
4. 隔离核验原生前处理和日记管理，厘清原生状态归属；逐条验证人格、Agent 状态和真实写入。
5. 日用工具及摄影先核真实只读路径、宿主配置和业务对象，再扩展工作流。
6. 独立副作用、后台结算和高敏动作沿原生通用契约做专项验收。

Core 首周结构冻结。候选单独提交、各自留验收回执；已有真实证据且通过复核的批次再进入合并维护窗口。

## 插件清单附录

对照集合包含 137 个目录名。默认部署状态来自生产清单，执行结果以 E 编号所列的证据为准。旧端源码根为 /opt/AGENTS_OS_Workspace/runtime/VCPToolBox/Plugin，Core 相对路径为 apps/server/Plugin，Windows 相对路径为 apps/desktop/VCPDistributedServer/Plugin。每项源码入口为表中同名目录的 plugin-manifest.json、.block 或 .example 所声明的入口。缺少真实执行证据的项目列为待验证。

| 目录 | 旧 VCP | Core | QLL-6 | 分类 | 依赖、权威与权限核验 | 证据 |
| --- | --- | --- | --- | --- | --- | --- |
| AgentAssistant | 启用形态／hybridservice/direct | 启用形态／hybridservice/direct | — | 已恢复且真实验收通过 | 原生 AA 独立任务归档与 Core Work 绑定；验收范围见正文 | E03 |
| AgentDream | 停用形态／hybridservice/direct | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| AgentMessage | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| AgnesGen | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| AgnesVideoGen | 启用形态／asynchronous/nodejs/stdio | 停用形态／asynchronous/nodejs/stdio | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| AICodeWorker | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| AnimeFinder | 停用形态／synchronous/nodejs/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| AnySearch | 启用形态／synchronous/nodejs/stdio | 启用／synchronous/nodejs/stdio | 桌面正式 Work 已验收 | 已恢复且真实验收通过 | AnySearch Provider 的公开搜索和网页文本提取，经现有工具审批及 Work 账本核验。 | E19、E22 |
| ArtistMatcher | 启用形态／synchronous/python/stdio | 停用形态／synchronous/python/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| ArxivDailyPapers | 停用形态／static/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| BilibiliFetch | 启用形态／synchronous/python/stdio | 停用形态／synchronous/python/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| BladeGame | — | — | 停用形态／hybridservice/nodejs/direct | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| BrowserSearch | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| CapturePreprocessor | 启用形态／messagePreprocessor/nodejs/direct | 停用形态／messagePreprocessor/nodejs/direct | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| ChannelHub | 停用形态／service/nodejs/direct | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| ChartController | — | — | 停用形态／hybridservice/nodejs/direct | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| ChatRoomViewer | — | — | 停用形态／static/stdio | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| ChatTencentcos | — | — | 停用形态／synchronous/python/stdio | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| ChromeBridge | 启用形态／hybridservice/direct | 停用形态／hybridservice/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| CodeSearcher | 启用形态／synchronous/nodejs/stdio | — | 停用形态／synchronous/nodejs/stdio | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| ComfyUIGen | 停用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| ContextFoldingV2 | 启用形态／messagePreprocessor/direct | 停用形态／messagePreprocessor/direct | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| CrossRefDailyPapers | 停用形态／static/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| DailyHot | 停用形态／static/nodejs/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| DailyNote | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| DailyNoteManager | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| DailyNotePanel | 停用形态／service/direct | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| DailyNoteSearcher | 启用形态／hybridservice/direct | 启用形态／hybridservice/direct | — | 部分继承 | 原生记忆代际与独立状态；日记权限按执行主体 | E03、E07 |
| DeedPage | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| DeepMemo | — | — | 停用形态／hybridservice/nodejs/direct | 部分继承 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| DeepWikiVCP | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| DesktopRemote | — | — | 停用形态／synchronous/stdio | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| DigitalOracle | 启用形态／synchronous/python/stdio | 停用形态／synchronous/python/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| DistImageServer | — | — | 停用形态／service/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| DMXDoubaoGen | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| DoubaoGen | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| DynamicToolBridge | 启用形态／synchronous/stdio | 停用形态／synchronous/stdio | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| EmojiListGenerator | 启用形态／static/nodejs/stdio | 启用形态／static/nodejs/stdio | — | 已恢复且真实验收通过 | 原生 image 与生成索引；按消息授权读取 | E01、E02 |
| FileListGenerator | 停用形态／static/command/stdio | 停用形态／static/command/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| FileOperator | 启用形态／synchronous/stdio | 停用形态／synchronous/stdio | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| FileTreeGenerator | 停用形态／static/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| FlashDeepSearch | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| FluxGen | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| ForgeTax | — | — | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| GameController | — | — | 停用形态／hybridservice/nodejs/direct | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| GeminiImageGen | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| GPTImageGen | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| ImageFileServer | 启用形态／service/nodejs/direct | 停用形态／service/nodejs/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| ImageProcessor | 启用形态／messagePreprocessor/nodejs/direct | 停用形态／messagePreprocessor/nodejs/direct | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| JennShootingOperations | 启用形态／synchronous/nodejs/stdio | — | — | 部分继承 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| LightMemo | 启用形态／hybridservice/direct | 启用形态／hybridservice/direct | — | 部分继承 | 原生记忆代际与独立状态；日记权限按执行主体 | E03、E07 |
| LinuxLogMonitor | 停用形态／hybridservice/nodejs/direct | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| LinuxLogMonitorServer | 停用形态／service/nodejs/direct | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| LinuxShellExecutor | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| LoomController | — | — | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| MacPowerShell | — | — | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| MagiAgent | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| MediaRenderer | 启用形态／hybridservice/direct | 停用形态／hybridservice/direct | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| MediaShot | — | — | 停用形态／synchronous/python/stdio | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| MemoryThinkingTray | 启用形态／messagePreprocessor/nodejs/direct | 停用形态／messagePreprocessor/nodejs/direct | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| MimoDubbing | 启用形态／asynchronous/nodejs/stdio | 停用形态／asynchronous/nodejs/stdio | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| MusicController | — | — | 停用形态／synchronous/stdio | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| NanoBananaGen2 | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| NativeSync | 启用形态／service/nodejs/direct | — | — | 已被现有机制替代 | 保留旧数据证据；正式会话走 Core、配对与 SSE | E03、E09 |
| NCBIDatasets | 停用形态／synchronous/nodejs/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| OldPowerShellExecutor | — | — | 停用形态／synchronous/nodejs/stdio | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| OneRing | 启用形态／messagePreprocessor/nodejs/direct | 停用形态／messagePreprocessor/nodejs/direct | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| OpenHerPersona | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| PaperReader | 停用形态／synchronous/executable/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| ParallelSearch | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| PlaceholderExplorer | 启用形态／static/nodejs/stdio | 停用形态／static/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| PlaceholderExplorerCommand | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| PluginManager | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| PluginSourceViewer | 启用形态／synchronous/nodejs/stdio | — | 停用形态／synchronous/nodejs/stdio | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| PowerShellExecutor | 停用形态／synchronous/nodejs/stdio | — | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| ProjectForge | — | — | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| PromptSponsor | — | — | 停用形态／hybridservice/direct | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| PTYShellExecutor | — | — | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| QwenImageGen | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| RAGDiaryPlugin | 启用形态／hybridservice/direct | 启用形态／hybridservice/direct | — | 部分继承 | 原生记忆代际与独立状态；日记权限按执行主体 | E03、E07 |
| RiverTestPlugin | 停用形态／synchronous/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| ScheduleBriefing | 启用形态／static/nodejs/stdio | 停用形态／static/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| ScheduleManager | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| SciCalculator | 启用形态／synchronous/python/stdio | 启用／synchronous/python/stdio | 桌面正式 Work 已验收 | 已恢复且真实验收通过 | 正式服务账户运行独立科学计算环境，原生结果入 Work 账本。 | E18 |
| ScreenPilot | — | — | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| ScriptoriumCollaborator | — | — | 停用形态／hybridservice/nodejs/direct | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| SemanticGroupEditor | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| SkillBridge | 启用形态／static/nodejs/process_stdio | 启用／static/nodejs/process_stdio | — | 部分继承 | 原生宿主已刷新 11 项持久索引，已验证正式模型使用技能指导，未实测文件处理。 | E23、E25 |
| SnowBridge | 停用形态／hybridservice/direct | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| SpecStreamSearch | — | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| SSHManagerService | 启用形态／service/nodejs/direct | 停用形态／service/nodejs/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| TableLampRemote | — | — | 停用形态／synchronous/python/stdio | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| TarotDivination | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| TavernSRPG | — | — | 停用形态／hybridservice/nodejs/direct | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| TavilySearch | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| ThoughtClusterManager | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| TimedTaskQuery | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| ToolCallRecordQuery | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| TopicMemo | — | — | 停用形态／hybridservice/nodejs/direct | 部分继承 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| TopicSponsor | — | — | 停用形态／hybridservice/direct | 部分继承 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| UrlFetch | 启用形态／synchronous/nodejs/stdio | 停用／hybridservice/nodejs/direct | — | 已实现但未启用 | 浏览器模式需要受托管的浏览器运行时。 | E22 |
| UserAuth | 启用形态／static | 停用形态／static | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VAbility | — | — | 停用形态／synchronous/stdio | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| VChatAutoTTS | — | — | 停用形态／renderer | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| VChatDynamicWallpaper | — | — | 停用形态／renderer | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| vcp-onebot-adapter | 停用形态／service/nodejs/direct | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| VCPAlarm | — | — | 停用形态／synchronous/python/stdio | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VCPBridgeServer | 启用形态／service/direct | 停用形态／service/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VCPClawMail | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VCPEverything | 停用形态／synchronous/stdio | — | 停用形态／synchronous/stdio | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| VCPForum | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VCPForumLister | 启用形态／static/nodejs/stdio | 停用形态／static/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| VCPForumOnline | 停用形态／synchronous/nodejs/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| VCPForumOnlinePatrol | 停用形态／static/nodejs/stdio | — | — | 部分继承 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| VCPLog | 启用形态／service/direct | 停用形态／service/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VCPMobileSync | — | — | 停用形态／service/direct | 已被现有机制替代 | 保留旧数据证据；正式会话走 Core、配对与 SSE | E03、E09 |
| VCPQQBotServer | 启用形态／hybridservice/nodejs/direct | — | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VCPSleep | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| VCPSuperDice | — | — | 启用形态／synchronous/stdio | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| VCPTaskAssistant | 启用形态／hybridservice/direct | 停用形态／hybridservice/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VCPTavern | 启用形态／hybridservice/direct | 停用形态／hybridservice/direct | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| VCPTimeLine | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 已实现但未启用 | 依赖原生日记、状态与前处理配置；身份与落盘范围待证 | E07、E09 |
| VCPToolBridge | 启用形态／hybridservice/direct | 停用形态／hybridservice/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VCPWEWallpaper | — | — | 停用形态／service/nodejs/direct | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| VCPWEWallpaperUI | — | — | 停用形态／renderer | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| VideoGenerator | 启用形态／asynchronous/stdio | 停用形态／asynchronous/stdio | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VirusTotalAnalyzer | — | — | 停用形态／asynchronous/python/stdio | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| VSearch | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| VTrade | 启用形态／hybridservice/nodejs/direct | 停用形态／hybridservice/nodejs/direct | — | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| WaitingForUrReply | — | — | 停用形态／synchronous/python/stdio | 部分继承 | 依赖原生桌面节点，按配对、插件注册和资源授权确认 | E09 |
| WarpedFieldAtlas | — | 停用形态／service/nodejs/direct | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| WeatherInfoNow | 启用形态／static/nodejs/stdio | 启用／static/nodejs/stdio | — | 部分继承 | 正式模型已使用共享缓存生成天气短报。 | E20、E25 |
| WeatherReporter | 启用形态／static/nodejs/stdio | 启用／static/nodejs/stdio | — | 部分继承 | 正式 UAPI 观测刷新持久缓存，短报经正式模型验证。 | E20、E25 |
| WindowSensor | — | — | 停用形态／static/executable | 因真实风险需要独立准入 | 原生领域或设备；先核账户、作用域、回执和副作用 | E09 |
| YouSearch | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 依赖该插件清单及原生宿主配置；具体 Provider、数据归属和成功回执待核 | E09 |
| ZImageGen2 | 停用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
| ZImageTurboGen | 启用形态／synchronous/nodejs/stdio | 停用形态／synchronous/nodejs/stdio | — | 已实现但未启用 | 业务系统或媒体 Provider 持有对象；核本机、数据出境与费用范围 | E09、E10 |
