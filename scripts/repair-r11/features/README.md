# L10、L12、L13 隔离宿主验收

使用 Node 24.22.1、独立 HOME、TMPDIR 和全新的绝对路径 R11_ROOT。先用同版本的 `../host/start.cjs` 连接仅限回环的测试代理，等到输出 Core 地址。检查进程沿用 R11_ROOT 与 R11_TLS_PORT，读取该根生成的临时 CA 和管理身份，不需要模型票据。只在空白测试工作区执行。保留测试历史、日记及缓存供核对。不得指向日用或生产目录。

从发行树根执行。最后两步之间，对该测试启动器发 SIGTERM，等退出，再用原参数和相同根启动，等到 Core 就绪。默认留 60 秒给重启，慢机可在 before 前设 R11_DELAY_SECONDS。不要在有未核实派发时再次运行 before。

```sh
node scripts/repair-r11/features/check.cjs memory
node scripts/repair-r11/features/check.cjs media
node scripts/repair-r11/features/check.cjs before
# 在此处重启同一隔离宿主
node scripts/repair-r11/features/check.cjs after
```

- **L10** 通过原生管理端保存 127 条历史上限、一次性自定义提示任务和未来日程。重启前后比对文件与 HTTP 读回，核实启动时间变化、唯一计时器、单独运行的 ScheduleBriefing 提示及到点后的 AgentAssistant 临时联络回执。删除本次日程、任务，复原全局开关和历史上限，保留派发记录。没有等待整小时的简报刷新，也没有把派发回执等同于人已阅读。
- **L12** 用管理端写入天文、烘焙与独立问题三篇无标签日记。只读核对 SQLite 向量字节数，调用原生联想检索，检查已存问题向量被采用且排除问题自身后首项为天文观测记录。无标签冷启动使用有范围限制的 ANN，输出 joint=false。此样本未验证标签联合重排。
- **L13** 用 sharp 生成 320×192 红蓝 PNG。经管理端 AI 代理、原生转译占位符和 ImageProcessor 处理，逐字段比较 SQLite 与管理端的媒体、类型、时间戳、摘要和描述。管理端编辑为随机标记，同图再次经模型返回该标记，再请求管理端用缓存原图重新识别。以两次识别均包含红蓝两种颜色、编辑命中与时间戳更新为依据。

## 本次 Linux 隔离核验

原始无标签检索和管理端重新识别均曾返回 HTTP 500。对同一份原件修复后，查询能按范围得到正确排序，重新识别从托管上游返回 989 字符。配置或维数错误、未知 Rust 错误不会因新加的覆盖不足判定而被吞掉。旧版独立安装仍走 trustRuntime 的环境回退。

在 apps/server 执行 `node --test tests/kbmAuditRegression.test.js tests/repairState.test.js`，22 项通过，其中受控响应仅用于边界回归。真实宿主采用 gemini-embedding-2 和 doubao-seed-2.1-pro。一次任务于 2026-12-16T04:06:44.391Z 派发，2544 ms 后成功，删除后保留一条历史。全新根三篇日记各 3072 维，查询结果 q.md、a.md、b.md 顺序正确。

全新根图片为 1883 字节，原生缓存键 a70f8496cf55325e983ab31007363ae2。首次描述 607 字符，管理端修改后同图命中，重新识别返回 1015 字符。回环代理记录该轮四次模型响应均为 HTTP 200。这里的隔离宿主证据不代表桌面、生产环境或实际用户交付。
