# 端脑云 2 号机的开发与更新

从当前 Git 工作树定位源码。仓库根目录的 update.sh 仍负责上游更新。端脑云使用本目录的 update.sh。

## 常驻开发与日用投放

端脑云 2 号机常驻运行开发 Core。各端开发客户端连接同一实例，持续体验新成果。涉及 Core 的更新，在授权范围内用下方流程更新常驻版，核对实际运行版本，从受影响的客户端或后台任务验证结果。隔离实例用于复现问题和验证风险。仅跑过临时实例时，交接中明确常驻版尚未更新。

结合真实使用效果、稳定性和数据兼容性判断成熟度。成熟后再按授权更新腾讯日用生产。开发环境和日用生产各自保留数据、配置、配对和执行记录，发布代码时不随包复制这些状态。

## 在工程根目录构建

用 Node 24 和各应用锁定的依赖。新装依赖见项目首页，FileOperator 另有自身锁文件。当前 Linux x64 工程已备有对应的搜索器、Vexus、CDS 和 ProjectForge 二进制。仅更新前端且原生输入和 ABI 未变时，执行以下命令。

```sh
export PATH="$HOME/.nvm/versions/node/v24.22.1/bin:$PATH"
npm run build:mobile
node apps/desktop/scripts/build-portable-agent-owner.cjs apps/desktop
node apps/desktop/scripts/build-sandbox-preloads.cjs apps/desktop
npm --prefix apps/server/AdminPanel-Vue run build
node apps/server/scripts/ensure_admin_panel.js --check-only
```

移动构建会先产生依赖的共享渲染规则。全量重新编译原生组件时使用项目原有的 npm run build 和对应 Rust 工具链。单独打包复用现有资产，不自动安装依赖。

## 验证及发布

```sh
deploy/duannao2/check-reg.sh
deploy/duannao2/验证自主活动.sh
deploy/duannao2/update.sh pack
deploy/duannao2/update.sh check
```

两项开发验证在临时目录使用 Git 索引、合成资料和回环服务。Windows 端只比对程序时，从输出目录运行本目录下的 windows/source-list.py，生成 app-hashes.json。

pack 只打包 codex/r3-use-1219 的已提交源码，校验后输出到工程根目录的 .artifacts/duannao2/。哈希命名的本地 .tgz 验证完可以删除。check 通过已配置的 SSH 别名核对主机及工作状态，有排队、执行、等待审批、取消中、待归档回复、在途工具或活动委托时会拒绝切换。仅有待核对话题时会显示数量并继续检查。更新不会解除话题暂停、重试工具或改写未知回执。

明确需要实际更新时运行本目录的 ./update.sh deploy。它会重新打包、上传并调用服务器的 switch.py。./update.sh switch 后接服务器已有归档的 SHA-256 可切换兼容版本。两种命令均可能重启服务。connect.sh 使用既有 SSH 隧道配置。

本机专属 host/、Windows 启动器、依赖和构建产物不进入 Git。host/hostname 保存已核实的目标主机名。host/ 里的 PM2、HTTPS、切换及检查脚本是对应服务器文件的副本，常规代码发布不会直接覆盖它们。SSH 配置和密钥继续由本机 SSH 管理。

服务器上的 switch.py 与同目录的 core_update_idle.py 一起使用。后者来自仓库 scripts/core_update_idle.py，与 Linux 原生更新入口共享检查规则。仅适用于继续使用兼容账本的程序更新。

## Windows 本机工具

云端版的分布式插件在提供它的 Windows 设备上运行。在配对后台的插件配置页点「打开本机插件管理器」，搜索插件，选择「编辑配置」→ config.env，保存后按提示重开。插件参数由本机 Profile 保存。VirusTotal 的 GetReport 只查询文件哈希，需有效的 VT_API_KEY。

Windows 启动器沿用系统时区。向 Windows Python 注入 IANA TZ 可能让 datetime.now() 与 dateparser 对相对时间的解析产生时差。验收短闹钟时核对到点窗口，不能只看设置回执。

## 2026-12-23 按需查询工具说明

本轮在 Integrated `53713fee` 上定向接入 [VCPToolBox 8484bc25](https://github.com/lioensky/VCPToolBox/tree/8484bc25e2ee1817a6cddab91b94d78e96b3293a)，候选 `69827725`。仅接入本功能，不推进全量继承基线。取用的 6 个上游文件中，ToolQuery 清单内容直接继承，按本仓惯例以 .block 交给原生插件状态管理。另 5 个文件按运行路径适配。

- ToolQuery/index.js 仅将查询源改成本次请求可见的插件表。jevToolCallExp.js 继承指令查询和别名解析，沿用本地准入。nodeToolScope.js、messageProcessor.js 和 dynamicToolRegistry.js 复用已认证的设备绑定及原生动态清单。Core 虚拟话题工具继续走现有传输。执行、审批、撤销和未确认副作用均由原路径处理。
- 2 号机用本目录 CoreAvailableTools.txt 作为 TVStxt 同名文件，启用 ToolQuery，动态工具 maxExpandedPlugins 设为 0，仍支持明确要求展开。角色移除重复工具箱和使用说明，保留日记检索。常规 switch.py 会带入现有 TVStxt、ToolConfigs，插件状态和角色在版本目录外。其他实例未更换模板。ContextFoldingV2 未改变。
- 原生 Rust 单节点索引能生成却无法在重启后载入。保留非空、唯一标识及多节点连通性校验，单节点允许恰好一个零入度节点。更换构建件后用原快照通过冷启动召回。重新构建时需同时更新 assemble.sh 使用的 Linux .node 文件。

可核实的部署与验收窗口为 22:02 至 22:20（UTC+8，约 18 分钟），前期调研用时未精确记录。定向取源未调用 Git 合并，整树预检分类不适用。服务端 pack 一次，复用前端资产，Rust 开发库构建一次，未运行远程 CI。最初 WebSocket 测试退出等待已修正。原 Rust 测试通过，增加单节点落盘重载后复现失败，修复后 cargo test --offline --locked --lib warped_chunks 通过 9 项。Node 24 定向原生套件 52 项通过，包括两个合成配对设备同名工具和重连。未做真实桌面验收。

2 号机在用版本定向更新，未切换整包。真实 doubao-seed-2.1-pro 使用同一无历史问题，日记编号完全匹配，首轮输入从 95,360 降至 4,335 Token。未指名工具和指定计算器的请求均先查询用法再执行，回执与最终结果一致。普通聊天和计算仍召回唯一验收日记，保留当前原生召回策略。

### 高级回复与原生 FC

正式启动入口 startServerCoreHost 在开放服务前由 TavernAuthoring.ensureDeployed 初始化共享文档。新库复用随包发布的官方目录，所有内容规则关闭。FC 是单独的请求开关，默认仅单聊、关闭。已有目录照原样保留，包括主动删空的目录。迁移旧版时，只为原先开启了工具注入的已有对象保留 FC 开启覆盖。若旧历史有尚未归入共享文档的非空规则，或同一对象各话题的旧开关不一致，停止迁移并保留事实，不能猜测覆盖。运行时设置和对象覆盖共用原版本号，已接纳的工作不重算。

打包须带上 VCPChatTarven.official.json 和 hostedNativeFc.js。切换前检查目标版本支持此文档，启动后在现有只读探针检查规则版本及 FC 配置，不能用规则条数判断初始化与否。禁止为回退删除配置、覆盖旧数据库或让不识别 FC 文档的旧程序接管写入。授权编辑端沿用已配对的 config 权限，无需在部署时配对临时设备。

## 单聊思考强度

在后台「语义模型路由器」中编辑 VCPNobao，绑定角色 ID nobao，默认模型和各路由均使用 doubao-seed-2.1-pro，容灾模型留空。默认档位和「日常交流」均为 minimal，「感受与建议」为 medium，「推理与工程」为 high。阈值 0.18，用户与上一条回复权重 0.7 和 0.3。修改后保存，再用示例文本预览。清空角色绑定并保存即可撤销自动选档。旧环境变量 VCP_CHAT_EFFORT_AGENT 已停用。升级继续保留本机 SemanticModelRouter.json。

自动绑定只作用于该模型的桌面和手机直接单聊。群聊、自主任务、外部来源、重定向模型沿用原路径。句首明确要求“轻量回答”或“深度思考”时，本轮直接采用指定档位。其余请求由原生路由使用 RAG 向量选档，未命中或向量不可用时采用预设默认档。路由选“跟随模型”时命中不传参数。工具续轮沿用本轮的推理强度。

## New API 同源 HTTPS 直连

在 2 号机 config.env 里用 VCP_MODEL_DIRECT_ORIGIN 指定完整 HTTPS 源（不带路径或末尾斜杠），VCP_MODEL_DIRECT_IP 指向已核实的腾讯云源站。两项均存在时才启用。原 API_URL、认证、Host、SNI 和证书验证保持不变。仅同源模型请求使用该连接，其他站点与本机路由沿用原网络配置。不要全局替换 hosts。

启用后，模型流量不经过入口 Cloudflare。直连在 2 秒内未建立 TLS 或出现可恢复的建连错误时，使用同一主机名的普通 DNS 建连。证书校验失败、收到 HTTP 错误、上传后中断都不会触发本层重发。原有上层重试与未知回执保护保持不变。PM2 中 ModelTransport 日志记录新建 TLS 连接的去向，长连接复用不会逐请求打印。

迁移源站时同步核实地址和证书。如需恢复全公网路径，移除这两项并在空闲时重启 Core 和管理服务。发布更新时沿用已有的 config.env 保留机制。

## R3 云端签署和运行状态

2 号机使用 personal 工作区，角色为 nobao。QLL-6 云端版持有签署身份，Mac 云端版可发起委托、查看进度和交付。普通配对、后台 Owner 会话、签署身份登记、委托与自主许可各有独立的用途。更换设备时先核对原登记及授权状态，不能把旧身份私钥迁往另一台机器。

- Core 的 config.env 沿用 VCP_CORE_R3_HOME、VCP_CORE_R3_ANCHOR、VCP_CORE_R3_PERSISTENT、VCP_CORE_R3_FINGERPRINT、VCP_CORE_R3_DEVICE_ID、VCP_CORE_R3_NATIVE_OWNER、VCP_CORE_R3_NATIVE_SPACE 和 VCP_CORE_R3_REVIEW_MODEL。HTTPS 入口仅转发携带认证和存储身份的原生登记、会话验证和撤销请求，Core 继续校验绑定设备、工作区、来源、指纹和权限。更新入口脚本时保留这些路由。
- state/responsibility 存放签署登记、责任库、资料目录和公开绑定。state/workspace 是绑定工作区。签署端保留原 profile。更新保留这些资料及 Core 数据库，按原生流程核对待审和在途工作。更新后核对服务确实打开了原 responsibilities.sqlite，并查原话题的委托状态及交付次数。普通聊天可用不能证明 R3 已挂接。
- 防回滚记录单独位于 /dev/shm。正常 PM2 重启和程序更新不会清空它。容器重启或重建可能丢失该记录，届时保留现场，停止派工并核对原签署和责任头。1 号机的备份任务包含 state 内的责任资料，不能用同一份备份重建独立信任锚或自动恢复派工。

## 跨端新话题列表自动同步（2026-12-24）

Core 在桌面观察流的首次连接、重连和 10 秒心跳附带可见话题版本摘要。变更后桌面重读已认证的 desktop-directory，合并到原生配置队列，通知当前列表重读。没有心跳时约 16 秒做一次条件核对。排查时先区分 Core 是否已经收录话题、客户端 catalog.json 是否投影、当前列表是否可见。用话题 ID 交叉核对，设备时钟超前时 Core 的创建时间可能为空。

2 号机和 QLL-6 已上线。Mac 用临时读与配置会话运行同版桌面模块，与 QLL-6 实测双向新增和断线补齐。临时设备已撤销。Mac 正式窗口受钥匙串确认阻塞，签名新包等待正常退出替换。真实终端与模拟列表测试的边界见本机 2026-12-23 部署目录中的《跨端话题列表与断线恢复验收》。

### 已有托管 Core 的工具说明迁移

更新包须包含本目录的 `CoreAvailableTools.txt`、`apps/server/modules/upgradeToolGuide.js` 和原生 ToolQuery 插件。Core 启动时在注册表和插件加载前检查 `VarToolList=CoreAvailableTools.txt`。仅当托管实例仍使用已知的旧版全量模板、动态工具已启用且 ToolQuery 没有被停用或排除时，才写入缺失的原生插件登记，把原默认展开数量 4 改为 0，最后发布简表。保留自定义模板、非默认展开数量、其余分类设置和现有角色。切换后修改的配置不会因重启再次重置。没有管理状态目录的独立 ToolBox 不执行此迁移。

切换前备份 TVStxt 中的该模板、ToolConfigs 下的 `dynamic_tool_bridge.config.json` 及 ToolQuery 的原生登记状态（含原先不存在的情况）。核对启动日志中的迁移结果、ToolQuery 实际加载、按需精查和一轮模型用量。回退时先还原旧程序，再仅还原本次变更且仍匹配投放后版本的三项配置，避免覆盖后续编辑。不要回退对话、日记或执行账本。

### 旧版内置纯计算插件配置升级

首次更新时，用已核验的上一发行包与目标包中的原始内置清单调用目标版 nativePluginState.migrateInputState(folder, previousManifest, nextManifest, saved)。saved 取自 state.read。仅适用于同源、同目录、明确无外部资源且已有操作不变的插件。旧摘要本身不证明资源权限，不能用目标清单冒充旧发行包。先在内存核对旧版和新版 apply 均保留原选择、配置和说明，无法证明时保留旧状态并报告差异。

沿用既有加密备份和空闲切换。停服后复读核对原记录，只在 changed 为真时通过原 state.write 保存并回读，保留原 contract 以兼容本次回退。新摘要可直接兼容同类指令插入和重排。管理端保存保留原兼容摘要，回退前仍需确认旧版能读取最新配置。

### 结构化工具说明升级

保留用户的启停、插件配置和自定义说明。在切换锁内使用已核验的原包与目标包，调用
`node migrate-command-cards.cjs <旧版 apps/server 绝对路径> <新版 apps/server 绝对路径> <已核验的清单摘要文件> preview`。
摘要文件是以插件目录名为键、两个版本内置 plugin-manifest.json 或 .block 文件的 SHA-256 依次为值的 JSON 对象，首次升级旧状态时，包含已核验且资源边界不变的内置插件。此后仅变更调用卡无需重复迁移。
VCP_NATIVE_PLUGIN_STATE_DIR 使用原来的私有状态目录。预演核对通过后在写入进程停止时执行 commit 和 verify，再切换。兼容摘要保留旧版读取所需字段。配置、入口、插件级权限变化不得通过该机制迁移。

原生纯输入脚本继续使用插件级 permissions 空数组。混合服务中无需额外资源的独立动作，可在受信内置调用卡内使用 permissions 空数组、明确的 invocation.command、command 路由与参数声明。该声明是对实际实现的保证，不能用来标记会访问外部资源、私有记录、执行写入或按其他字段派发的动作。公开搜索只使用当前启用的检索服务与原生主体 publicOrigins 的交集，旧单来源仅代表原接收方。个人工程操作沿用既有根目录。不要通过修改描述、示例或外部清单授予权限。


已有纯输入权限的内置脚本升级为省略权限字段的上游原件时，同一迁移命令可核对旧授权、入口、目录内全部执行资产及原命令集。只有执行资产相同且原操作仍在时才保留原资格。没有旧凭据、变更资源权限或替换脚本的插件不能靠说明继承资格。

### 可选的 JEV 通道

已有私有信任目录可单独放置仅属主可读写的 jev.env。仅接受官方 TypeSafe 的 VCP_CORE_JEV_PROVIDER、VCP_CORE_JEV_URL、VCP_CORE_JEV_MODEL 和 VCP_CORE_JEV_API_KEY 四项。不要放进发布包或插件环境。配置后从部署机器做一次实际判断验证，不能用加载成功代替服务可用。该配置不改变第三方实验开关、工具清单和执行权限。

私有凭据模式沿用原生 JEV_PROXY_URL。启动时优先采用进程中的同名设置，否则读取服务端 config.env，留空保持直连。只作用于 JEV 的单独连接，不继承全局 HTTP_PROXY 或 HTTPS_PROXY。私有模式下调用方不能覆盖目的地、代理或密钥。配置无效时启动检查失败，代理不可达时不会自动换路重发。状态仅显示是否启用了代理。按服务商支持的访问范围使用。

群聊沿用独立设置和原生编排，服务端统一由 modules/jevClient.js 处理决策协议。使用 Gemini Decision 模型时须提供完整的决策接口地址，不能使用默认的 TypeSafe 地址代替。此项不会自动启用群聊、工具或图片采集。无桌面包需要携带 Groupmodules/jevGroupSessionOrchestrator.js 及 modes/jevDecisionMode.js，统一装配时会核验这条路径。

本次定向继承 [VCPToolBox 03c5697d](https://github.com/lioensky/VCPToolBox/blob/03c5697d84ba9655f975fc79e6f9247f6ac3e3f2/modules/jevClient.js) 的决策协议、显式图片参数、上下文估算及对应离线用例。保留私有凭据、错误脱敏和审批边界。未推进整仓继承基准。

### 匿名公开检索出口

默认直连。需要代理时在 Core 的进程环境设置 VCP_PUBLIC_SEARCH_PROXY（例如 http://127.0.0.1:7890），并在 VCP_PUBLIC_SEARCH_PROXY_ORIGINS 中填写需代理的检索服务 HTTPS 来源，多个来源用英文逗号隔开。按完整来源精确匹配，不带路径、末尾斜杠或通配符。空列表保持全部直连。不向整个 Core 设置 HTTPS_PROXY。

仅通过既有权限核验的个人公开检索子进程获得 Node 内置代理设置。该列表只选择路径，不授予资源。已选来源的本机代理配置无效或代理离线时，不自动换出口重发。服务配额、认证和地区错误按服务回执核对。模型、JEV、带凭据的插件和独立直连入口保留各自设置。
