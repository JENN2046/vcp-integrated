# VCP 正式公网入口

Core 与 ToolBox 入口为 https://vcp.skmt617.top，原生管理面板为 https://vcpadmin.skmt617.top。两者均使用 Nginx 443。Core 监听 127.0.0.1:16005，AdminPanel 使用原生 PORT+1 监听 127.0.0.1:16006。

部署使用 [VCP 虚拟主机](../scripts/ops/vcp-public-endpoints.conf) 和两个服务的 systemd EnvironmentFile 覆盖。Core 的 VCP_CORE_PUBLIC_ORIGIN 指定正式公网地址。持久数据库中的原 Origin 仍用于核对已有权威，旧 TLS 入口代理到同一进程。两个入口各自校验 Host、浏览器 Origin 和 WebSocket Ticket。高敏签名审批仍沿用原 Origin 和登记锚点，公网管理登录及普通设备配对均不授予该身份。

桌面启用 VCPCHAT_CORE_REMOTE_ORIGIN=https://vcp.skmt617.top。已有日用 Profile 在新地址核对原设备凭据和原 storageId，成功后更新 Origin 标记。Android PWA 的 Cookie、恢复密钥与浏览器存储按 Origin 隔离，访问新地址时须走原生配对。旧 PWA 保留原入口与本地数据。

桌面托盘的「后台管理」打开独立原生窗口。窗口只在管理域名导航，独立存放浏览器会话。原生 AdminPanel 登录及配置 API 继续负责鉴权和热加载。Nginx 校验管理员写请求的来源，浏览器通知继续用原生短期票据。

回退时先用支持迁移的新版客户端指定旧 Origin，核对数据库和设备身份后回写 Profile。随后可将启动入口恢复到原日用版本。服务器保留切换前的源文件、两个 Nginx 虚拟主机版本及 systemd 覆盖的撤销路径。确认在途 Work 和 AA 为空后，恢复代码与配置，再启动 Core、AdminPanel 和旧 TLS 服务。回退过程保留同一数据库、设备、历史及签名审批登记。

## 高敏可信签名与旧入口退役

现役签名客户端用 Origin 查找本机系统密钥环加密的 Ed25519 身份。服务端的登记和信任锚保存已登记公钥指纹、准入状态和防回滚 epoch。签名传输还将 Origin 写入挑战绑定字段，校验 HTTP 方法、路径、请求摘要、nonce 与会话身份。公网 Core 的普通设备会话与通知票据沿用各自权限，公网管理面板的管理员登录也无法产生可信签名授权。

迁移时优先复用本机已有签名器、现有登记、公钥指纹和独立信任锚。桌面可在明确授权的一对旧、新 Origin 之间，调用同一台设备上的旧身份来签署新 Origin 挑战。服务端须在同一登记和信任锚上为新 Origin 发出独立挑战并建立新会话。旧 Origin 的证明、会话或票据不能在新入口复用。若旧身份无法在原设备上安全使用，须通过另行授权的原生身份登记流程恢复，保留旧登记和撤销记录。

旧入口停止服务前需要完成以下核对。

- Windows、Linux 和 Android 已迁到公网，现有设备权限、历史回读、原生通知与分布式连接已通过。旧 Origin 的待提交草稿和不确定回执已单独核查。
- 原登记签名器在新 Origin 完成一次正式高敏审批及拒绝测试。错误 Origin、重放、旧会话、普通设备配对和管理员 Cookie 均被拒绝，独立信任锚与 epoch 一致。
- 旧入口的会话、WS、SSE 和原生资源消费者已迁完，旧端不再承载未结案 Work。使用现有回退入口验证一次切回同一权威数据目录，随后才停旧监听或更改旧 DNS。

## 正式验收 · 2026-12-08

jenn-home 和 QLL-6 使用原桌面设备身份认证公网 Core，并读回既有历史与原生轨迹。jenn-home 完成一次公网 Provider Work。QLL-6 的原通知和分布式权限保持原值，两条原生通道均经 Core Ticket 连到公网 WSS；它还在独立原生窗口打开了管理面板。Android 使用原生配对流程在新 Origin 建立会话并读回迁移前历史。

管理员在公网窗口登录后，实际保存、读回和热加载了 SciCalculator 的说明，随后恢复原值并核对活动插件清单。未授权 HTTP、跨域管理写入、无票据 WS 及公网高敏签名入口均被拒绝。旧入口仍可访问同一 Core。旧入口的退役按上一节约定执行。
