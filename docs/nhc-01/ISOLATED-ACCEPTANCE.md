# NHC-01 · 隔离施工与证据

施工基线 `1aac7f2` 已包含 [PR #37 的评审合同](../nhc-prep-01/ARCHITECTURE.md)。DWS 固定 v1.0.71，提交 `d59df15787f8044d2c9b7f5b188b4893318ef887`。真实钉钉平台、生产部署及真实业务操作不属于本轮证据。

## 隔离入口

- [DWS 接合](../../apps/server/core/dwsEmployee.js) 由 Core host 运行。默认关闭。仅在专用 Core 数据库通过 `VCP_DWS_CORE_STORAGE_ID` 显式绑定，并配置 `VCP_DWS_EMPLOYEE`、`VCP_DWS_EMPLOYEE_PROFILE`、`VCP_DWS_KAKA_OWNER`、`VCP_DWS_KAKA_SEED`、`VCP_DWS_BINARY`、`VCP_DWS_CONFIG_DIR` 与 `VCP_DWS_SOCKET`。seed 使用正式 Topic key，binary、config dir 与 socket 使用绝对路径。IPC 目录须由同一用户拥有，权限 0700。
- [短命令](../../apps/server/bin/dsh-dingtalk) 随应用文件分发，名称仅由专用 DWS 进程的 PATH 解析。同机其他 DSH 的命令、配置、Profile 和运行实例继续使用其原路径。CLI channel 仍是 `dsh`。
- 指定可选 `VCP_DWS_RESOURCE_GRANTS_FILE` 时，以当前接入摘要和 revision 校验私有 JSON 的 `binding`、`revision`、`resources`。每个资源权限取原生 grant 与接入范围的交集。DWS Tool 的 Profile 用 SHA-256 摘要作为 `dwsProfiles` 中的资源 ID。配置作用域不改变原生审批或正式会话归属。
- 员工 stop/release 先完成本地停止，与后续 DWS 正式 unbind 回执分别处理。接合关闭或原绑定暂不可核实时，保留原 Work 与回执。旧版本回退须先验证对 DWS 隐藏话题的读取兼容，沿用已评审的数据库回退边界。

## 独立 Tool 与 Skills

[DWS Tool](../../apps/server/Plugin/DWS/DWS.js) 使用现有 ToolBox direct 插件入口。隔离候选显式启用 `Plugin/DWS/plugin-manifest.json.block`，用 `VCP_DWS_TOOL_BINARY`、`VCP_DWS_TOOL_CONFIG_DIR` 和 `VCP_DWS_TOOL_PROFILE` 配置独立 CLI 身份。Tool 与数字员工接合可分别启停。Schema、Preview、Execute、ExecuteConfirmed 对应官方叶子发现、预演、直接执行和已确认执行。ExecuteConfirmed 使用原生可信人类审批及稳定 requestId。CLI 参数由其 leaf Schema 约束。Tool 保留命令返回的业务对象；执行过程或回执不明确时不重放。

从同版发行包提取 `mono/`（或独立选用官方 multi 产品包），保留 references、LICENSE 与 NOTICE。把所选目录加入现有 SkillBridge 技能根，随集成配置安装。用官方 Skill 选 `cliPath`，用 DWS Tool 执行；业务确认按 leaf Schema。二进制和 Skills 使用同一发行，验证两个归档哈希：

| 归档 | SHA-256 |
| --- | --- |
| dws-linux-amd64.tar.gz | `5fbd26ca9861cefef071b02c0bde05826abb9bc48226bc4644d8f6d3d34dce2f` |
| dws-skills.zip | `34957be184831f82ef6419e7ca95c1279155b358ee013e6b42c19c38263228c4` |

[隔离测试](../../tests/native/core-dws-employee.test.cjs) 用官方二进制与 SkillBridge 读取发布的 mono Skill，保留相对 references。真实 CLI 查询 leaf Schema，并对读命令、员工发布命令执行 dry-run。对 loopback MCP，普通读送达 `get_user_todos_in_current_org`，未确认写产生零 MCP 写调用；注入受信回执断言后，一个原始删除请求及其 taskId 到达夹具。测试只用虚构 Profile 和 token，签名证据由仓库内的真实 HumanClientAdmission、ApprovalReceiptAuthority 与 PluginManager 复验，普通设备与签名回执重投不触发写入。OpenAPI 采用官方 Skill 的发现与审阅路径。Tool 提供原生 CLI 预演、已校验 GET 及审批后的写入，固定为两个官方 HTTPS 域名，沿用 CLI 的自有企业应用凭据；隔离验证 raw 预演和审批拒绝，未访问真实端点。

## 证据回执

| 验收 | 本轮实际证据与剩余范围 |
| --- | --- |
| I01 | 真实 DWS capabilities、binding、lease／release 通过；私有 IPC 拒绝错 Profile，连接就绪取自独立 transport 事件。Consumer 由本机 NDJSON 夹具代替；未知旧实例 guard 阻止启动；第二个真实 CLI 进程未取到同 Profile 租约，原实例保持。未知原实例保持阻塞 |
| I02–I03 | NDJSON → 原生 Kaka → Core Work → DWS 引用回复完成；自消息/普通群消息过滤、原消息重投去重、冲突拒绝、私聊/群区分、桌面默认不可列或按 ID 读取 |
| I04–I05 | 真实 CDS 单题投影及原生 TopicMemo 返回通过；图片走真实 AttachmentStore 进入 Provider 的 image part。群聊与私聊的 CDS 查询交替无串题。真实 Provider 夹具收到直发与引用的 image part，非法图片未接纳。用同一 Kaka Owner 调用原生文本日记处理，验证两入口可读同一获权领域且 DWS 读不到个人私域。合并转发按外层原消息定位，跨会话定位拒绝后没有创建 Work |
| I06 | DWS 回合原生 ToolBox 工具调用和投递投影已运行；现有 AA 任务与原生审批回归通过。DWS 父回合已接纳并读取两次 Provider 调用后的 AA 原生归档，子工具记录独立；DWS 可信操作端到端审批仍需专项 |
| I07–I08 | 已运行排队取消、暂不可核实保留原 Work、官方 unbind 回执撤销及重投不重发。实际 v1.0.71 引用回复调用 loopback IM/chat，已确认与未知投递独立于 Core completed，并保留可得消息 ID。原生 Work 进程恢复通过；用新 Core 实例恢复原 pending final；在隔离子进程观察到第一次发送后 SIGKILL，另一个进程打开原 SQLite 后验证 completed、原下行占位和一次发送 |
| I09 | 固定 JSO 审查配套 `75331db6f5c59c645242d7afc945f00f8ca248ed`，52 项原生定向回归全部通过，含两条 JSO 实际隔离联验。桌面 core-local 与 core-remote 隔离入口受本机 Chromium 沙箱限制，去沙箱运行也被原验收断言拒绝。待原有 Integration Seam Gate 的沙箱运行结果 |
| P01–P04 | 待另外授权 |

## PR #38 定点收口

- 群聊输入保留原始消息正文、清洗后的平台显示名和由平台发送者 ID 推导的稳定假名。模型在原生 user 内容中看到结构化发言者归属，带图消息也保留归属；同名、改名和换人按真实发送身份区分。原始平台用户 ID 不进入模型上下文。
- Consumer 退出立即关入站和投递 readiness，进入现有停止流程。该实例排空已接纳的媒体准备和下行，再请求释放同一租约。仅确认释放后报告 stopped；释放未知保留 guard 与 unknown。同代显式 start 可恢复，同一 Core Work 和回执不因断流被撤销。
- DWS Profile 权限只授权钉钉身份。DWS Tool 复用原生资源拒绝语义，执行在独立临时当前目录，在子进程启动前排除显式和隐式宿主文件读写、文件引用形式及模型提供的宿主执行路径。已获权的数据可经官方 stdin 参数传入。DWS 员工已绑定话题的图片仍走原生 AttachmentStore；本轮没有向 DWS Tool 提供任意本地路径的资源映射。隔离验证用受保护文件哨兵和零 MCP I/O 判定拒绝效果。
- [可信签名夹具](../../tests/native/fixtures/dwsSignedApproval.cjs) 走生产所用的 ToolBox 签名与回执裁决代码，使用隔离测试身份；[SIGKILL 夹具](../../tests/native/fixtures/dwsCrashDelivery.cjs) 由测试父进程在观测到发送后强制终止。两个用例均由同一官方版本复验入口调用，结果可从 PR #38 对应提交的 Gate 日志追溯。

使用 Node 24 和本仓锁定依赖，生成共享渲染规则及移动资产，准备匹配权威戳的 CDS 二进制。将两个 v1.0.71 官方归档放在同一目录。专用脚本先验归档哈希，再在私有目录解包；官方资产缺失或二进制摘要不匹配必定失败。Integration Seam Gate 使用同一入口。

```sh
node apps/desktop/scripts/build-shared-renderer-rules.cjs
npm run build:mobile
scripts/test-nhc-isolated.sh /absolute/path/to/dws-release-archives
JSO_TEST_ROOT=/absolute/path/to/reviewed-jso-source npm run test:native -- -- core-order-chat.test.cjs core-studio-coordination.test.cjs
```
