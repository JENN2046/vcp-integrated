# QLL-6 本机体验

双击 Windows 桌面「诺宝 R3 本机版」。选择「诺宝 · R3 持久」下的「主要对话」即可聊天。普通聊天不依赖自主活动签署。第一次使用自主活动时，在「长期责任」里由本人登记或查看签署身份，核对本机指纹，再选择自主时段和首次活动时间。没有签署时不会代为启动自主任务。

这是 Windows x64 独立体验目录。桌面与后台运行在 QLL-6，使用桌面凭据.evn 指定的 HTTPS 推理服务。该文件为两行，第一行是服务根地址或 /v1，第二行是令牌。仅本机启动器在运行时读取，不写入源码或分发给 Core。聊天、向量化和选用的资料会发送至配置的模型服务。请只使用合成或获准的公开内容。

- 启动入口位于 D:\Nobao-R3\src\scripts\unified\windows\open.vbs。后台通过 127.0.0.1:21936 接入，21937 为本地服务，21940 用于避免重复启动。
- 体验档案保存在 D:\Nobao-R3\state，工程在 state\workspace，日记在 state\host\diary。独立签署锚点位于 %LOCALAPPDATA%\Nobao-R3-Anchor。请保留两处原始状态，遇到身份错误不要重新配对或删库。
- 启动器依赖本机 Node 24、Git for Windows 的 OpenSSL、Electron 44.9.3 和配套依赖。Windows 专用目录依赖 koffi 2.14.1 调用系统 ACL 和写穿重命名。桌面在源码模式下启动，未发布安装包。
- 开发复验可在 D:\Nobao-R3 运行 node src\scripts\unified\windows\start.cjs --probe。此命令使用独立的 probe 目录和端口，发送合成聊天与向量请求，使用现有模型额度。不能把 probe 作为体验档案。

Windows 版不具备 Linux 的 bwrap 文件系统隔离和工程测试沙箱。未启用分布式桌面服务，未接入 Linux 专有的代码实验执行能力。不要在这个体验环境中运行不可信代码。日用 VCP 和本机体验目录互相独立。
