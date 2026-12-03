# 原生人格与稳定身份接合 R1

## 行为

原生别名人格由 VCP AgentManager 及原生 Agent 文件管理。Core 为每个新接纳的 Work 取得当前正文，写入已有的 `frozen_config_json`；同一个 Work 中相同别名只解析一次。已接纳、排队、恢复及 Steering 续轮继续使用该 Work 的快照。后续新 Work 读取原生管理器已识别的新版本。

普通发送、群聊邀请、重做、游戏邀请和 TopicSponsor 新任务共用同一个接纳准备入口。手机模型目录查询完成后再准备人格。异步读取期间如果有效 owner/topic/member 配置变化，接纳事务返回已有 `CORE_DEFINITION_CHANGED`，不留下半条消息、Work 或幂等回执。已完成接纳的同 requestId 重试先返回原回执。

没有原生别名的桌面正文配置继续以该配置为准；不根据正文相等推断别名或自动绑定既有 owner。缺失、空正文或无法解析的原生别名按原有配置错误处理，不退回过期正文。

原生编辑仍由 AgentManager 的文件监听识别。新任务取的是解析时的版本；本修改不建立后台同步器，也不把人格编辑转换成 Core 配置写入。

## 身份与资料许可

人格内容不决定身份或权限。原 owner ID、AA 稳定 baseName、原生 alias 和已配置 AA 名称来自受信配置与接纳对象；模型参数、显示名相似或复制人格不能创建关联。

可选的 owner/AA 日记共享绑定使用 `native-capability-grants.json` 的 version 2：

```json
{
  "version": 2,
  "workspace": "personal",
  "agents": {
    "owner-fixture": { "diaries": ["Fixture notes"] }
  },
  "diaryBindings": [
    {
      "ownerId": "owner-fixture",
      "aaBaseName": "NativeFixture",
      "aaName": "Native Fixture",
      "agentAlias": "NativeFixture"
    }
  ]
}
```

示例仅说明文件格式，不授予任何正式权限。共享关系只继承 owner 明确配置的日记范围；TopicMemo/DeepMemo 的正式历史权限继续按各自身份处理。AA 子任务的原生记录、审批、尝试账本与取消域保持独立。

编辑人格不撤销既有授权。明确移除资料许可或改变共享绑定仍在既有资源读取/派发检查中生效。runner 使用已接纳的 alias，不再读取当前文件并要求正文与旧快照完全相等。AA 在任务接纳时解析一次，后续轮次复用该任务的已接受人格。

正式 Work 的人格正文保存在既有 Core 执行快照中，可持久核对。AA 此处仅在活任务运行期间固定人格，任务身份、结果与状态仍由原生归档及既有账本追溯；原生 AA 归档不保存实际人格正文。本轮不增加 AA 人格侧车、持久化表或重启恢复机制，也不声称 AA 归档能够重现当时人格。

## 个人记忆域候选（2026-12-03，待生产启用）

一次性准入使用现有受保护的 `native-capability-grants.json`。版本 3 和顶层 `personalMemory` 对象共同启用政策，文件须为 0600。普通正式 Owner 的个人域由工作空间与稳定 ID 推导。首次写入由原生 DailyNote 建目录。例外对象只表达已有原生目录的归属或排除项。以下为合成配置片段。

```json
{
  "version": 3,
  "workspace": "fixture",
  "agents": {},
  "personalMemory": {
    "formal-id-with-existing-notes": "Existing notes",
    "fixture-qa-id": null
  }
}
```

授权依据是当前工作空间正式账本中活动的 Agent 记录。PWA 的正式创建事务直接生成该记录；桌面由既有的正式 Owner 配置提交登记。只在桌面本地创建或只登记话题时，尚无正式 Owner 权属。准入后，后续正式创建的活动 Owner 默认适用。生产验收身份按精确稳定 ID 排除；后续 QA 优先使用隔离空间，若进入正式空间，应在其首个 Work 前排除。显示名、提示文本和 AA 绑定均不用于识别 QA。新日记目录以 `owner-` 加工作空间与 Owner ID 的 SHA-256 命名，启用时须确认保留范围无旧目录。目录例外只能指向已明确核实的独占资源，既有目录后续转移仍须单独批准。

个人域内允许原生读取、新建、精确修订及限定目录整理。新建空白人格保存可编辑的 {{toolbox:VCPDailyNoteGuide}} 与 {{toolbox:VCPMemoToolBox}}，由原生工具箱展开。显式人格沿用原配置。正式本人操作可以省略 folder，宿主在既有资源核验处解析；显式目标仍按实际资源核权。服务端绑定作者。自动召回方式由人格选择。显式普通审批规则继续适用，跨域写入沿用外部写权和 C2 精确签名，未获资源授权直接拒绝。群聊按实际发言成员复核墓碑。个人域不包含共享者的写权、正式 History、回执、索引之外的权威事实或物理销毁。归档后的资料仍可能被原生索引检索。

### 集中启用范围

- 工程基线 `ec9a259`。现役 `apps/server` 相对路径共十项：`core/nativeCapabilityGrants.js`、`core/service.js`、`core/runner.js`、`modules/nativeDiaryAuthority.js`、`modules/requestExecutionContext.js`、`modules/toolApprovalManager.js`、`Plugin.js`、`Plugin/DailyNote/dailynote.js`、`Plugin/DailyNoteManager/daily-note-manager.js`、`Plugin/DailyNoteSearcher/DailyNoteSearcher.js`。聊天处理器与 E71 基线相同。
- 在现役 `apps/server/toolbox_map.json` 只增补 `"VCPDailyNoteGuide": "Dailynote.txt"`，继续使用既有 VCPMemoToolBox、TVStxt 文件及当前 VarDailyNoteGuide。生产只读核对发现旧变量使用自定义内联值，映射新键尚未占用，两份原生指南存在。保留运营方文件及既有映射，勿整文件覆盖。
- PWA 使用服务端普通创建入口，无前端资产增量。桌面新建默认模板由 `apps/desktop/modules/ipc/agentHandlers.js` 承载，随正式桌面发行包更新。源码及隔离 IPC 回调已验，正式桌面包构建、签名及安装另计。既有人格、原生 alias、日记根及索引均无迁移。
- 正式授权文件为 `/var/lib/vcp-integrated-core/core/native-capability-grants.json`。保留 `personal` 现有授权及显式 AA 共享，移除 Kerr 旧的创建项，批准后的目录例外为 Kerr 稳定 ID 对应原 `Kerr` 目录、现存 QA 稳定 ID 对应 `null`。Metis、NovaV2 和此后正式创建的日用 Owner 使用默认独占目录。Kerr 的知识与时间线目录继续沿用原读权。
- 正式 `Plugin/DailyNoteManager/plugin-manifest.json` 现列 list、associate。启用时仅从已验收的原生清单恢复 organize 声明。DailyNote、DailyNoteSearcher 的声明已就绪。无需逐份编辑人格或修改 C2 配置。
- 发布窗口重核活动 Owner、QA 稳定 ID、目录归属、保留名前缀、活动 Work 及实际加载文件。E72 只读盘点时 Kerr 目录只有 E71 回执对应的单链接普通文件，摘要吻合，旧保留名前缀碰撞为零。候选代码与批准的 v3 配置应在同一维护窗口生效。仅更新代码会中断 v2 的 E71 创建能力。
- 经批准后用少量正式 Work 验证无 AA 的本人创建与跨话题召回，并核对一次域内修订或整理及 C2 边界。出现权限意外扩大、原生回执不符或 Kerr 回归时，停用新增权域，按当时的有效配置撤销本批差异并切回运行代码、授权和原生清单。桌面退回此前正式包。若窗口内已创建引用新增工具箱别名的人格，应保留该只读别名供已有配置展开，不能通过覆盖人格回退。保留新日记、Work、索引源文件、信任库和锚；未知结果只查回执。

### E73 后的上游增量与发布批次

来源锁定在作者 `834ab0d2242e3c2c1f3760f729abaf3ff69c95a3`。沿用上列 E73 十项运行文件，其中 DailyNoteManager 使用最终合并版本。额外的服务端运行文件（相对于 `apps/server`）如下：

- `Plugin/RAGDiaryPlugin/RAGDiaryPlugin.js`、`Plugin/RAGDiaryPlugin/RAGConfigManager.js`
- `Plugin/OneRing/OneRing.js`、`Plugin/OneRing/OneRingMemo.js`、`Plugin/VCPTimeLine/VCPTimeLine.js`
- `modules/nativeColdKnowledge.js`、`routes/admin/finalContext.js`

同批准备匹配的 `AdminPanel-Vue/dist`。在现役 OneRing 清单中仅更新 ONERING_USER_NAME 的默认值与说明，操作者已指定的名称继续优先；在日记管理清单中按现役启用形态合并声明，保留 E73 精确授权范围。JEV 二次筛选会发送日记正文，独立插件可按配置使用；正式个人域继续使用原有读取与主动检索，不授予此项外发。现场配置、RAG 标签、OneRing 热配置、时间线自定义提示、人格及 Rust 索引均不整文件替换。CLI 凭据保险库和无关插件不进入本批。

桌面按本批 Git 版本构建 Linux x64 AppImage，核对包哈希、运行资产闭包和隔离冷启动后才列为待启用。生产启用使用原配对和可信桌面身份；不重置或重新登记。按前述窗口先排空 Work，在同一窗口激活代码、配置差异和管理前端，核验 E73 的三步真实 Work 以及原服务状态。回退只撤本批代码、包与配置差异，保留窗口内的新事实、信任库及锚。

## 旧配置

- version 1 的独立授权继续支持，无需为了本修改转换所有授权文件。
- version 1 的旧共享绑定含有人格校验语义，不能默默当作新稳定身份授权。命中旧共享绑定的路线提示 `CORE_NATIVE_BINDING_MIGRATION_REQUIRED`，不授予共享日记范围；不因此清空无关路线的独立许可。
- 使用新共享语义时，由操作者明确审查原 owner、AA 与 alias 的对应关系，将文档改为 version 2 并删除绑定中的 `promptSha256`。不得通过复制正文推断映射，也不自动产生授权。
- version 2 的绑定不接受 `promptSha256`。正文摘要可用于证据与版本记录，不参与授权判定。
- 本修改不自动读写任何现役授权文件，也不转换现役 Core 数据库。

回退旧程序时，需要一并恢复维护前的授权配置格式。新版已接纳 Work 继续使用原有快照字段，无数据库 schema 变化。已经产生新正式事实后，不能为回退程序而盲目恢复旧数据库。

## 原生能力边界

RAGDiaryPlugin、LightMemo、DailyNoteSearcher、原生 AgentAssistant 和模型执行仍由既有 VCP 管线承担。本修改没有增加 Core 记忆库、召回器、向量索引或人格持久化表。

本轮只修正人格生命周期与基于正文的共享授权耦合。已有热日记许可不等同于全部冷知识库的统一授权范围；本轮不声称关闭这一不同问题，也不自动扩大任何插件、模型、日记或冷库许可。

## 验证

使用已有隔离 host runner、固定 Node 24 和已匹配依赖。合成接纳测试与实际原生管线测试分开报告。

```sh
node tests/run-host-suite.cjs native -- core-native-persona-refresh.test.cjs core-native-agent-identity.test.cjs core-native-persona-pipeline.test.cjs core-native-aa-task-sessions.test.cjs
```

- 接纳测试覆盖新 Work 刷新、旧快照保留、幂等、并发配置变更、群聊/邀请/重做、手机模型选择和 TopicSponsor。
- 原生管线测试使用原生人格保存路由、AgentManager、真实 RAG 插件与 ChatCompletionHandler，合成人格和日记、本地模拟模型验证实际请求。DirectDiaryText 路径不等同于向量或冷知识完整验收。
- AA 探针覆盖已接纳任务多轮人格固定、新任务使用新版人格，并继续校验既有取消、未知结果、归档和独立账本。
- 所有资料、授权及数据库均为隔离合成数据，不使用正式身份、凭据或私人正文；不调用外部模型。

具体执行结果、精确候选和日志摘要由本轮工程回执记录。通过这些验证不代表已经发布或生产切换。
