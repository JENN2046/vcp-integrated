# CORE-NATIVE-MEMORY-R1

基线为 Integrated `906e0661c08e3f0c756a49d85febb741386cf980`。完整 RAGDiaryPlugin 来自宿主 provenance 固定的 [VCPToolBox 965afa8](https://github.com/lioensky/VCPToolBox/tree/965afa8ab98c5afacb058d06dc1be3bb4d682f43/Plugin/RAGDiaryPlugin)，版本 1.0.0。正常 ToolBox 发现、配置、初始化和关闭机制仍负责该插件。仓库是本轮集成来源，固定上游仍是插件及 Memo 引擎的来源。

## 作用域与配置

Core 的配对权限决定设备可对哪个工作区执行、读取或配置。Core 数据目录中的 `native-capability-grants.json` 保留既有私密资源、个人目录例外及历史读取的显式策略。运营者可通过同目录普通文件原子替换授权，无需重启。同步检索共享一份授权快照，原生工具刷新或模型派发前重新核对已使用的授权。

```json
{
  "version": 1,
  "workspace": "sandbox",
  "agents": {
    "sender-agent-id": {
      "diaries": ["FixtureDiary"],
      "TopicMemo": ["peer-agent-id"],
      "DeepMemo": ["peer-agent-id"]
    },
    "aa:FIXTURE_PEER": {
      "diaries": ["FixtureDiary"]
    }
  }
}
```

- `diaries` 使用 ToolBox 中的日记本名。原生日记没有绑定 Core Agent ID 的所有权字段，需要明确授权；显示名和占位符不创建授权。首轮、原生刷新、直接文本、AIMemo、ContextBridge、VRef 及原生查询按授权范围工作。文本文档缓存只在本次原生请求中复用；普通 ToolBox 查询缓存照原生规则使用。只有本轮原生格式化器生成的区块可被刷新，派发前清除输入中遗留的其他区块并复核本轮已访问的资源。 WO-01 按原生 DailyNote 公共目录语义开放读取。显式私密目录和个人域优先，默认共享的索引候选须与当前普通源文件和索引校验值匹配。公共默认不扩大写权或外部数据发送。
- 个人工作空间内，Vexus 按原生激活代际检索。显式请求取库名交集，省略或原生全库语法检索该代际的可用库。Core 在已认证的 Work 及 AgentAssistant 子轮保留取消、当前身份和工作空间围栏。历史 `coldLibraries` 字段已退役，候选不改写操作员文件。发布前须核对历史字段及明确设置的独立访问限制，遇到仍有效的限制应先确认处置。
- `TopicMemo`、`DeepMemo` 的显式跨 Agent 授权使用目标 Agent 的稳定 ID。活动正式身份默认可在当前工作空间读取已获主体访问权的 History。保留操作员已有的显式跨 Agent 范围。每个候选话题仍核对当前读权限、所有者和删除状态。名称只参与定位，匹配歧义时可使用稳定 ID。TopicMemo 的列表与正文查询以及 DeepMemo 的 CDS 检索均沿用原生工具及 Core 正式 History，Core Work 下拒绝旧分布式路径替代读取。设备对正式 History 的原有读取权限仍按设备授权判断。
- `TopicSponsor` 沿用原生 ReplyToTopic 寻址、设备执行权限、工作区、调用记录与幂等。递送前复核合法来源和准确目标。
- `AgentAssistant` 由原生配置解析委托目标并沿用原生 VCP 工具审批。Core 记录已受理任务与原 Work 的归属。相同的已认证主体可跨 Work 查询或停止自己的任务，并在处理前核对两个话题的现势权限。普通原生工具入口不能凭任务 ID 访问正式 AA 任务。子轮的日记授权归独立的 `aa:<baseName>` 身份，避免继承父 Agent 的日记许可。没有本 Work 范围的旧归档占位符不触发裸文件查找。

设备权限、Core Work 有效性、准确目标与原生审批同时成立才允许操作。已完成的结果和回执保持可审计。撤权后的新派发不会继续使用此前注入的日记或已读取的工具结果。

## 原生冷库收敛 R2

实际冷库基线来自 [VCPToolBox 991077a](https://github.com/lioensky/VCPToolBox/tree/991077a16be412ac63a5497354c03d74173d0a8b)。其 Vexus 查询从当前激活代际枚举可用库，显式库名与清单求交集，全库查询使用同一清单。LightMemo 解析单库、多库与全库选择。RAG 保留直接检索、原生相似度门控和排序。AgentAssistant 子轮复用同一 ToolBox 查询，继续经独立的委托准入、子轮身份和取消围栏。

Integrated 在冷库管理器中额外筛选逐 Agent 冷库授权，LightMemo 及 RAG 共用该筛选，AA 子轮也受影响。R2 移除这项筛选和专用授权解析。RAG 门控只对当前原生可用库计算向量。冷库检索、正文展开及重排仍检查 Work 的通用围栏，受控的纯文本任务维持禁止工具和冷库读取。原生库目录、延后加载、相似度约束、源路径校验、其他资源权限和高敏审批沿用原实现。

现役授权文件的只读投影显示，`personal` 的现有主体没有 `coldLibraries` 字段。上线前应再次检查同一现役授权和原生配置。旧记录或具有实际约束意义的明确限制须单独保留其治理依据。源码候选没有引入授权数据迁移。

定向回归以既有原生 Vexus 绑定和隔离文档核验单库、多库、全库、路径过滤、RAG 直接及门控召回、AA 子轮身份与受控任务限制。测试嵌入使用夹具。正式 Core 上的命中、回执及原生 AA 委托须在发布后实测。

## 构建与回滚

1. 使用干净检出、Node 24 和锁定依赖，执行 `npm run deps`、`npm run build`。Linux x64 的 Vexus-Lite 由仓库 Cargo 锁和 Rust 1.89 构建；日记目录、个人 Agent 和真实 Key 不进入产物。
2. 运行 `scripts/package-core-native-memory.sh full /absolute/candidate.tar.gz` 或 `scripts/package-core-native-memory.sh readonly /absolute/readonly.tar.gz`。归档由 Git 确定源码和时间戳，附所列构建资产及 SHA-256 清单。发行包内含四个原生 renderer 生成文件，以及从桌面模块到服务端锁定版本 axios、cheerio、turndown 的相对链接。解包后在 `apps/server` 使用原有仓库锁安装依赖，保留包内链接。验证原生 TopicMemo、DeepMemo 与压缩模块可从解包位置加载。
3. 发行包的 RAGDiaryPlugin 以 `plugin-manifest.json.block` 交付。隔离验证可通过原生插件管理入口启用，或把隔离目录里的清单改为 `plugin-manifest.json`；同时配置独立 `KNOWLEDGEBASE_ROOT_PATH` 和 `KNOWLEDGEBASE_STORE_PATH`。Core Agent 在原生 system prompt 使用对应日记占位符。部署启用由运营者另行批准。
4. 若需回退，先正常停止候选进程，确认在途 Work 状态并保留 Core、History、Journal、会话和索引资料。先通过原生机制禁用 RAG，切回原已验证产物或从基线构建，再保留相同数据目录重开。旧专用代码和暂存脚本在 `906e066` 的 Git 历史中；回退默认也保持旧试点关闭。不得把运行数据复制进发行树，或通过恢复陈旧数据库替代代码回滚。


## 正式准入的最小状态接线（2026-12-02 候选）

- DailyNoteSearcher 使用当前 Rust 子进程独立、随机的请求凭据。RAG 复用其进程内 JS 服务入口；旧 Rust 二进制无法通过新就绪检查。部署必须同时替换 JS/Rust，并选择复核无冲突的回环端口；不得对原生旧实例抢占默认端口。
- RAG 的 `RAG_NATIVE_STATE_DIR` 由运营者预先创建、显式配置，包含折叠 SQLite、派生向量缓存及原生语义组主文件、编辑暂存文件与向量目录。管理面板、SemanticGroupEditor、LightMemo 与 RAG 读取同一语义组状态，其他原生配置仍留在既有位置。若已有语义组或折叠数据，先核对并一次性迁移，不自动回退或覆盖源文件。未设置时保持原生默认路径。不得将插件代码目录改成可写。
- AA 的 `AA_NATIVE_STATE_DIR` 为跨版本保留的原生状态目录，包含已审查的 `config.json`、`agent_scores.json` 与 `AgentTask/`。配置及归档须在部署前核对、迁移一次，缺少正式配置时拒绝初始化而非自动重建人格；原生管理面板使用同一配置及积分文件。保持既有 `file/document/AgentTask/...` 结果引用及 `VCPAsyncResults` 接线，发布树和可回退版本的逻辑归档路径必须指向同一持久归档目录。已有归档不得覆盖或丢失。未设置时使用原生路径。
- 生产授权文件、插件启用和人格引用应通过正式入口逐项确认，本节不代表生产已准入。

回归：在 Node 24、已安装依赖及匹配的 Vexus addon 下构建 DailyNoteSearcher（`cargo build --locked --manifest-path apps/server/Plugin/DailyNoteSearcher/src/Cargo.toml`），执行 `VCP_TEST_FORMAL_NATIVE_ADMISSION=1 VCP_TEST_COLD_ADDON=/absolute/vexus-lite.node node --test apps/server/tests/formalNativeResourceAdmission.test.js`。测试仅使用临时合成文档、独立端口与本地向量。


### 只读发布复核（NEON 审查后）

- 配置环境变量应在宿主进程及原生插件加载前设置；生产暂存阶段必须先创建、赋权并校验两个原生状态目录。语义组原有主文件、编辑文件及向量若存在，迁移后只允许一个正式目录；不得让 LightMemo 或管理面板继续读旧副本。
- AA 的正式配置须在新状态目录预置、与已核实人格映射一致。若回退到不识别 `AA_NATIVE_STATE_DIR` 的版本，先确认其逻辑归档、配置和积分路径指向同一权威，且回退后的原生资源授权语义仍安全；否则保持停用相关能力或前向修复，不自动回退已产生新原生状态的服务。
- 只读验收：以非 root 身份运行 `node tests/run-host-suite.cjs native -- formal-native-readonly-state.test.cjs`。通过实际文件权限拒绝写入并验证 RAG 启动/重开、SemanticGroupEditor/管理面板/LightMemo 同源、FoldingStore 持久化、AA 正式 Work 子任务报告与身份回执、积分及重新加载后的档案验证。合成 Provider 与 Embedding 夹具不代表生产真实模型调用已验收。
