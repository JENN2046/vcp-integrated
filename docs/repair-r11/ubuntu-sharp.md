# Ubuntu 26.04 x64 隔离候选的 sharp 打包

只用于当前 Electron 44.9.3、ABI 149、sharp 0.35.5 的全新暂存目录。先用原构建流程生成 linux-unpacked，完成以下步骤后再计算最终目录和交付物摘要。若中途失败，丢弃暂存副本，保留原包。脚本按 SHA256 识别原始插件和库，不适用于已修改目录。

```bash
ulimit -c 0
out=/absolute/path/to/linux-unpacked
scripts/pack-ubuntu-sharp.sh "$out"
ELECTRON_RUN_AS_NODE=1 "$out/vcp-integrated-r11" scripts/verify-packed-desktop-abi.cjs "$out/resources/app.asar"
```

原包在 SQLite 验证后、sharp 生成 PNG 时 SIGSEGV。动态加载跟踪显示，sharp 直接调用的 g_object_unref 绑定到系统 libgobject，同进程的 npm libvips 又携带自己的 GLib。原插件使用 DT_RPATH 指向相邻目录。使用 Ubuntu 动态链接版 libvips 后，Electron 与 sharp 共用系统 GLib。

脚本只下载并校验 Ubuntu resolute/universe 的三个 amd64 包，用 dpkg-deb 解包。按原插件要求的文件名放置未改动的 libvips-cpp.so.42，以及 libvips.so.42、libcgif.so.0、libmatio.so.14。不改 ELF、插件、系统安装或全局加载路径。包内 resources/ubuntu-sharp 保存 Ubuntu 来源、三个包和四个库的 SHA256、各包版权文本及 LGPL 2.1 全文。实际 libvips 为 Ubuntu 8.18.0-1build1，npm 的文件名与 sharp.versions 元数据仍为 8.18.7。请按包内摘要识别实际库。其余动态依赖仍由目标系统提供，脚本执行 ldd 核验。

全新隔离副本上连续 8 次通过仓库原 ABI 检查，覆盖 better-sqlite3、sharp、hnswlib-node、node-pty。另测 PNG、JPEG、WebP、GIF、TIFF 各 10 次缩放、编码和读取尺寸。保留上游 SharpElectronLinux 警告。未验证桌面 UI、其他系统或公开发行条件。此四库方案没有可选 HEIF 模块，本机 AVIF 编码报 heifsave_buffer 不存在，不能声称与原 npm 编解码集完全等价。
