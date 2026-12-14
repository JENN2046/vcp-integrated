# Chrome 单页分享与桌面身份接续

只在独立环境启用。桌面负责使用原设备会话向同一 HTTPS Core 取得浏览器通道的一次性票据。Chrome 通过 [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging) 联系本机宿主。扩展、宿主和网页均不接收 Core 设备令牌、票据或 VCP Key。桌面退出会关闭本机通道。

## 权限与执行归属

- 设备默认没有 browser-read。操作者可对隔离 Core 的现有桌面身份使用原 pairDevice 的 ws-grant 子命令，范围 browser-read，取值 on 或 off。不需要重新配对。通知权限、分布式节点和工具审批各自独立。
- Core 需要已经启用 VCP_CORE_CONTINUITY。仅接受从原桌面设备发起的 Agent 单聊 Work，调用 ChromeBridge 时单独提供 command=get_page_info 和 browserTarget=desktop。本机浏览器不参与自动选取，也不会成为 managed、agent 或 distributed 客户端。其他浏览器操作不能通过这个通道执行。
- 个人分享使用独立的最小权限 MV3 入口。它只声明 activeTab、scripting 和 nativeMessaging，不安装常驻内容脚本，不声明全站、Cookie、调试或存储权限。旧版托管扩展及其连接方式保持原样。
- 本机宿主只允许指定扩展 ID，使用本机通道和进程期挑战校验。macOS 和 Linux 在用户私有目录监听 Unix 套接字。Windows 在仅当前用户可访问的目录保存临时通道文件，按每次启动的随机值派生命名管道名，双方校验挑战。独立 Chrome 用户目录、受信任的本机用户和未被篡改的安装文件是本轮信任边界。该机制不能防御同一系统用户下的恶意本机程序。

## 操作与断线

点击扩展里的「通过 VCPChat 连接」。收到请求后，在需要分享的网页点击扩展，选择「本地预览」。浏览器只在这次手势下读取主文档文字，剔除表单、可编辑控件及隐藏元素等，遮盖常见联系方式、链接和长标识。预览最多 4000 个字符，规则不能识别所有隐私，请本人核对。点击「仅分享这一次」才可将预览交给该 Work。发送后原生工具回执与模型处理沿用现有规则。

每台设备一次只接受一个请求，等待上限 45 秒，预览最多保留 30 秒且不超过请求期限。切换窗口、切换标签页、页面导航或拒绝会取消分享。浏览器不会自动点击、填表或读取 Cookie。若结果尚未抵达 Core 就断线，桌面为同一设备取得新票据。只有原请求仍有效、原文档未变且授权继续有效时，扩展才交回内存中的同一份预览。没有缓存时不会重新抓取。重启 Chrome、桌面或 Core 后不承诺恢复内存中的文字。

## 授权变化、跨端接续与故障处理

- 已确认的文字交给原 Work 及其模型。任务和助手回复仍走原来的工作空间与话题读取权限。在线通知和离线补发保留工具状态，不夹带桌面分享正文。Core 中的工具记录查询也只广播状态，原查询结果继续按现有权限读取。
- 新增 mobile_sessions.browser_grant_version，旧库首次初始化时加列，已有会话从 0 开始。操作方通过 ws-grant 改变 browser-read 时，在同一条更新中递增版本。重复设置相同值不改变版本。旧票、旧连接和旧批准不能跨版本继续使用。
- 断线期间若关闭再开启授权，在原请求时限内、同一桌面连接实例重连时，可由原 Work 重新发起预览确认。旧预览作废。原 Work 没有重新派发浏览器工具。新连接实例、撤权未恢复或过期不能套用这条路径。
- 网络故障时有限重试并刷新原会话。没有收到原请求就断线时，恢复后明确拒绝无本地上下文的请求并释放占用。明确未派发的指令按执行前拒绝处理，批准后结果确实不明时仍保留 unknown。
- 可选本机分享服务在桌面启动就绪后加载。恢复私有目录内的旧套接字前先核实类型、所有者、文件身份与连接拒绝，活实例和异常文件不得覆盖。仅在成功监听后替换遗留的私有通道文件。

### 连接生命周期

扩展需先由本人点击连接，收到 Core 的 ready 后才会显示已连接。关闭弹窗不等于断开。网络中断会逐步延长等待时间，最多重试 7 次，耗尽时提示 Core 暂不可用。已成功握手的本机宿主意外断开时，丢弃预览和批准，在当前扩展工作进程内最多重连 5 次。未连过的扩展、用户主动断开、停用、授权拒绝都不会触发自动接入。Chrome 或扩展进程重启后需要本人重新点连接。连接状态可在桌面菜单核对。

## 复验

使用 Node 24、已准备好的宿主依赖和配套 PWA 构建。三端实机另需 Electron、Chrome for Testing 和支持 triggerAction 的 puppeteer-core。仅从没有生产配置的专用测试检出运行，测试需要本机回环和临时 HTTPS 证书。运行脚本不安装日用凭据或系统级 Native Messaging 宿主。

- Linux 原生链路使用 `VCP_TEST_MV3=1 node tests/run-host-suite.cjs native -- core-desktop-browser.test.cjs core-desktop-browser-faults.test.cjs core-browser-continuity.test.cjs core-aa-continuity.test.cjs core-ws-transport-final.test.cjs`。
- 票据与客户端使用 `node --test --test-concurrency=1 apps/server/tests/coreWsTicket.test.js apps/server/tests/nativeTrustIngress.test.js apps/desktop/tests/core-ws-client.test.cjs apps/desktop/tests/native-connections.test.cjs apps/desktop/tests/browser-share.test.cjs`。
- 设置 VCP_TEST_SERVER 为隔离 apps/server 绝对路径，BROWSER_TEST_ELECTRON、CHROME_BIN、BROWSER_TEST_HELPER 分别指向相应平台的 Electron、Chrome for Testing、本机宿主可执行文件。使用临时 HOME 和短 TMPDIR 运行 `BROWSER_TEST_EXPIRE=1 node --test tests/mac-browser/canary.cjs`。测试使用合成模型和回环 HTTPS Core，创建隔离的 Chrome 用户目录，不会操作个人浏览器。
- Windows 的原生宿主登记与系统用户绑定。仅在获准临时写入 HKCU 的隔离测试中设置 `BROWSER_TEST_TEMP_HKCU=1`。用随机宿主名代替正式名，只对临时扩展 ID 开放，结束时按原路径撤销。macOS、Linux 的宿主登记在临时 Chrome 目录内。
- 源码版完整主进程通过 VCPCHAT_BROWSER_BRIDGE_DIR 显式选择 install.cjs 创建的专用目录，默认不启动。测试只在 Electron 中加载真实桌面连接模块，不启动完整的已安装 VCPChat，不读登录钥匙串。部署前还要验证正式签名宿主、正常安装与卸载、代理路由及正式打包后的生命周期。

## Windows 和 Linux

- 在发行版的「文件」或托盘菜单打开「Chrome 单页分享…」。用户选定的日用 Profile 与安装记录必须一致，其他 Profile 不接管旧登记。日用安装需要单独确认，隔离测试通过不会自动启用。
- Windows 使用 .NET Framework 编译的 vcp-browser-host.exe，默认放在 `%LOCALAPPDATA%\VCPChat-Extensions\SinglePage`。只在 HKCU 的 Chrome NativeMessagingHosts 下登记指定名称和清单路径，无需管理员安装。拒绝覆盖已有异名目标。
- Linux 构建需要 C 编译器和 OpenSSL 开发包，运行时需要兼容的 libcrypto。本机目录为 `~/.local/vcpchat/SinglePage`，Chrome 登记目录为 `$XDG_CONFIG_HOME/google-chrome/NativeMessagingHosts`，未设置 XDG_CONFIG_HOME 时使用 `~/.config`。
- 两端的扩展目录均为本机目录下的 extension。用户在 Chrome 中确认加载，Core 对每个设备单独授予 browser-read。撤回时按下述相同顺序处理。

## macOS 发行版与撤回

ARM64 包内的本机宿主位于 Contents/Helpers/vcp-browser-host。它只用原生消息管道和本机 Unix 套接字，无需额外安装 Node。构建时编译原生程序并把分享模块及扩展资源纳入发行校验清单。归档的签名、运行资产与扩展安装分别核验。

1. 登录本机日用账号后，打开 VCPChat 应用菜单的「Chrome 单页分享…」。默认没有注册、没有监听。授权启用时显示已认证桌面设备 ID 的 SHA-256 前 16 位以供操作者核对，不显示设备令牌。
2. 启用后，在现有 Chrome 用户目录的 NativeMessagingHosts 下仅登记 com.vcp.desktop.read.json。只接受实际扩展目录导出的一个 ID。已有其他宿主、扩展及个人设置保持不变。若同名登记或目标文件冲突，停止并提示用户。
3. 用户通过 Chrome 扩展管理页确认加载 Finder 选中的 extension 文件夹。稳定位置为 ~/Applications/VCPChat-Extensions/SinglePage/extension。不要移动这个目录。普通 Finder 和 Dock 启动沿用本机登记以及原 Profile。显式测试 Profile 始终使用其 BrowserShareLab 沙箱，不读取正式 Chrome 登记。
4. Core 端仅为已核实的目标设备授予 browser-read。此项与本机安装独立。升级时若程序内置宿主或扩展发生变化，选择「更新本机组件」并在 Chrome 中重新加载扩展。原有文件在私有目录内保留。
5. 需要撤回时，先撤销本次 Core 设备授权；在应用菜单中点「停用并移除本机注册」，由本人从 Chrome 移除「VCP Chrome Control · 单页分享」。停用保留扩展文件，立即关闭本机连接，不改其他扩展。版本回退前先退出客户端，保留原 Profile、会话、数据库和回执。

测试入口 tests/mac-browser/packed.cjs 要求 ARM64 实包的绝对可执行路径 ISOLATED_PACKAGED_EXE，配套的临时 VCP_TEST_SERVER、CHROME_BIN 和 puppeteer-core。仅在无真实凭据的构建目录中执行。测试使用独立 Profile、合成 Core、现有模拟 Chrome 目录和真实浏览器。普通启动由 LaunchServices 发起，已配对的额外测试由隔离进程启动，以免向日用环境注入测试设备。
