# Mac 日用版增量更新

仅在已有日用版上替换桌面代码。云端版、独立开发版和公开发行构建各自沿用原流程。
从已核实的安装清单取得当前 Git 提交和 app.asar 的 SHA-256，使用本次目标提交的干净工作树准备增量。

```sh
python3 scripts/daily-mac/prepare.py "$current" "$asar_sha256" "$output"
```

将输出目录作为完整单元传到 Mac 并比对传输摘要。在可信目录中用原安装的 Electron 运行。签署前先看 `--check` 的结果。若没有桌面运行文件变化，保留现有应用，不签名、不切换。依赖、删除或非代码资源变更须走完整构建。

```sh
app="$HOME/Applications/VCPChat.app"
exe="$app/Contents/MacOS/VCP聊天客户端"
next="$PWD/VCPChat.app"
export ELECTRON_RUN_AS_NODE=1
"$exe" stage.cjs "$app" "$next" --check
```

本机专用自签证书按已确认的指纹、有效期、签名用途和自签名校验识别，不修改系统信任。首次由临时签名迁移时，须由机主指定钥匙串中可用于代码签名的身份，将证书的完整 40 位公开指纹传入 `VCP_MAC_DAILY_SIGNER`。后续默认只复用与已安装版本匹配的身份，并验证旧版的指定要求。无匹配身份时停止签名，保留旧程序。构建不创建证书、不导出私钥、不改变钥匙串信任。首次迁移可能仍需机主确认系统访问。

```sh
"$exe" stage.cjs "$app" "$next"
if test -d "$next"; then
    candidate="$next/Contents/MacOS/VCP聊天客户端"
    "$candidate" verify.cjs "$next/Contents/Resources"
    "$candidate" abi.cjs "$next/Contents/Resources/app.asar"
fi
unset ELECTRON_RUN_AS_NODE
```

如只需独立演练，使用空白的 `rehearsal/VCPChat.app` 目标和 `--rehearsal` 参数。该包只供离线检验，不用于替换日用版。

正式切换前，在已登录的桌面会话确认日用版已就绪、无在途工作，且运行环境没有额外配对或路径覆盖。在已核验的增量目录中执行以下命令。

```sh
ELECTRON_RUN_AS_NODE=1 "$exe" apply.cjs --check
ELECTRON_RUN_AS_NODE=1 "$exe" apply.cjs --apply
```

入口只请求当前日用版正常退出。已安装的原生更新执行器负责等待退出、复核版本与绑定、交换应用、启动、验收与回退。结果在当前目录的 `result.json`，成功后原程序保留在该目录的 `VCPChat.app`。未取得结果时先核对原进程，勿再次发起。

核对启动操作号、构建、进程和 ready 回执。进度中的 `keychain-access` 表示系统正在处理原配对存储访问，不能据此判断配对失效。等同一窗口返回，不能重复启动、代点确认或替换用户资料。

固定签名能验证两个版本来自同一身份。没有 Team ID 的本机自签构建可能被钥匙串按每版的 CDHash 分开授权。确认有无系统提示需要结合更新回执与本次启动对应的系统授权事件，不能仅以恢复连接或读取耗时判定。

使用 Apple Development 身份的日用版继续固定已安装证书和应用标识，同时核验 Mac 开发签名链与旧版的指定要求。普通增量更新不会切换证书。首次从本机自签身份迁移时，先核对原应用、隔离验证过的开发身份和回退包，只改变签名及构建清单，保留 ASAR 和资料目录，再单独验证后续换版。首次授权与后续换版应分开统计，禁止修改钥匙串 ACL。
