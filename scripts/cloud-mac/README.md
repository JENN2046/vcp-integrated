# CloudNext 隔离 Mac 客户端

构建机限定 Jenn 的 Apple Silicon Mac，使用专属目录、原生 arm64 Node 24、Rust 1.96.1、Xcode 命令行工具。先确认用户、设备、工具链和磁盘余量。在集成候选的源码根目录执行下列命令，归档只收录已提交文件。将归档、独立来源的校验值和本批公开 CA 单证书送至获准的 Mac 测试位置。私钥和设备票据不得随包分发。

```bash
scripts/cloud-mac/source.sh > cloudnext.tar.gz
shasum -a 256 cloudnext.tar.gz
```

Mac 端在 `~/R3-CloudNext` 下核对归档及公开 CA，使用新目录构建。将 `STORAGE_ID` 设为本批已核对的数据库 UUID。只用开发机 127.0.0.1 服务证书对应的公开 CA。信任仅传给本应用的 Core 请求和 WSS。

```bash
cd ~/R3-CloudNext
umask 077
mkdir candidate && cd candidate
tar -xzf ../cloudnext.tar.gz
scripts/cloud-mac/build.sh "$STORAGE_ID" "$HOME/R3-CloudNext/public-ca.pem"
cd output && shasum -a 256 -c SHA256SUMS
```

`output/installed/VCP Integrated CloudNext.app` 是从最终 ZIP 解压并验证的候选。脚本做本机 ad-hoc 签名、严格签名验证、ARM64 和原生模块加载检查。签前检查原始 CDS 及运行清单，内部二进制签署后只更新包内对应哈希，保留源码摘要和启动状态，再签最外层应用。最终 ZIP 展开后复核 CDS 与完整运行清单。未公证、未发布。系统拦截时保留错误，禁止关闭系统保护。脚本不安装全局证书、浏览器宿主或自启项。独立版本沿用产品名 `VCP Integrated CloudNext`、包名 `local.vcp.jenn.cloudnext` 和原生 safeStorage。候选更换使用并列新目录，保留原程序和唯一原 Profile，禁止覆盖数据库、配对、登记和密钥。

1. 由已有获准私有通道将 Mac 的 127.0.0.1:20156 转发到腾讯开发机 127.0.0.1:20156。应用本身不启动 SSH 或 Core。打开上面的 .app，核对「R3 Next 隔离 · 腾讯开发机」和菜单栏「R3 Next」。在连接设置中使用 `https://127.0.0.1:20156`、工作空间 `cloudnext` 的本批一次性配对。首次配对后不重复输入配对码。需要通知时在连接设置中明确选择 Core 通知通道并核对托盘，保持分布式节点关闭。
2. 在长期责任卡选择「登记或查看签署身份」，确认准备专属身份。公开文件在 `~/Library/Application Support/local.vcp.jenn.cloudnext/profile/enrollment.public.json`。只转交此文件，核对 origin、workspace、storageId、ownerId、deviceId、fingerprint，在云端预置后再选「登记或核实准入」。重新打开使用原身份。遇到设备、密钥或数据库不匹配时暂停，保留原目录排查。本人登记、钥匙串解锁和本人签署只由 Jenn 操作。
3. 原生签署框核对范围、模型、目录和截止时间。只对本候选新建的合成责任核准。旧授权和代操作范围不沿用。本批不另开跨天计时。
4. 右键菜单栏「R3 Next」选择「退出」。若取消，待在途工作完成后再退出。核对本包主进程与辅助进程均已结束，单独关闭本批隧道。关窗只隐藏窗口。退出和关闭通道不撤销云端委托。重开先恢复同一通道，再打开同一候选。停止验收前核对原话题结果与未知回执，按任务约定撤销剩余授权，保留回执。

完成独立私有通道配置和安装后，把本目录 launch.command 安装为 `~/R3-CloudNext/启动 R3 Next.command` 并保持仅用户可执行。该入口只打开本目录签名验证通过的 CloudNext.app，等菜单栏退出后关闭本批连接。终端窗口请保留到应用退出。通道失效、云端停用或证书不符时停止，不连接其他环境。服务管理与桌面启动分开。
