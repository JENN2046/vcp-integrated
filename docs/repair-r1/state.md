# B01–05 插件持久化

基底 950ce81b。宿主进程设置 `VCP_PLUGIN_DATA_DIR` 为工作空间专属绝对目录，以下称 R。预先由服务账户独占，目录 0700，禁止符号链接及其他写者。原生内置 stdio 经 Plugin.js 的进程环境继承，direct 读取同一环境。装配元数据仍归 `VCP_NATIVE_PLUGIN_STATE_DIR`。不设置 R 时沿用独立安装原路径。发行源码、正式插件启用状态及认证配置均不修改。

| 所属入口 | 路径及权限 |
| --- | --- |
| 任务助手及管理端 | R/VCPTaskAssistant/task-center-data.json，与 .bak、临时文件同目录。先锁定并比对原始版本，再写临时文件、刷盘、改名和发布。任务开始标志持久化后才派发，重启遇到 running 保留待核，可查 getStatus.pendingReview。 |
| 日程管理、提醒及管理端 | R/ScheduleManager/schedules.json。读直接看原子版本，所有更新及过期整理在同一文件锁内重新读取。 |
| 占位符两入口 | R/PlaceholderExplorer/generated/placeholder-index.json。两端 PLACEHOLDER_INDEX_FILE 须相同，相对值以插件数据目录为基准。查询返回 generatedAt。编辑须另行授权，托管默认关闭。仅合成测试设置 PLACEHOLDER_ALLOW_EDIT=true，PLACEHOLDER_BACKUP_DIR 为专属子目录 backups，严禁复用索引目录或混入其他数据。编辑 config.env 会备份整个原件，需要同等保密权限。 |
| 图像转译及管理端 | R/ImageProcessor/multimodal_cache.sqlite 及其 WAL 文件。真实写入、读取和删除探针成功才报告连接。失败停用本次缓存，管理端连接失败返回 503。重识别从 SQLite 行取原媒体。 |
| 日志 | R/VCPLog/log/VCPlog.txt 仅留时间与事件类型，失败允许聊天继续。 |
| LinuxShellExecutor | AUDIT_LOG_DIR 或 R/LinuxShellExecutor/logs/audit/ 按日 JSONL，另用 R/LinuxShellExecutor/state/tasks.json。maximum、管理员命令和写入或危险预设强制先记 pending，终端输入、按键与取消先记录动作。普通任务派发前落盘追踪记录。远端原生临时回执位置不变。审计与状态可能包含命令和输出，须保护。 |
| VCPTavern | R/VCPTavern/access_logs.json 为可选交互时间记录。托管默认只读发行预设。显式设置 VCP_TAVERN_PRESETS_DIR 指向单独授权的绝对目录才能通过原管理路由写入，须先完整准备预设。 |

## 隔离回归与恢复

在 apps/server 以 Node 24.22.1 和非 root 账户执行 `node --test tests/repairState.test.js tests/tavernInteractionCompletion.test.js`。30 项通过。原酒馆套件中 OneRing 的虚拟机测试按测试目录解析依赖，已改为按真实插件位置加载 requestExecutionContext 与 nativeState，保留原业务断言。只使用临时合成数据。真实文件权限拒绝、原子改名、跨进程重新读回 127、node-schedule 单次触发、外部版本变化、损坏保全、8 个日程写进程与提醒并行、索引双入口、SQLite 及本机 HTTP 管理路由均有验证。外部 Agent、Shell 派发边界和模型响应使用替身，未运行真实命令或使用正式管理身份。ENOSPC 和调度器拒绝为注入错误，未挂载满卷。索引通过直接运行定时插件入口验证，未等待宿主定时周期。

切换前停止旧写者并核实无在途派发。只将已核对的同版本原件和备份迁入空目标，核验任务 ID、pending、日程、审计和预设。若发现未迁移原件、两份版本差异或损坏，不自动覆盖或用空数据恢复。新安装不能凭空发现另一台机器或另一发行目录中的历史，须在激活前对照路径。未激活版本以磁盘为准，先排除调度失败再重载。未知结果先核对原生回执，禁止重发。回退时停写并保留全部新增事实，只在旧程序能读取完整现状时切回，否则前向修复。没有执行日用迁移、生产启用、跨主机切换、主机断电或 Core 定时队列验收。

## 独立复核后的补测

任务中心校验已有 v1 记录的派发目标、运行状态、执行参数和时间，不再用新建默认值解释残缺记录。12 类损坏原件保留，零计时器。maxHistory 为 300 时重载再保存保留 260 条。未来 once 未得到 Job 时显示已保存、未激活。合成 Agent 回执延迟，用测试时钟将本地 180 秒上限缩至 1 毫秒，超时停止后续目标和计时器，迟到及重载均保留 pendingReview，不自动重放。

日程写入统一拒绝不存在的日历日期、非法时间与空白内容。重识别等待期间管理员编辑时，原描述或时间戳不匹配则返回 409。审计前置写入成功后用替身模拟首条已完成并令审计文件真实拒写，双命令只派发第一条，返回失败及审计待核，已完成 1、后续未派发 1。加上媒体套件共 51 项通过。
