# G03 媒体与文本隔离实测

在 apps/server 下，Node 24.22.1、Google Chrome 158.0.8127.36、FFmpeg 8.0.1、ffprobe。下列命令对应的隔离回归 21 项通过。独立 HOME 和 TMPDIR 需使用短绝对路径，本机路径含多余的 ../ 段时 Chrome 的 SingletonSocket 超长导致退出，改为 realpath 后可启动。仅临时 Profile、无扩展、禁用后台联网和外部 DNS，用本地合成 HTML 和合成色块。没有复用日用 Chrome、屏幕、配置、API 或人类凭据。

```sh
env -i HOME="$HOME" TMPDIR="$TMPDIR" PATH="$PATH" \
  VCP_TEST_MEDIA_CHROME=/usr/bin/google-chrome MediaRendererFfmpegPath=/usr/bin/ffmpeg \
  node --test tests/repairMedia.test.js tests/fileOperatorReadFileUrl.test.js tests/nativeToolResultMedia.test.js
```

- MediaRenderer 复用原生 browserRuntimeManager、Puppeteer 和 FFmpeg。ffprobe 读得 160×100 PNG 一帧、GIF 四帧、H.264 MP4 四帧。显式错误 FFmpeg 路径时 GIF 清楚报错，PNG 仍成功。托管配置用插件 FfmpegPath 指向受管可执行文件，未指定时才读取环境 MediaRendererFfmpegPath。浏览器仍须启用并配置独立 Profile，输出还需原生 ImageServer 的图像或文件服务前提。仅验证模块渲染和产物，本项未验 URL 外部交付。
- CapturePreprocessor 复用环境 MediaRendererFfmpegPath，缺省仍为 PATH 上的 ffmpeg。合成 ScreenPilot 图像由真实 FFmpeg 从 160×100 缩为 80×50。缺二进制时保留用户文本，注入失败说明，避免将未缩原图误送。未使用真实 ScreenPilot、截屏或业务会话。
- 服务器和桌面 FileOperator 原生 stdio、两端 fileKit 读取 GB18030 和 Big5 样本得到“中文”。Node 内建 TextDecoder 可按来源明确指定 encoding。原 chardet 只提供探测提示，不决定解码。本次隔离依赖未装该可选包，未拉取外网包。未指定编码的无效 UTF-8 返回指明编码的提示，下一次 UTF-8 读取正常。仅修改纯文本读取，未扩展旧编码写入、文档导入或目录权限。
- manifest 的 requiresAdmin 保持不变。独立渲染模块的合成测试不代表真实管理审批通过，未启用 UserAuth，未派发正式 Work。D03 单独核实管理前提。

补测 WebP 输入时，mini 按 FFmpeg 的 MJPEG 实际输出标注 image/jpeg，使用 sharp 复核字节格式为 JPEG。
