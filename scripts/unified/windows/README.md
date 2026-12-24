# QLL-6 本机体验

双击 Windows 桌面「诺宝 R3 本机版」。选择「诺宝 · R3 持久」下的「主要对话」即可聊天。普通聊天不依赖自主活动签署。第一次使用自主活动时，在「长期责任」里由本人登记或查看签署身份，核对本机指纹，再选择自主时段和首次活动时间。没有签署时不会代为启动自主任务。

这是 Windows x64 独立体验目录。桌面与后台运行在 QLL-6，使用桌面凭据.evn 指定的 HTTPS 推理服务。该文件为两行，第一行是服务根地址或 /v1，第二行是令牌。仅本机启动器在运行时读取，不写入源码或分发给 Core。聊天、向量化和选用的资料会发送至配置的模型服务。请只使用合成或获准的公开内容。

- 启动入口位于 D:\Nobao-R3\src\scripts\unified\windows\open.vbs。后台通过 127.0.0.1:21936 接入，21937 为本地服务，21940 用于避免重复启动。
- 体验档案保存在 D:\Nobao-R3\state，工程在 state\workspace，日记在 state\host\diary。独立签署锚点位于 %LOCALAPPDATA%\Nobao-R3-Anchor。请保留两处原始状态，遇到身份错误不要重新配对或删库。
- 启动器依赖本机 Node 24、Git for Windows 的 OpenSSL、Electron 44.9.3 和配套依赖。Windows 专用目录依赖 koffi 2.14.1 调用系统 ACL 和写穿重命名。桌面在源码模式下启动，未发布安装包。
- 开发复验须先按[长期迭代方案](../../../docs/unified/Windows长期迭代.md)准备独立源码和测试目录。现有启动器的探针与体验版共用程序目录，不可在使用中的安装目录直接运行。独立候选中使用 `node src\scripts\unified\windows\start.cjs --probe`，会发送合成聊天与向量请求并使用模型额度。

Windows 版不具备 Linux 的 bwrap 文件系统隔离和工程测试沙箱。未启用分布式桌面服务，未接入 Linux 专有的代码实验执行能力。不要在这个体验环境中运行不可信代码。日用 VCP 和本机体验目录互相独立。

## 本机后台

直接点击「后台管理」。首次使用时，在本机原生确认框核对 Core 地址、工作区、设备和存储标识，选择「登记 Owner 并打开后台」。取消不会更改权限。已登记长期责任签署身份的设备也需要独立确认一次。以后用同一有效配对打开后台，无需再次登记或输入管理员密码。

本机启动器提供本地 Node 和 Core 目录。桌面主进程通过原有设备管理命令把 Owner 授权记在这个 Core 的配对设备上。普通配对、配置权限和长期责任签署均不自动授予 Owner。长期责任继续使用原签署身份，撤销签署不撤销后台权限。需要单独撤销 Owner 时，在当前 Core 的设备管理环境使用 `node apps/server/core/pairDevice.js owner <设备ID> off <工作区> <存储ID>`，需指定该实例的 VCP_CORE_DATA_DIR 和 VCP_CORE_REMOTE_ORIGIN。旧会话在下次请求时失效。撤销配对也会使其失效。

点击后台入口时，桌面主进程通过当前 Core 的本机 HTTPS 连接换取最长十分钟的独立会话。过期后重新打开入口。页面使用 AdminPanel-Vue 的构建产物和原后台查询接口，左侧悬停或点击展开启动台。登记 Owner 的设备可在当前 Core 使用原生后台管理接口，包括配置、角色、记忆、插件、任务和重启。原生操作确认、可信人类授权与主机保险库边界继续生效。依赖插件、数据源或独立运行服务的页面仍需相应服务可用。

更新界面时，在 apps/server/AdminPanel-Vue 按锁文件安装开发依赖并执行 npm run build，随程序更新该目录下的 dist。验证用合成身份，执行桌面 paired-admin-menu 和 tests/native/core-r3-admin-* 测试。本机登记测试需要临时目录和独立卷的私有 R3_TEST_ANCHOR_ROOT，不得使用实际签署目录。

## 诺宝的本机环境感知

使用本机配对设备发起诺宝个人对话时，Core 在本轮系统提示里补充日期、时间、当前话题的交流间隔和本轮登记的原生能力。该信息供模型选择工具，不改变审批、文件范围、记忆归属或执行权限。时间从当前请求已选中的话题记录计算，首轮或没有有效时间时留空。无需改已有角色正文或重新登记 Owner。

ChatRoomViewer 是静态插件。启用后沿原分布式通道推送，桌面默认限制最短执行间隔 10 秒，首次推送延迟 2 秒，此后每 30 秒推送。Core 只选取同设备、同工作区和同存储的有效连接，丢弃超过 90 秒的样本。关闭桌面或插件时，时间、话题和 Core 原生工具仍可独立判断。Windows 独立实例从启动器指定的个人资料目录读取主题与必要开关，绝不回退到其他安装的资料目录。

| 原生入口 | 当前来源和范围 |
|---|---|
| VCPChatStatus、VCPChatTheme | 桌面平台、架构、本机设置开关和主题模式。样本时间用 UTC，主题仅反映已保存设置 |
| VCPChatSessionWatcher、VCPChatSessionTimeElapsed | 本轮个人话题消息数量和时间间隔。无需扫描磁盘历史 |
| VCPChatAgent | 当前主体标识。其他主体的私有配置不进入提示 |
| VCPChatGroupSessionWatcher | 群聊继续使用原群聊提示中按当前群构造的观察信息 |
| VCPChatModeBubbleTip | 原生样式说明，按占位符使用 |
| 工具与工作区 | 按原生插件说明、运行可用性和当前工作绑定核对。工程操作仍走已有 ProjectForge。桌面同名工具不会覆盖 Core 本地工具 |
| 记忆与协作 | 通过原生权限判断个人日记、TopicMemo、DeepMemo 等入口。OneRing 和 RAGDiaryPlugin 的加载状态不代表每轮都发生召回。AgentAssistant 沿用既有联系权限 |
| 自主时段 | 仅原生个人授权的活动可取得发起授权设备的当前样本，仍使用活动已有的 describeCoreTools 结果。不会将普通聊天的工具清单或聊天正文带入自主时段 |

复验使用 tests/native/core-client-environment.test.cjs 和 core-private-activity.test.cjs。模型端由本地合成服务接收最终请求。验证时不复制真实设置、历史或凭据。QLL-6 此次备份与独立测试目录为 D:\Nobao-R3\updates\client-viewer，供首次使用后核查。工作树的临时测试输出位于本机缓存 r3pad.OnigKoD5，首次真实体验复核后再判断保留范围。

## 工具调用与查询纠错

诺宝的本机对话按本轮已绑定工具读取原生调用说明。结构化参数的必填项用星号标注。旧清单仅有示例时，提取第一组示例的字段名作为参考。自主时段继续沿用原生作用域目录。

TopicMemo 在已核实主体的个人话题可省略 maid。用 ListTopics 获取可读话题 ID，query 可以筛选标题。OutlineTopic、GetTopicContent 需要 topic_id，SearchTopic 还需要 query。DeepMemo 用 keyword 搜索。显式指定其他主体仍按已有授权和话题权限校验。

Core 对记忆查询校验错误和已核实的执行前拒绝记录错误回执，模型可以在同轮修正参数或解释限制。插件自行抛出的同名错误、未确认的执行和部分写入仍保留保护。修复不追溯更改已暂停的旧请求。第一次使用前的程序备份和隔离验证目录位于 D:\Nobao-R3\updates\memory-query，可在真实体验后复核。回退时只恢复对应程序文件，不回滚工作账本、用户数据或权限。

## 未获回答的个人问题

系统状态提醒使用原生系统消息样式，不提供重新生成入口。此前缓存的会话首次在线打开时从 Core 重新读取投影。原问题后面只有对应任务提醒时，可在原发起桌面右键问题，选择「重新回答」。待核对的任务仍须先在任务状态处理。解除暂停后重新回答仅使用原问题文字，不调用工具，不删除问题、提醒或原执行证据。

更换重新回复目标时，只有 Core 明确结清原请求才会继续提交已确认的新目标。原请求已接纳时恢复原任务，回执不明时保留本机草稿。验证覆盖桌面菜单、任务归属、并发编辑和丢失回执。QLL-6 程序备份及合成验证位于 D:\Nobao-R3\updates\reply-notice，首次真实交互后复核。开发临时目录 r3pad.OnigKoD5 保留本批测试记录与合成样本。

## Jenn-home 独立复验（2026-12-20）

开发与原生能力验证可直接在 Jenn-home 运行。此次使用独立临时目录、合成日记、临时配对和本地模型响应，未连接 QLL-6，未读写日用资料。Windows 目标机只需在后续更新时核实实际界面和在线回答。

- TopicMemo 用 Core 存储的创建时间和消息时间，输出带 Z 的 UTC 时间。没有可靠来源时保留未知。当前话题的 lastAt、lastUserAt 和 lastAssistantAt 区分交流双方，排除本轮、任务提醒及压缩快照。
- 本机桌面通过原静态通道提供主题设置和 Electron 实际亮暗状态。禁用或缺失 ChatRoomViewer 时不生成主题信息。
- VCPTaskAssistant 提供后台管理接口，未在清单声明模型命令。联系伙伴走 AgentAssistant。工作区专项说明只补充已登记工具，不代表额外授予权限。
- 个人日记写入、重启后原文召回、隔离与撤权、DeepMemo、原生 Rust 搜索、Vexus、LightMemo、RAG 和自主休息后的唤醒均通过合成样本验证。OneRing 的测试覆盖角色绑定和触发条件。初始内联提示未绑定原生角色别名，也没有 OneRing 触发符，不能据插件加载状态声称已自动召回。未修改个人身份或启用新的长期记忆写入。

测试日志在 Jenn-home 的 r3pad.OnigKoD5/tmp 中，文件为 dec20-final.log、dec20-time.log 和 theme.log。DailyNoteSearcher 的本地 Cargo 调试产物仅供复验。保留到下一次真实问答对照后复核。
