# 安装与发布验收

[English](RELEASE.md) · **简体中文** · [桥接器指南](README.zh-CN.md)

VTB 0.3.0 稳定版使用协议 2。下载[发布文件](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0)，安装前对照 `SHA256SUMS.txt` 校验压缩包。npm 包含运行文件和桥接器指南，源码 ZIP 另含两个客户端技能和测试。

`dev` 分支构建的是 **VTB 0.3.1 RC.1**（`0.3.1-rc.1`）。上面的下载链接指向 0.3.0 稳定版。Broker、适配器和查看器应使用匹配版本。启用写入前用 `info` 核对[协议特性](PROTOCOL.zh-CN.md#协议-2-特性发现)、版本和实例。试用时选择新的安装目录和私有运行目录。

## 以普通用户构建并安装

从源码构建需要 Node.js 20 或更高版本、npm 和可用的 node-pty 原生组件。构建 RC.1 时先检出 `dev`，核对 `bridge/package.json` 的版本。进入源码的 `bridge/` 目录后执行以下命令。

```sh
npm ci
npm run package -- ../release-0.3.1-rc.1
```

每次选择新的输出目录，其中会生成已整理的包目录和压缩包。npm 报告完整性信息、文件数和版本。压缩包含依赖锁定文件、许可证、运行源码、公开 JSON Schema、参考客户端和协议指南。源码中的手册位于 `doc/bridge/`，打包脚本将手册复制到安装包根目录。从源码构建时，保留与 `bridge/` 同级的 `doc/`。测试夹具、运行时工作文件和开发依赖不打入压缩包。发布需由操作员另行执行。

以下 PowerShell 示例把压缩包安装到用户拥有的新目录。按实际情况替换路径和版本，每个版本单独安装。

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'VTB/install/0.3.1-rc.1'
npm install --prefix $prefix --no-audit --no-fund ../release-0.3.1-rc.1/visible-terminal-bridge-0.3.1-rc.1.tgz
$vtb = Join-Path $prefix 'node_modules/.bin/vt-bridge.cmd'
& $vtb --help
```

Unix 同样使用 `npm install --prefix`，指定用户拥有的绝对路径。可执行文件为 `<prefix>/node_modules/.bin/vt-bridge`。两个平台的公开 Node 入口都是 `<prefix>/node_modules/visible-terminal-bridge/src/cli.js`。将此路径填入 CLI 或 stdio MCP 客户端配置，无须修改系统 PATH。

试用时选择新的私有运行目录。启用写入前通过 [Broker 发现](BROKER.zh-CN.md)核对路径、版本和实例。[为每个客户端单独授权](ACCESS.zh-CN.md)，按[交接流程](CLIENTS.zh-CN.md)操作。升级前保留所需证据，迁移活动工作需要操作员授权。旧 Broker 空闲后用匹配的旧 CLI 停止它。确认注册信息已移除，再启动新 Broker、重签普通授权、更新实例锁定和客户端设置。[托管授权](BINDINGS.zh-CN.md)可在原私有运行目录内重签。现有实例不会被在线替换。验收完成前保留旧安装目录。确认 `$prefix` 指向已停用的安装后，可执行以下卸载命令。

```powershell
npm uninstall --prefix $prefix visible-terminal-bridge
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
| 安装 | 全新用户安装目录、命令入口和 Schema、真实 PTY 的带条件写入、活动会话阻止停机、正常关闭及仅卸载目标版本。 |

源码 CI 矩阵覆盖 Windows、Linux 和 macOS 的 Node 20、24、26。它运行原生套件、公开 CLI 和 MCP、独立参考客户端及包安装测试。三个系统都测试托管授权。Windows 任务另测按需启用的 PTY 恢复，包括无人认领时过期。Node 24 任务还运行可选的 OpenSSH 回环。桌面界面和真实远程目标需操作员另行核验。不能仅凭 CI 矩阵的配置判定某平台通过。记录准确提交、套件命令和实测结果，间歇性回归还应保留初次失败证据。
