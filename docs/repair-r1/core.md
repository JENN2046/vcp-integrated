# 普通 Work 的故障、讨论与恢复

隔离基底 950ce81b，Node 24.22.1。复用 098fe737 的受限对话、明确拒绝判据和 b32020ed 的原工作启动复核思路。日用宿主仍然使用原有 Core、RecoveryAdvice、Flowlock、JSO 与原生执行入口，没有挂接长期责任模块。

## 处置依据

- E03 由宿主结算桥确认无效果后才写入可空的 work_invocations.effect_evidence=1。旧库原有错误字符串、插件名和未确认工具都不能获得此标记。已返回的可能写入、部分失败、取消和待保存回复继续受保护。普通回复未完整交付且无工具效果时可继续提问。上游请求结果未知保留原错误与派发事实，不自动重发。
- F01 只允许获得执行权限的个人 Agent 桌面或手机发起新文字讨论。接纳时仅冻结讨论标志和原模型，不接收附件、引用、改模型或 Flowlock，不能用 Steering、重新生成或中途解除把原讨论升级为工具执行。模型只看到本主体近 12 条讨论消息和待核计数，不传原工具参数或历史草稿。工作室独立协调、业务入口及群组不沿用此通道。
- F02 沿用 VCP_CORE_RECOVERY_ADVICE 开关。故障和人工解除均用独立的状态提醒标明，原 Work 无虚构的 reply_message_id。按实际证据、原工作和主体领取诊断，权限、超时、证据变更均可撤销迟到结果。只显示当前主体在同一 Agent 其他可读话题的待核话题数。原生订阅只投原桌面，设备 queued 表示提交发送，用户显示进度另读 core_topic_reads，不能推断人员已阅读。外发失败不重投。通知与诊断为可选后置步骤，提交待核后、记录提醒前宕机会漏提醒，原工作状态仍然可查，未开启启动扫描补发。
- F03、F04 首轮 HTTP 429 且有匹配的速率错误码才可能接续。无工具、委托、附件、待归档回复或备援，原身份、话题版本、来源与原出站内容仍匹配时，等 30 秒，最多再发一次。继续使用同一 Work，保留 dispatched，通过既有 SQLite 命令回执区分明确拒绝和接续名额已用。内容相同不能替代明确拒绝。撤权、取消、变更和模糊回执停推，人工解除在同一事务保留原错误、证据版本、主体类型及时间。早期日用版本没有这一组受信凭据，不能按 429 字样迁移为可接续。
- H01 在合成 SQLite 上用 PRAGMA query_only 检查六种记录。三个不同工具的未知回执均要核实原调用，一条上游未完成缺乏明确拒绝证据，一条应先查已暂存正文，一条保持工作室独立例外。只读检查函数见 scripts/inspect-held-work.cjs，无批处理入口，未访问真实历史。

## 隔离验证

以下命令均在独立 HOME、TMPDIR 与回环网络测试套件下执行。桌面服务、SQLite WAL、HTTPS、WS、配对、权威失效、Chrome 和 PWA 均为本机真实实现。模型为回环替身，工具丢失及特定故障是受控注入。真实文件工具与原生传输联测另见 E01、E02。

```sh
node apps/desktop/scripts/build-shared-renderer-rules.cjs
node scripts/build.mjs --mobile
node tests/run-host-suite.cjs native -- core-repair-r1.test.cjs core-work-recovery.test.cjs core-cancel-continuity.test.cjs core-final-recovery.test.cjs core-single.test.cjs core-recovery-advice.test.cjs core-aa-continuity.test.cjs core-recovery-capacity.test.cjs core-local.test.cjs core-ws-review.test.cjs
node tests/run-host-suite.cjs collaboration -- core-recovery-advice-pwa.test.cjs core-preview-recovery.test.cjs
```

基底的 core-work-recovery、core-single、core-cancel-continuity、core-final-recovery 共 40 项通过，部分旧断言要求纯文字也收到 409。候选改为核对受限讨论、携带附件仍拒绝、未派工具的不完整回复不得归档。候选 native 63 项通过且零跳过，collaboration 3 项通过且零跳过。另一次带 MV3 的筛选中 5 项按默认设置跳过，不计入上述结果。Chrome 测试用独立启动器将浏览器 TMPDIR 指向 /proc/$PPID/cwd，即测试套件的隔离临时目录，避免 Unix 套接字路径过长。

最后一轮实测首次限流后两次接续分别间隔 30009 ms 和 30011 ms，前者完成，后者再次拒绝即停止。取消、撤权和来源变化各仅一次上游请求。另用合成库子进程在写入拒绝回执后 SIGKILL，验证重开、唯一排队和取消。原生通知回环接收到故障及解除各一次。桌面服务和实际 Chrome 手机视口均可连续讨论两轮，旧请求仍未重做。未验证真实设备、外部收费模型、跨天责任或正式上线。

回退前先停止写者，确认无待归档、正在接续或排队讨论。旧版本不理解受限用途和等待令牌，不能带在途工作直接回退。保留新增列、消息和幂等回执，不删除或重写未决事实。
