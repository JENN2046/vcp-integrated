# QLL-6 本机体验

双击 Windows 桌面「诺宝 R3 本机版」。选择「诺宝 · R3 持久」下的「主要对话」即可聊天。普通聊天不依赖自主活动签署。第一次使用自主活动时，在「长期责任」里由本人登记或查看签署身份，核对本机指纹，再选择自主时段和首次活动时间。没有签署时不会代为启动自主任务。

这是 Windows x64 独立体验目录。桌面与后台运行在 QLL-6，使用桌面凭据.evn 指定的 HTTPS 推理服务。该文件为两行，第一行是服务根地址或 /v1，第二行是令牌。仅本机启动器在运行时读取，不写入源码或分发给 Core。聊天、向量化和选用的资料会发送至配置的模型服务。请只使用合成或获准的公开内容。

- 启动入口位于 D:\Nobao-R3\src\scripts\unified\windows\open.vbs。后台通过 127.0.0.1:21936 接入，21937 为本地服务，21940 用于避免重复启动。
- 体验档案保存在 D:\Nobao-R3\state，工程在 state\workspace，日记在 state\host\diary。独立签署锚点位于 %LOCALAPPDATA%\Nobao-R3-Anchor。请保留两处原始状态，遇到身份错误不要重新配对或删库。
- 启动器依赖本机 Node 24、Git for Windows 的 OpenSSL、Electron 44.9.3 和配套依赖。Windows 专用目录依赖 koffi 2.14.1 调用系统 ACL 和写穿重命名。桌面在源码模式下启动，未发布安装包。
- 开发复验须先按[长期迭代方案](../../../docs/unified/Windows长期迭代.md)准备独立源码和测试目录。现有启动器的探针与体验版共用程序目录，不可在使用中的安装目录直接运行。独立候选中使用 `node src\scripts\unified\windows\start.cjs --probe`，会发送合成聊天与向量请求并使用模型额度。

Windows 版不具备 Linux 的 bwrap 文件系统隔离和工程测试沙箱。未启用分布式桌面服务，未接入 Linux 专有的代码实验执行能力。不要在这个体验环境中运行不可信代码。日用 VCP 和本机体验目录互相独立。

## 本机后台

直接点击「后台管理」。首次使用时，在本机原生确认框核对 Core 地址、工作区、设备和存储标识，选择「登记 Owner 并打开后台」。取消不会更改权限。已登记长期责任签署身份的设备也需要独立确认一次。以后用同一有效配对打开后台，无需再次登记或输入管理员密码。

本机启动器提供本地 Node 和 Core 目录。桌面主进程通过原有设备管理命令把 Owner 授权记在这个 Core 的配对设备上。普通配对、配置权限和长期责任签署均不自动授予 Owner。长期责任继续使用原签署身份，撤销签署不撤销后台权限。需要单独撤销 Owner 时，在当前 Core 的设备管理环境使用 `node apps/server/core/pairDevice.js owner <设备ID> off <工作区> <存储ID>`，需指定该实例的 VCP_CORE_DATA_DIR 和 VCP_CORE_REMOTE_ORIGIN。旧会话在下次请求时失效。撤销配对也会使其失效。

点击后台入口时，桌面主进程通过当前 Core 的本机 HTTPS 连接换取最长十分钟的独立会话。过期后重新打开入口。页面使用 AdminPanel-Vue 的构建产物和原后台查询接口，左侧悬停或点击展开启动台。这个入口不新增写入、重启、任务触发或审批权限。依赖插件、数据源或独立运行服务的页面仍需相应服务可用。

更新界面时，在 apps/server/AdminPanel-Vue 按锁文件安装开发依赖并执行 npm run build，随程序更新该目录下的 dist。验证用合成身份，执行桌面 paired-admin-menu 和 tests/native/core-r3-admin-* 测试。本机登记测试需要临时目录和独立卷的私有 R3_TEST_ANCHOR_ROOT，不得使用实际签署目录。
