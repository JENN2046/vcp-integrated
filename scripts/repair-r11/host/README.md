# Linux 隔离宿主

安装根内用 Node 24.22.1 启动 `scripts/repair-r11/host/start.cjs`。需要 bwrap、flock、openssl 和完整发行资产，包括服务端与桌面依赖、FileOperator 的 chardet、Vexus、CDS、AdminPanel-Vue/dist 和移动包。由总启动器传入独立绝对目录 R11_ROOT、回环临时中继 R11_API_URL（http://127.0.0.1 加端口，不含 /v1）与会话票据 R11_API_KEY。禁止传入日用配置、资料或真实上游密钥。

- R11_TLS_PORT 默认 19443。R11_HTTP_PORT 默认 19005，另占其后一端口。三个监听均为 127.0.0.1。首次启用后保持同一 TLS 端口，Core 和桌面会核对来源、工作区与 storageId。
- `R11_ROOT/host/ca.pem` 是此实例一年有效的自签证书。客户端仅为本次独立进程配置 NODE_EXTRA_CA_CERTS，勿改系统信任。`GET /mobile/api/connection` 返回 200 后可配对。桌面设置 VCPCHAT_LOCAL_CORE_WORKSPACE=repair11。主机默认建立诺宝 · R1.1（nobao）、主要对话（default），小竹为独立 AA 联络人。
- 同一 R11_ROOT 与 R11_TLS_PORT 下执行 `node scripts/repair-r11/host/device.cjs pair desktop --notifications --approve-tools`，只把返回的 pairingCode 交给原生客户端。移动端使用 `pair mobile` 与 /mobile/。配对码一次性使用。可用 list 检查设备，用 revoke 加设备 ID 撤销。普通审批不含可信人类授权。此实例不开通正式信任。
- 原生 /AdminPanel/ 使用 host/admin.json 的隔离用户名和口令。插件清单、开关和配置走主进程 /admin_api/plugins，使用 host/plugin-state。合成业务数据在 host/plugins、host/diary、host/vector、host/core 等目录。文件工具默认仅授权 R11_ROOT/workspace。桌面 ProjectForge 使用桌面安装内的原生实现。
- SIGTERM 发给 start.cjs，等待退出后重启。服务端使用原生关闭与恢复，插件开关、合成历史、身份和证书保留。日志为 host/server.log。仅在主机退出后清理本次生成的临时中继信任库。发生异常退出时保留现场，勿删除未决记录或直接重发。

bwrap 隔离进程、文件系统和 HOME。程序、依赖和桌面资源只读挂载，配置信息由独立状态目录承接。Node 的 TCP 与 DNS 默认限回环，宿主与模型中继共享本机网络。此配置只面向本批合成资料和已核验插件，不提供不可信原生程序的系统级断网保证。新实例首次装配使用原生关键词分类，避免启动时为插件描述与分类逐项请求向量。显式日记检索、索引更新和按需模型调用仍走中继。未配置语义组时 LightMemo 不扩展语义分组。

普通启动默认关闭工具正文记录。专用测试端口 R11_TEST_PORT 仅在 1024 至 65535 时选择独立记录配置 qa-records.json 与库 records.sqlite。原生 Core 消息、工作与必要回执保持原有语义。合成 Agent 仅显式授予 nobao 日记本读取权限，未授予个人写入域。OneRing 记录位于隔离目录 host/onering。

上述默认值适用于全新隔离目录。先前试验的 ToolConfigs 和授权文件不自动改写，正式体验使用单独的新根目录。
