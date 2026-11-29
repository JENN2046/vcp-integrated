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
