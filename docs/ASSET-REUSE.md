# 实时语音 R1 · 资产与软件基线

隔离工作树 `codex/realtime-voice-r1`：Integrated 远端默认/main/语音分支核对为 `1b573c0`；VCPChat 依任务固定 `6f77337`（远端默认 `NuobaoVCPchat` 为 `b4d5b558`，本地图未证明固定点是其祖先）；VLG 远端 main 为 `eae23f7`。未追随默认分支替换指定继承点。

| 模块 | 裁决与证据 |
| --- | --- |
| VoiceChat 输入、VPet | **直接继承** `Voicechatmodules/voicechat.js` 的按住/松开、`modules/voice/{audioRecorder,wavAudioEncoder,voiceChatSessions}.js` 和 VPet 窗口管理（`modules/deskpet/petVoice.js`）。**薄封装** VPet 投递：现有 `onAccepted` 从临时 History 入队改为正式接收回执，不等模型，也不因未知结果重投。保留系统识别、听写与 Windows `voice-input-capture` 入口，不把 Web Speech 当作离线 STT。 |
| VAD、STT、EOT | **直接继承** `modules/voice/localStt/sttWorker.js` 的 SenseVoice + Silero 作为松键后的基线；它执行 `acceptWaveform/drain/flush`，500 ms 是切段参数，不是实时 EOT。**薄封装** 后续独立在线 VAD/EOT 候选，不改动已工作的按键边界；被动唤醒不等于端点检测。 |
| TTS 和停音 | **直接继承** `modules/SovitsTTS.js` 的 Provider 接入与 `modules/renderer/ttsSurfaceOwner.js` 的统一 AudioContext 排程、session 与 generation 围栏；**薄封装** Core 正文与同回复音频的身份映射，不朗读工具预览。 |
| VLG 媒体 | **移植必要语义与用例，不移植进程**：`pipeline/{interrupt,media_queue}.py` 的打断、老代际丢弃及队列边界，`test_interrupt_{fsm_media_integration,fsm_task_survival,turn_identity}.py` 的保存与身份竞态。只补现有播放器没有的跨接缝身份/水位；不带入其 HTTP/持久队列或任务权威。 |
| 旧临时会话 | **已替换** VoiceChat 的临时持久化、退出新建 Topic、直接请求；改为 Core 正式读写和只读界面投影。原生直接编排仍保留给其他合法调用方。 |

### 四项实测口径（2026-12-04，Linux）

Chrome 158 独立临时 profile 与回环实例，运行检出源码的原生录音器和播放 surface。固定合成普通话短句、句内停顿句、日期数字句及静音各 3 次；百分位为最近秩法，时延为毫秒。见[逐样本 JSON](evidence/voice-r1-linux-software-20261204.json)。

| 实际测量 | n | p50 | p90 | 最大 |
| --- | ---: | ---: | ---: | ---: |
| 冷启动采集 | 12 | 60.6 | 86.8 | 116.9 |
| 松键到 16 kHz 单声道 WAV | 12 | 19.0 | 30.8 | 31.8 |
| 本地块到首块排程 | 12 | 17.1 | 20.1 | 22.9 |
| 音频时钟排程预留 | 12 | 25 | 25 | 25 |
| stop 回调到软件派发完成 | 12 | 0.1 | 0.2 | 0.2 |

- **媒体边界：** 9/9 有声触发幅度阈值、3/3 静音未触发。幅度探针不是识别质量。冷启动是已测处理片段的最大耗时；浏览器进程组 200 ms 抽样：每样本峰值 RSS 合计 p50/p90 约 1,342/1,347 MiB，进程生命周期平均 CPU 百分比合计的抽样峰值约 410%/643%（100% 为一核）。包括冷 Chromium 启动、重复共享 RSS，不是 VoiceChat 独占资源或稳态成本。
- **VAD/STT/EOT：** 尚未在隔离环境找到可用模型权重。脚本可加载经原生 manifest 校验的权重、调用原生进程并输出逐句文本、CER 和静音误识别；目前无 CER、推理延迟和在线 EOT 实测，数字文本按字面评分会计入 ITN 差异。
- **流式 TTS：** 本地连续块 12/12 无排程空隙（仅音频时钟）；未测真实 Provider 首块、块间抖动、首可闻或完整 VoiceChat 回合。
- **AEC/打断：** 每次停止两个已排程源并拒绝迟到同会话块；此为软件行为，不测扬声器回声、误打断或物理停音。VLG 历史测试因依赖/解释器缺口未复跑。

**结论：** R1 先保留 WebAudio/MediaRecorder 和现有 Windows Native 输入。先量真实 EOT、STT 与 Provider、再次测稳态 CPU；只有可复现的帧调度、重采样或设备桥接超预算，再局部下沉 Rust。

### 同环境原始基线与候选

同一脚本对 `1b573c0` 和候选分别跑 20 次。p50/p95（毫秒）：冷录音启动 **56.0/68.4 → 59.0/78.9**，松键到 WAV **20.7/38.6 → 16.3/24.6**，本地块到排程 **14.9/17.4 → 16.0/20.5**，本地停音派发 **0.1/0.2 → 0.1/0.2**。345 个采集期进程组区间的 CPU p50/p95 **5.0%/16.1% → 5.0%/15.7%**，RSS 合计约 **1,323/1,330 → 1,321/1,327 MiB**（共享页可重复计入，不是增量成本）。两轮不是随机交叉实验，不把差值归因于补丁。

[基线样本](evidence/voice-r1-reference-20261204.json) · [候选样本](evidence/voice-r1-candidate-20261204.json) · [实际 Electron 和回归证据](evidence/voice-r1-electron-20261204.json)。桌面轮使用键盘输入、隔离模型响应；不代表 STT 或真实 TTS。已测 Core 接纳→VCP 装配 **40.0 ms**、装配→首正文 **28.3 ms**，均为同一合成回合的单样本。早先扩跑 7/16 源于缺 Electron、缺生成的桌面模块及未使用隔离套件入口；补齐同一运行条件后基线 15/15，候选 16/16，桌面受影响测试 71/71。

WebTransport 复核 [M0 历史探针](../probes/webtransport/README.md)：两种候选在 Linux 回环 HTTP/3 通过回显、关闭与重连；真实 NAT/蜂窝/代理、Windows 安装包、真实 TLS 与切网恢复均未验收。**维持 No-Go，Core 保留 SSE**。本轮不重跑不相关的 QUIC 依赖。
