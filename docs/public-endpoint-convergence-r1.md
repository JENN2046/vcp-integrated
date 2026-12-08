# VCP 正式公网入口

Core 与 ToolBox 入口为 https://vcp.skmt617.top，原生管理面板为 https://vcpadmin.skmt617.top。两者均使用 Nginx 443。Core 监听 127.0.0.1:16005，AdminPanel 使用原生 PORT+1 监听 127.0.0.1:16006。

部署使用 [VCP 虚拟主机](../scripts/ops/vcp-public-endpoints.conf) 和两个服务的 systemd EnvironmentFile 覆盖。Core 的 VCP_CORE_PUBLIC_ORIGIN 指定正式公网地址。持久数据库中的原 Origin 仍用于核对已有权威，旧 TLS 入口代理到同一进程。两个入口各自校验 Host、浏览器 Origin 和 WebSocket Ticket。高敏签名审批仍沿用原 Origin 和登记锚点，公网管理登录及普通设备配对均不授予该身份。

桌面启用 VCPCHAT_CORE_REMOTE_ORIGIN=https://vcp.skmt617.top。已有日用 Profile 在新地址核对原设备凭据和原 storageId，成功后更新 Origin 标记。Android PWA 的 Cookie、恢复密钥与浏览器存储按 Origin 隔离，访问新地址时须走原生配对。旧 PWA 保留原入口与本地数据。

桌面托盘的「后台管理」打开独立原生窗口。窗口只在管理域名导航，独立存放浏览器会话。原生 AdminPanel 登录及配置 API 继续负责鉴权和热加载。Nginx 校验管理员写请求的来源，浏览器通知继续用原生短期票据。

回退时先用支持迁移的新版客户端指定旧 Origin，核对数据库和设备身份后回写 Profile。随后可将启动入口恢复到原日用版本。服务器保留切换前的源文件、两个 Nginx 虚拟主机版本及 systemd 覆盖的撤销路径。确认在途 Work 和 AA 为空后，恢复代码与配置，再启动 Core、AdminPanel 和旧 TLS 服务。回退过程保留同一数据库、设备、历史及签名审批登记。
