# 实时语音 R1 · 施工与验收

## 第一条可用链路

1. 正式 Topic 路由已接线：`localCoreRuntime.js` / `coreSingleClient.js` 共用认证、发送和请求身份。VPet 仍等待正式接受；失败保留草稿。同一 Topic 的真实桌面窗以隔离 Core/本地合成模型响应验证，已移除旧临时 History、直发与关窗新建 Topic。
2. TTS 只接当前绑定 Work 的原生正文。VoiceChat 的停音在 renderer 同步围栏后只停止本窗口发起的媒体；停止当前回复单独进入 Core。后台任务控制不经 VoiceChat 媒体层。播放水位未注入上下文；后续只在确有需要时添加最窄的合法接缝。
3. 后续验证真实运行资源与设备，再启用在线端点及免按键打断。预测性推理不进本轮。回退入口是本地分支的父提交 `1b573c0`（隔离源码回退）；不回写、不删除已进入 Core 的正式记录。

## 重跑与验收

在工作树根用 Node 24、Python 3、eSpeak NG（普通话语音）、FFmpeg、Linux `ps` 和 Chromium 执行：

```sh
VOICE_R1_CHROME=/opt/google/chrome/chrome node scripts/voice-r1/baseline.mjs > voice-r1-baseline.json
```

默认每句三次，用 `VOICE_R1_REPEATS` 调整；可选 `VOICE_R1_STT_ASSETS` 指向独立的 manifest 权重目录，使用当前版本需要的 `sherpa-onnx-node`。不读取现役配置，不自动下载或调用 Provider。输出含样本及汇总；本地语料使用合成语音，不代表真人识别率。

- T0 输入结束（声学尾音和人工松键分别标记）；T1 EOT 判定；T2 最终转写；T3 VCP 出站上下文装配完成；T4 首个可朗读正文；T5 TTS 首 PCM（Provider 首块与 renderer 收到分别记录）；T6 首实际输出。Core 正式接纳独立于 T3 记录。桌面隔离轮用同一宿主时钟分别打接纳、T3 与 T4；人工松开到 WAV 只是 T0 后的子段，注入本地 WAV 的排程不是 T5 Provider 首块或 T6。跨进程记录用事件身份关联，不把分段百分位相加作为端到端值。
- 固定语料同时跑识别 CER、静音误触发、700 ms 句内停顿是否被错切；记录 Provider 的首块和块间长尾。软件回归应覆盖同请求重取回执、媒体断开仍可观察 Work、停音后拒绝旧块，以及取消目标不串扰。
- **设备交接（独立于软件）：** Linux、Windows 分别用耳机与外放；测试仅播放、真人插话、语音与播放重叠、点击/按键打断。以独立音频记录量实际停音、回声残留和误打断，不用 renderer ACK 代替。记录 OS、设备路由、样本数和 p50/p90，再定免按键开关与媒体预算。
- **重跑桌面：** 构建 `apps/desktop` 的 sandbox preload，准备现有 Electron 与完整原生 CDS 二进制/配套 authority manifest（不能用符号链接替代 CDS 文件）。从仓库根运行 `VOICE_R1_ELECTRON=/path/to/electron node --test --test-force-exit apps/desktop/scripts/test-core-voice-electron.mjs`；Linux 要求隔离显示会话可连的 X11。脚本生成临时 Profile、配对身份和回环 Provider。
- **待提供：** 隔离 SenseVoice int8 / tokens / Silero 权重（或允许从原生 manifest 下载）、独立测试 TTS Provider（本地亦可；付费外部调用需授权）、两平台设备测试时段。不复制日用配置、不开生产流量。
