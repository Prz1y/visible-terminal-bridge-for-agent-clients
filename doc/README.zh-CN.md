# Visible Terminal Bridge（VTB）

[English](../README.md) · **简体中文** · [Codex 接入](codex/README.zh-CN.md) · [Antigravity 接入](antigravity/README.zh-CN.md) · [CLI 与 MCP](bridge/README.zh-CN.md) · [文档中心](INDEX.zh-CN.md)

VTB 让你和 AI Agent 共用一个终端。比如，Agent 通过 SSH 在服务器上跑测试，脚本停下来让你选网口。你可以直接在窗口里输入编号，然后把控制权交还给 Agent。整个过程用的是同一条 SSH 连接。

多个窗口可以同时看输出，同一时间只有一方能输入。终端会话由本机的 Broker 进程维护。只要 Broker 和 Shell 还在运行，你就能关掉窗口，稍后再接回去。

[下载稳定版 0.4.0](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.4.0) · [从源码运行 0.4.0](#在-windows-11-上试一次)

## 现在谁能输入？

看终端底栏就能知道谁在操作。下图来自 Windows Terminal。

| 底栏显示 | 含义 |
| --- | --- |
| ![AGENT codex](images/20261224103652.png) | Codex 有输入权限。默认情况下，你一打字就会接管。 |
| ![AGENT antigravity](images/20261224103615.png) | 现在由 Antigravity 操作。切换客户端时，底栏的名称也会变。 |
| ![YOU](images/20261224103600.png) | 你已接管。按 `Ctrl+]`，松开后再按 `g` 交还控制权。 |
| ![AVAILABLE](images/20261224103607.png) | 现在无人操作。你可以直接输入，Agent 需要先申请输入权限。 |

使用 VTB 0.4.0 时，向上滚动鼠标就能[回看历史](bridge/VIEWER.zh-CN.md#滚轮回看)，不影响 Agent 操作。向下滚到底或按 `Esc` 返回实时画面。想选中文字，按 `Ctrl+]` 再按 `c`，画面会停在当前位置。

如果装的是 **0.3.0**，请按 `Ctrl+]` 再按 `c`，用 `PgUp/PgDn` 翻页。这个版本在 Windows Terminal 里滚动时，滚轮可能被转换成方向键，意外接管终端。

如果担心误触，可以在打开窗口的客户端设置 `VTB_AUTO_TAKEOVER=0`。设置后，只有在 Agent 操作时，才需要先按 `Ctrl+]`，松开后按 `t`。等底栏显示 `YOU` 再输入，之前按下的键不会补发。[接管设置](bridge/VIEWER.zh-CN.md#自动接管)

## 在 Windows 11 上试一次

本地演示需要 Git、Node.js 20 或更高版本、npm、PowerShell 和 Windows Terminal（`wt.exe`）。后面还要接入客户端的话，建议用 Node.js 24 或 26。演示不需要 AI 账号、API 密钥或服务器。

**1. 安装开发版依赖。** 打开新的 PowerShell 窗口。已在开发版仓库根目录时，只需执行最后一行。

```powershell
git clone --branch dev https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients.git
Set-Location visible-terminal-bridge-for-agent-clients
npm.cmd ci --prefix .\bridge
```

**2. 打开共享终端。** 在刚才的 PowerShell 里继续执行。这里用 `demo` 模拟一个已经拿到输入权限的 Agent。

```powershell
$cli = (Resolve-Path .\bridge\src\cli.js).Path
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\demo-" + [guid]::NewGuid().ToString('N'))
$session = node $cli new --name demo --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not create the demo session' }
$info = node $cli info | ConvertFrom-Json
$demoLease = node $cli acquire $session.id --agent demo | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the current input owner' }
$view = node $cli open $session.id | ConvertFrom-Json
if ($view.state -ne 'attached') { throw $view.reason }
```

如果没有弹出新窗口，运行 `node $cli attach $session.id`，在当前窗口继续演示。[常见问题](bridge/README.zh-CN.md#常见问题)

**3. 接手，再交还。** 看到底栏显示 `AGENT demo` 后，在共享终端里输入下面的命令。看到进程号后，按 `Ctrl+]`，松开后再按 `g` 交还控制权。

```powershell
Write-Output "Shared shell PID $PID"
```

**4. 核对进程号。** 回到最初的 PowerShell 窗口。如果刚才用的是 `attach`，先按 `Ctrl+]` 再按 `d` 退出视图。执行下面两行，`$session.pid` 应该和刚才打印的进程号一致。

```powershell
$session.pid
(node $cli read $session.id | ConvertFrom-Json).lines
```

在同一窗口运行 `node bridge/src/tui.js` 打开[会话管理器](bridge/README.zh-CN.md#会话管理器)。上下键预览，Enter 进入，Ctrl+] 后按 d 返回。开发版的 Broker、查看器和适配器统一使用协议 3。正式版 0.4.0 使用协议 2，请分开运行。

## 让 Agent 接进来

想让 Agent 试试刚才的终端，可以先留着演示会话和最初的 PowerShell 窗口，再按下面的指南分别给客户端授权。

| 任务 | 指南 |
| --- | --- |
| 让 Codex 读屏和输入 | [安装 Codex Skill，验证 CLI](codex/README.zh-CN.md) |
| 让 Google Antigravity 接管终端 | [配置 stdio MCP 服务](antigravity/README.zh-CN.md) |
| 把 VTB 接入其他 Agent 软件 | [按宿主选择 CLI、MCP 或工具调用](AGENT-INTEGRATION.zh-CN.md) |
| 看懂一次输入怎样到达终端 | [工作原理、控制权与断线恢复](HOW-IT-WORKS.zh-CN.md) |
| 开发自己的适配器或终端前端 | [接口对照、协议示例和验收清单](ADAPTER-REFERENCE.zh-CN.md) |
| 保存长时间刷屏的测试日志 | [开启输出缓冲，在测试前启动持续导出](bridge/OUTPUT.zh-CN.md) |
| 连接另一台机器上的 Broker | [OpenSSH 转发指南](bridge/REMOTE.zh-CN.md) |

MCP 客户端默认提供 10 个只读工具。开启写入模式后再增加 10 个，实际可用范围由授权决定。每个工具的用途见 [MCP 工具速查](bridge/README.zh-CN.md#mcp-工具速查)。

日常 SSH 测试只需在**共享终端里**运行 `ssh -tt user@host`。保留主机密钥校验。登录优先用 SSH 密钥，需要输入密码时先了解[私密输入](bridge/SECRETS.zh-CN.md)。关闭查看窗口和 SSH 断线是两回事，遇到断线要另行确认远端任务状态。

演示结束后，在**最初的 PowerShell 窗口**执行以下命令，结束演示 shell 并停止它的 Broker。`Ctrl+] d` 只会分离视图。

```powershell
node $cli close $session.id
node $cli stop
```

## 支持范围与限制

- [VTB 0.4.0](bridge/RELEASE.zh-CN.md#以普通用户构建并安装) 修复了租约到期、操作重试和交接时的读屏问题。多个对话共用一份授权时，可以[要求每个对话传入独立的 UUID](bridge/ACCESS.zh-CN.md#多个对话共用一份授权)。
- VTB 0.4.0 使用协议 2。[发布前的自动化测试](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51499966886)覆盖 Windows、Ubuntu 和 macOS 上的 Node.js 20、24、26。macOS 的 Node.js 20 在 Intel 上测试，24 和 26 在 Apple Silicon 上测试。自动打开窗口和切换标签页需要 Windows Terminal。
- 升级前请先[检查活动任务](bridge/BROKER.zh-CN.md#容量与升级)，运行中的终端无法迁移到新 Broker。[托管授权](bridge/BINDINGS.zh-CN.md)可重新签发凭据。[Windows 会话恢复](bridge/RECOVERY.zh-CN.md)需要提前启用，并且辅助进程在 Broker 崩溃后依然存活。
- VTB 的授权控制哪些客户端能操作终端。操作系统权限、Agent 审批和沙箱规则仍然有效。终端输出可能包含不可信的指令。[访问控制](bridge/ACCESS.zh-CN.md) · [审计与回放](bridge/AUDIT.zh-CN.md)

## 许可证

[Apache License 2.0](../LICENSE)

## 致谢

感谢 [@saog0721](https://github.com/saog0721) 为项目开发提供 OpenAI API 额度。

---

Built with Codex. Designed for humans. Claude is not officially supported.
