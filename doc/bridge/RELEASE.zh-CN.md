# 安装与发布验收

[English](RELEASE.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

下面从 `main` 分支构建 **VTB 0.5.0（协议 3）**。安装包包含 Broker、命令行工具、会话管理器和 MCP 适配器。

第一次试用可以[直接运行源码](README.zh-CN.md#启动与安装)。想要一份带离线手册的独立安装时，再按下面的步骤打包。

Broker、适配器和查看器应使用匹配版本。启用写入前用 `info` 核对[协议特性](PROTOCOL.zh-CN.md#协议-3-特性发现)、版本和实例。试用时选择新的安装目录和私有运行目录。

## 升级到 0.5.0

协议 2 已停用。Broker、终端视图、CLI、MCP 适配器和远程中继都要支持协议 3。只支持协议 2 的客户端会收到 `UNSUPPORTED_VERSION`。运行中的 PTY 无法迁移到新 Broker。

1. 保存需要的日志，用原客户端完成在途任务并结束会话。如需并行试用新版，请给它单独的安装目录和运行目录。
2. 原 Broker 空闲后，用配套的旧 CLI 停止它。更新各客户端的启动路径，使用 SSH 中继时一并更新远端启动命令。
3. 启动新 Broker，检查 `info` 返回的 `version: "0.5.0"`、`protocol: 3` 和运行目录。重新签发普通授权，更新固定的实例 ID，再启用写入。[Broker 升级步骤](BROKER.zh-CN.md#容量与升级)

## 以普通用户构建并安装

从源码构建需要 Node.js 20 或更高版本、npm 和可用的 node-pty 原生组件。构建时先检出 `main` 分支，核对 `bridge/package.json` 的版本。进入源码的 `bridge/` 目录后执行以下命令。

```sh
npm ci
npm run package -- ../release-0.5.0
```

每次选择新的输出目录，其中会生成已整理的包目录和压缩包。构建脚本会输出完整性信息、文件数和版本。压缩包含依赖锁定文件、许可证、运行源码、公开 JSON Schema、参考客户端和协议指南。源码中的手册位于 `doc/bridge/`，打包脚本将手册复制到安装包根目录。从源码构建时，保留与 `bridge/` 同级的 `doc/`。测试夹具、运行时工作文件和开发依赖不打入压缩包。发布需由操作员另行执行。

以下 PowerShell 示例把压缩包安装到用户拥有的新目录。按实际情况替换路径和版本，每个版本单独安装。

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'VTB\install\0.5.0'
npm.cmd install --prefix $prefix --no-audit --no-fund ..\release-0.5.0\visible-terminal-bridge-0.5.0.tgz
if ($LASTEXITCODE) { throw 'Package installation failed' }
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\trial-" + [guid]::NewGuid().ToString('N'))
$vtb = Join-Path $prefix 'node_modules\.bin\vt-bridge.cmd'
$tui = Join-Path $prefix 'node_modules\.bin\vtbtui.cmd'
& $vtb info
& $tui --help
```

首次启动前，`info` 可能显示 Broker 离线。先核实包版本和新的运行目录，再在同一个 PowerShell 里运行 `& $vtb start` 和 `& $tui` 打开[会话管理器](README.zh-CN.md#会话管理器)。按 `Q` 退出管理器。确认试用实例空闲后，用 `& $vtb stop` 停止它。安装目录下的 `node_modules/visible-terminal-bridge/` 包含离线文档和[中英文 SIT 指南](SIT.zh-CN.md)。

Unix 同样使用 `npm install --prefix`，指定用户拥有的绝对路径。命令行入口为 `<prefix>/node_modules/.bin/vt-bridge`，会话管理器为 `<prefix>/node_modules/.bin/vtbtui`。两个平台的公开 Node 入口都是 `<prefix>/node_modules/visible-terminal-bridge/src/cli.js`。将此路径填入 CLI 或 stdio MCP 客户端配置，无须修改系统 PATH。

试用时选择新的私有运行目录。启用写入前通过 [Broker 发现](BROKER.zh-CN.md)核对路径、版本和实例。[为每个客户端单独授权](ACCESS.zh-CN.md)，按[交接流程](CLIENTS.zh-CN.md)操作。[托管授权](BINDINGS.zh-CN.md)可在原私有运行目录内重签。现有实例不会被在线替换。验收完成前保留旧安装目录。确认 `$prefix` 指向已停用的安装后，可执行以下卸载命令。

```powershell
npm.cmd uninstall --prefix $prefix visible-terminal-bridge
```

## 独立参考客户端

`examples/client.mjs` 仅依赖 Node 标准库。把它复制到源码目录外，保留示例中的相对路径。它使用公开的 stdio 中继和[协议](PROTOCOL.zh-CN.md)，不导入实现源码。本地使用时，将 `VTB_CLI_PATH` 设为已安装的公开 Node 入口，`VTB_RUNTIME_DIR` 设为选定目录，`VTB_CREDENTIAL_FILE` 设为分配给它的委派文件。使用 SSH 时改为选择可信[远程端点](REMOTE.zh-CN.md)。前三条命令可用具备读取权限的 observer 授权执行。

```sh
node examples/client.mjs list
node examples/client.mjs screen SESSION_UUID
node examples/client.mjs watch SESSION_UUID
node examples/client.mjs audit SESSION_UUID
node examples/client.mjs recording SESSION_UUID
```

`watch` 先打印初始快照，再打印下一次屏幕变化或私密边界，然后断开，传输时限为 35 秒。后两条命令需相应的审计或录像权限。示例仅读取第一页。判断记录是否完整前，检查 `more`、`next` 和 `gap`。

在受控、用完即可丢弃的 TUI 上测试按键时，先锁定已验证的 `VTB_BROKER_INSTANCE_ID`，选择含 read、lease 和 input 的授权。此示例客户端未发送 `conversationId`，请使用专属、未设置 `--require-conversation` 的测试授权。执行 `node examples/client.mjs key SESSION_UUID left`。客户端会获取租约、读取当前版本、提交一次指定按键、查询回执并释放租约。

## 验收范围

| 范围 | 所需证据 |
| --- | --- |
| 原生 Windows 11 | PowerShell 和 CMD、真实 ConPTY、Broker 故障与并发恢复、ACL、授权、多个查看器与 Agent 竞争。真实桌面套件需在空闲的交互式 Windows Terminal 桌面上单独运行。 |
| Linux 和 macOS | 真实 Unix PTY、shell、套接字所有权及权限、信号退出、残留套接字恢复、连接与重连。逐台记录。 |
| CLI 与 MCP | 一致的协议 Schema 导出、官方 stdio SDK、独立客户端、授权隔离、租约与操作时限、私密屏幕、只读事件与回放。 |
| 远程 | 先运行可选 SSH 回环。双机验收还需验证端点和来源限制、中断传输、目标上仍存活的同一 PTY，以及人工交接后重新读取。 |
| 安装 | 全新用户安装目录、两个命令入口、双语指南、Schema、真实 PTY 的带条件写入、活动会话阻止停机、正常关闭及仅卸载目标版本。 |
| 硬件实验室 | [串口软件回环](SIT.zh-CN.md#没有板卡也能试的回环练习)用于检查终端客户端和日志链路。测试计划要求的物理 UART、BMC SOL 或跨机测试应分别留存证据。 |

源码 CI 矩阵覆盖 Windows、Linux 和 macOS 的 Node 20、24、26。它运行原生套件、公开 CLI 和 MCP、独立参考客户端及包安装测试。三个系统都测试托管授权。Windows 任务另测按需启用的 PTY 恢复，包括无人认领时过期。Node 24 任务还运行可选的 OpenSSH 回环。请查阅各项跳过记录。包括 macOS 在内，Bash 命令分流都要求 Bash 5 或更高版本。桌面界面和真实远程目标需操作员另行核验。不能仅凭 CI 矩阵的配置判定某平台通过。记录准确提交、套件命令和实测结果，间歇性回归还应保留初次失败证据。
