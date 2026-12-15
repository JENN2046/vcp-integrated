# JennShootingOperations · 只读恢复

恢复历史 0.2.0-local 的公开命令 read_state 和 preview_calendar。保留原工具名、签名剥离、可省略的 payload_json、资源范围和宿主单次回环代理；不打包旧包里的直接凭据调用、JsoConversation、提案、确认或写入分支。JSO 仍是事实来源，不承诺建单或上传附件。

## 返回范围

- 只允许获权 Kaka 的桌面或手机私聊。JSO 在授权范围内返回正式场次、起止、缓冲、拍摄进度与工单。只有 JSO 确认覆盖全部资源，才包含未分配的工单。旧接口未提供工单或进度时，明确返回未核实，不能解读为空列表；拍完不等于交付。
- preview_calendar 仅返回指定资源的营业窗口及业务时区，起止日期为 YYYY-MM-DD，最多 31 天。营业时间不等于空档，不据此推荐时段。
- 插件不提供新建、编辑、上传、改期、确认、取消或登记交付。插件部署在受理对话的 Core；仅安装到其他本机实例不会改变已配对会话。

## 激活与回退

1. 发行物默认封闭（plugin-manifest.json.block）。安装前核对版本和已启用的托管插件；不能用一个旧版整体覆盖在用的 Core。
2. 在 Linux Core 宿主指定 VCP_JSO_KAKA_OWNER 为已核实的正式 Kaka owner ID，VCP_JSO_KAKA_BINDING_FILE 为受保护的绝对路径。文件须由 root 或服务用户持有，单链接、普通文件，0600 或仅限服务组的 0640；不得置于源码、可上传的安装包或模型可读的插件配置。沿用既有的四项绑定：JSO_LOCAL_AGENT_ENDPOINT（受信回环地址上的 /api/v2/agent/tools）、JSO_LOCAL_AGENT_TOKEN（现行专用 V2 身份，非管理员令牌）、JSO_RESOURCE_IDS（逗号分隔）、JSO_CALL_POLICY=read-only。不要将 token 导出为进程环境变量。
3. 只在目标工作区 native-capability-grants.json 中 Kaka 本人的条目新增 jsoResources 数组，对应绑定内全部资源，保留其他字段。单有 DWS 授权、同名 Agent、署名或旧工具入口均不够。
4. 用现有 NativePluginState 为同名清单绑定当前 contract 并设 enabled=true，不放 configText、不改其他插件配置。切换已核验的 Core 包及进程环境后重启 Core；不改 JSO。用桌面或手机的正式 Kaka 会话验一次 read_state，核对 Work 归档与工具结果，不输出业务记录到日志。
5. 停用先移除新增的 jsoResources 授权，再将该工具的托管状态恢复为原状并重新加载。若需版本回退，恢复原 Core 包和环境、重启并复查既有插件。没有 JSO 写入需要撤销，绝不重放历史请求。

## 本地验证

Node 24，在完成仓库规定的依赖安装和移动端构建后运行：

    node apps/desktop/scripts/build-shared-renderer-rules.cjs
    npm run build:mobile
    npm run test:native -- -- core-jso-read-state.test.cjs core-dws-configured-scope.test.cjs
    node --test apps/server/tests/nativeConversationAgentCommands.test.js
    node scripts/verify-native-plugin-deployment.cjs server apps/server source

只在隔离解包副本上执行 linux-x64 --negative-tests（会短暂移走测试文件）。

可选跨仓联验需要兼容的隔离 JSO 源码（含合成夹具）、Chromium 和独立临时目录。命令不接受真实账号；使用动态生成的测试身份、模拟模型、真实 PWA 和本地只读 Planner，核对原话题正文、刷新不重放、其他 Agent 拒绝和六张业务表前后一致。

    JSO_TEST_ROOT=/path/to/isolated-jso JSO_READONLY_BROWSER=1 CHROME_BIN=/path/to/chrome node --require ./tests/collaboration/fixtures/loopback.cjs --test tests/native/core-jso-readonly-daily-frontend.test.cjs
