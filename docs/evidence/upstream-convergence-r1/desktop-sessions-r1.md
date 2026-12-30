# 桌面原生会话 R1 隔离回归

> 历史记录，仅描述 R1 隔离阶段。R2 已退役临时侧聊执行路径。新侧聊以正式分叉保存到 Core 并同步到授权端，旧本地子话题和草稿不自动导入。

Integrated 基线为 `e425d903ddb40b785e505b80107e9d14fb3671ce`。侧聊、分形、排序对照 [VCPChat #598](https://github.com/lioensky/VCPChat/pull/598) 和 [bbe342e5](https://github.com/lioensky/VCPChat/tree/bbe342e549e806ed4e7845982442b58bde156669)。本轮为限定功能修复，未执行整树合并。隔离工作树建立至最后一组定向回归结束为 2026-12-29 17:22:02 至 17:52:32 UTC+08，共 30 分 30 秒。候选取本记录所在提交，无 CI 待合并树。

## 继承与差异

- 沿用 VCPChat 的活动时间、子话题标记、末次有效消息、固定位置、列表和原生 History 写队列。补齐预加载、侧栏、话题库、提交后通知及缓存失效。主窗口保留本地手动次序，聊天投影按已提交的数组次序移动已有气泡，流式文本仍由当前渲染器持有。
- 正式话题仍由 Core 按 ordinal 单写。共用桌面目录鉴权和当前事件心跳，按需批量查询活动时间。分支时间只合入所在设备的父话题。另一设备不会获得侧聊目录或正文副本。
- 桌面核验侧聊标记和父级，复用配对执行、服务端角色与规则、原有 Work 幂等、工具审批、执行围栏和取消。新增父话题下的 `side-chat` 请求。侧聊对话内容按次发给 Core 执行，Core 保留执行和幂等凭据，不在正式话题表和消息表创建侧聊。客户端保管对话历史，不把重连作为重新提交。未建第二套调度器或历史库。
- 恢复和关闭空根时由 IPC 复核血缘，排空写队列再查空历史。用户主动删除分支沿用级联语义。发起端收到 Core 删除回执后只清理匹配的子目录。另一端目录缺项仅失效对应投影，不能凭缺项销毁其本地侧聊。
- 手工适配集中于上面四处行为边界。无 Git 合并冲突处理，未做逐文件 blob 继承率统计。暂缓 Rust CDS 整体切换、Electron 升级和数据迁移。

## 隔离验证

使用 Node 24.22.1、临时 SQLite、两个本地配对配置、真实 HTTP 和合成 Provider。Electron 的窗口与 IPC 发送端由测试夹具提供。桌面定向 282/282，原生宿主 77/77，均无跳过。命令如下。

```sh
(cd apps/desktop && node --test --test-timeout=10000 --test-concurrency=2 --test-reporter=tap tests/single-chat-request-orchestrator.test.js tests/main-chat-response-body.test.mjs tests/sender-task-registry.test.js tests/native-history-batch.test.cjs tests/chat-history-transaction-cas.test.mjs tests/shared-history-projection-order.test.cjs tests/side-chat-*.test.mjs tests/topic-count-projection-refresh.test.cjs tests/topic-directory-live-refresh.test.cjs tests/topic-library-authority.test.cjs tests/topic-list-*.test.js tests/topic-message-count-reactive.test.mjs tests/topic-selection-readiness.test.mjs)
node tests/run-host-suite.cjs native --test-reporter=tap -- core-side-chat.test.cjs core-local.test.cjs core-topic-directory-live.test.cjs core-single.test.cjs core-group.test.cjs core-topic-created-at.test.cjs core-native-execution.test.cjs core-rule-authoring.test.cjs core-effective-rules.test.cjs core-model-trajectory.test.cjs core-memory.test.cjs core-ws-transport-final.test.cjs
```

真实 Chrome 以合成数据检验一万条话题的虚拟列表、筛选、活动与手动排序、话题库和本地写队列。复用现有依赖，预加载前后两次构建均成功，最终包括 4 种窗口角色、46 个域和清理用途参数。第一次侧聊联调暴露有限响应结束被判断线，已在现有 SSE 消费器区分有限响应，并实测首段、完成、断线与重复提交。未制作安装包或重建 Rust、PWA。

另跑仓储与旧 topic-admission 用例。相同生成资源下，主线 44 项中 20 通过、22 失败、2 取消，候选 45 项中 22 通过、21 失败、2 取消，无新增失败名称。旧测试包含已移除接口、失败回执与异常预期差异、缺少终止标记的响应。另有旧暂挂和删除夹具等待超时，未认定全量 CI 通过。未验证真实模型、远程反向代理、跨物理设备、真实审批界面或三端正式包。
