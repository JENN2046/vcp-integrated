# 本批 Linux 隔离验收设施

仅供 2026-12-17 本批合成档案，脚本放在 tests 下，不进入桌面、服务端、体验包。安装器和正常启动、状态、停止入口仍为 scripts/unified 原文件。真实使用按 docs/cold/安装与试用.md 另建全新来宾、卷与签署，禁止带走试验身份、密钥环或本批任何盘。

## 本机复跑

在 jenn-home 用 Node 24.22.1。脚本固定本批集成树、只读构建输入、测试盘和受管接口。不要对旧来宾执行。检查新来宾为 r3-open-qa、用户 lab、两独立盘和私有模型接口就绪。

```bash
r3qa(){ bash /dev/shm/r3-open-1217-lab/ops "$@"; }
r3qa check
rev=$(git -C /home/jenn/.codex/worktrees/r3-open-1217/vcp-integrated rev-parse HEAD)
r3qa package "$rev"
r3qa install "$rev"
r3qa lab './qa start'
r3qa lab './qa status'
```

- package 在新临时目录检出该提交、核对依赖锁与原生资产、重建 PWA、桌面和原生预加载、验 ABI、校验组装文件。输出在 /dev/shm/r3-open-1217-lab/完整提交/release，必须另存到持久交付目录。临时检出依赖源库，不能作为代码备份。安装时通过专用 SSH 将包送到来宾用户目录 release-完整提交，在来宾运行正常安装器。两端均验校验和。宿主空间不足时先确认余量，不删除其他项目。
- QA 入口使用相同已安装产品和 GNOME 私有 D-Bus，来宾内开启 127.0.0.1 的 19951 调试端口。用 `r3qa lab './qa exec node ui.cjs'` 运行自行提供的只读观察与合规界面输入。测试端口也会启用单独的工具记录。正常入口用 `r3qa lab "./qa exec bash release-$rev/启动持久版.sh"`，不继承 QA 端口。必须先确认前一进程退出。登记和签署不能迁移到其他环境。
- 结束时依次 `r3qa lab './qa stop'`、`r3qa lab './qa status'`，确认完整停止后 `r3qa unlink`、`r3qa shutdown`。确认 QEMU 正常退出。要在本次物理机未重启且保留全部原件的情况下重开同一来宾，依次运行 `r3qa up`、`r3qa link`、`r3qa check`。冷启网络等待可能约 2 分钟。通道只转发受管请求，宿主日志为 model/channel.log。GET /v1/models 只证明接口链路，不能证明真实推理。
- 仅兼容版本可在停机后用同一已验安装包恢复程序。已签记录、状态、密钥环和锚均原样保留。遇到不认识自主记录的旧版，不启动它，停用相关入口并保留两盘及当前程序。未决请求核实原回执，禁止回滚事实或补发。来宾试验盘在 /home/jenn/.codex/worktrees/r3-open-1217-lab/test-volumes，系统盘和测试 SSH 身份均在 /dev/shm/r3-open-1217-lab，非物理主机冷启承诺。

## 新来宾复建说明

使用全新 0700 的 R3_LAB 临时目录及尚不存在的 R3_DISKS 持久路径。使用相同脚本需先更新 lab-ops.sh 中对应的批次路径。镜像及 SHA256SUMS、SHA256SUMS.gpg 取自 Ubuntu 官方 cloud-images resolute/current。本批签名清单中的 resolute-server-cloudimg-amd64.img SHA-256 为 3deac6366b7ab3a2f0c60e96292362ec707ea245c8a5d3cbdff02f5afaa6f1c0。lab-guest.sh prepare 先以宿主 Ubuntu cloudimage keyring 验签验哈希，再新建两张空白稀疏文件，绝不格式化已存在介质。start 后确认来宾控制台已完成引导，pin 从私有串口记录锁定来宾公钥。宿主 SSH 使用 /home/jenn/.ssh/config，临时身份和 known_hosts 独立。provision 与 lab 两个账户仅在本来宾内有效。QEMU restrict=on，只有回环 SSH 转发，不提供公网路由。

本批离线安装 191 个 Ubuntu 公共仓库包。用合成来宾的 /var/lib/dpkg/status 作为 apt-get --download-only 的独立状态，仅选宿主公共 ubuntu.sources 仓库并使用新的临时下载目录，不使用认证源。把下载的公开 deb 经专属 SSH 送入 provision，使用空 sources.list 和空 sourceparts 在来宾 sudo apt-get --no-install-recommends install 装入这些本地 deb。主要包包括 xvfb xauth x11-utils xdotool openbox xclip xfonts-base fonts-noto-cjk gnome-keyring libsecret-1-0 libglib2.0-bin bubblewrap dbus dbus-x11 libvips42t64 libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libdrm2 libxss1 libxtst6 libnotify4 libxshmfence1 libxkbcommon0 libatk-bridge2.0-0t64 libxcomposite1 libxdamage1 libxrandr2 libxfixes3 libcups2t64 libnspr4 libx11-xcb1 zstd git sqlite3。来宾系统 /opt/google/chrome/chrome-sandbox 为 root:root 4755，取本机同名系统程序，SHA-256 为 c6733ac7189cd66d34b0dc5715d58b7ae30b01984a7cc814a7cd8f824f81ea7a。不得禁用沙箱或修改宿主设置。

将 lab-screen.sh 以 0700 安装成来宾 lab 的 ~/qa，运行 ./qa screen。宿主在临时目录下建立 0700 的 model 子目录并执行 lab-ops.sh link，再执行 check。开机私有显示为 Xvfb + Openbox，真实 Electron 另行启动。以上设施未另建调度、审查或推理服务。
