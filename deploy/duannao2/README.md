# 端脑云 2 号机的开发与更新

从当前 Git 工作树定位源码。仓库根目录的 update.sh 仍负责上游更新。端脑云使用本目录的 update.sh。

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
