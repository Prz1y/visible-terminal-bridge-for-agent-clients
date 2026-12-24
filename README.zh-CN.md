# Visible Terminal Bridge（VTB）

> **VTB 0.3.1 RC.1** 已在 `dev` 分支提供，修复了租约过期、操作重试、读屏和控制权交接问题。多对话共用授权时，可[强制要求传入对话 UUID](docs/bridge/ACCESS.md#shared-agent-grants)。[构建候选版](docs/bridge/RELEASE.md#build-and-install-as-a-user)
>
> **VTB 0.3.0 正式版**支持按对话隔离输入、托管授权和可选的 Windows 会话恢复。[从 RC.3 升级有哪些变化](docs/DEV-AFTER-RC3.zh-CN.md) · [升级指南](docs/bridge/RELEASE.md)

[English](README.md) · **简体中文** · [下载 0.3.0](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.3.0) · [Codex 接入](docs/codex/README.zh-CN.md) · [Antigravity 接入](docs/antigravity/README.zh-CN.md) · [CLI 与 MCP](docs/bridge/README.zh-CN.md) · [文档中心](docs/README.zh-CN.md)

**你和 AI Agent 可以共用同一个终端。** 例如，Agent 已经通过 SSH 登录服务器，正在跑测试。你可以在窗口里看进度，随时接手排查，再把同一条连接交还给它。工作目录、环境变量和正在运行的程序都会保留。

VTB 用一个本地进程（Broker）维持终端**会话**。窗口只是查看和操作会话的**视图**。多个客户端可以同时看屏幕，同一时间只有一个 Agent 能获得输入权限，这份临时权限叫作**租约**。只要 Broker 和 Shell 还在运行，关掉窗口也能重新接回会话。

## 现在谁能输入？

看终端最下面一行。下图截自 Windows Terminal。

| 底栏显示 | 当前状态和操作 |
| --- | --- |
| ![AGENT codex](docs/images/20261223111903.png) | Codex 正在控制。你可以旁观，也可以直接打字接管。 |
| ![AGENT antigravity](docs/images/20261223111905.png) | 当前由 Antigravity 控制。多个 Agent 共用一个终端时，看名字就能区分。 |
| ![YOU](docs/images/20261223112246.png) | 你所在的窗口已接管。按 `Ctrl+]`，松开后再按 `g` 交还。 |
| ![AVAILABLE](docs/images/20261223111904.png) | 当前无人控制。你可以直接输入，Agent 则需要先申请租约。 |

**默认人类优先，打字就能接管。** 如果担心滚轮或误按打断 Agent，可以给打开窗口的客户端设置 `VTB_AUTO_TAKEOVER=0`。只有 Agent 正在控制时，才需要先按 `Ctrl+]` 再按 `t`，等底栏显示 `YOU` 后输入。被拦下的内容会丢弃，空闲时仍可直接打字。[查看接管设置](docs/bridge/README.zh-CN.md#接管与交还)

## 在 Windows 11 上试一次

准备好 Git、Node.js 20 或更新版本、npm、PowerShell 和 Windows Terminal（`wt.exe`）。新安装推荐 Node.js 24 或 26。这个演示只在本地运行，不需要 AI 账号、API 密钥或服务器。

**第一步，安装。** 新开一个 PowerShell 窗口，运行下面的命令。保留这个窗口，后面还要用它管理会话。

```powershell
git clone https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients.git
Set-Location visible-terminal-bridge-for-agent-clients
npm.cmd ci --prefix .\bridge
```

**第二步，打开共享终端。** 继续在仓库根目录执行。示例会创建独立的运行目录，并用 `demo` 模拟一个持有输入租约的 Agent。

```powershell
$cli = (Resolve-Path .\bridge\src\cli.js).Path
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\demo-" + [guid]::NewGuid().ToString('N'))
$session = node $cli new --name demo --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not create the demo session' }
$info = node $cli info | ConvertFrom-Json
$view = node $cli open $session.id | ConvertFrom-Json
if ($view.state -ne 'attached') { throw $view.reason }
$demoLease = node $cli acquire $session.id --agent demo | ConvertFrom-Json
```

**第三步，亲自接管。** 等新窗口底栏显示 `AGENT demo`，在**新窗口**里执行下面这条命令。看到输出后，按 `Ctrl+]`，松开后按 `g`。

```powershell
Write-Output "Shared shell PID $PID"
```

回到**最初的 PowerShell 窗口**读屏。屏幕里的进程号应该与 `$session.pid` 一致，说明两边操作的是同一个 Shell。

```powershell
$session.pid
(node $cli read $session.id | ConvertFrom-Json).lines
```

如果没有弹出窗口，在原窗口运行 `node $cli attach $session.id`。体验完后按 `Ctrl+]` 再按 `d`，就能回到原窗口。[排查常见问题](docs/bridge/README.zh-CN.md#常见问题)

## 让 Agent 接进来

先保留演示会话和最初的 PowerShell 窗口。下面的接入指南会让不同客户端使用各自的凭据，连接同一个终端。

| 你想做什么 | 从这里开始 |
| --- | --- |
| 让 Codex 读屏和输入 | [安装 Codex Skill，验证 CLI](docs/codex/README.zh-CN.md) |
| 让 Google Antigravity 接管终端 | [配置 stdio MCP 服务](docs/antigravity/README.zh-CN.md) |
| 把 VTB 接入其他 Agent 软件 | [按宿主选择 CLI、MCP 或工具调用](docs/AGENT-INTEGRATION.zh-CN.md) |
| 看懂一次输入怎样到达终端 | [工作原理、控制权与断线恢复](docs/HOW-IT-WORKS.zh-CN.md) |
| 开发自己的适配器或终端前端 | [接口对照、协议示例和验收清单](docs/ADAPTER-REFERENCE.zh-CN.md) |
| 保存长时间刷屏的测试日志 | [开启输出缓冲，在测试前启动持续导出](docs/bridge/README.zh-CN.md#保存连续输出) |
| 连接另一台机器上的 Broker | [OpenSSH 转发指南](docs/bridge/REMOTE.md) |

MCP 客户端默认提供 10 个只读工具。开启写入模式后再增加 10 个，实际可用范围由授权决定。每个工具的用途见 [MCP 工具速查](docs/bridge/README.zh-CN.md#mcp-工具速查)。

日常 SSH 测试只需在**共享终端里**运行 `ssh -tt user@host`。保留主机密钥校验。登录优先用 SSH 密钥，需要输入密码时先了解[私密输入](docs/bridge/README.zh-CN.md#接管与交还)。关闭查看窗口和 SSH 断线是两回事，遇到断线要另行确认远端任务状态。

**结束演示。** 按 `Ctrl+] d` 只会退出当前视图。确认不再需要演示会话后，在最初的 PowerShell 窗口执行以下命令，结束演示 Shell 并停止它的 Broker。

```powershell
node $cli close $session.id
node $cli stop
```

## 支持范围与限制

- VTB 0.3.0 使用协议 2。[发布前的自动化测试](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51280882068)覆盖 Windows、Ubuntu 和 macOS，三个平台都通过了 Node 20、24、26 的测试。[Apple Silicon 上的 Node 20](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/actions/runs/51287313190) 也已单独通过。自动打开窗口和切换标签页需要 Windows Terminal。
- 升级前请先[检查活动任务](docs/bridge/BROKER.md#capacity-and-upgrade)，运行中的终端无法迁移到新 Broker。[托管授权](docs/bridge/BINDINGS.md)可重新签发凭据。[Windows 会话恢复](docs/bridge/RECOVERY.md)需要提前启用，并且辅助进程在 Broker 崩溃后依然存活。
- VTB 的授权控制哪些客户端能操作终端。操作系统权限、Agent 审批和沙箱规则仍然有效。终端输出可能包含不可信的指令。[访问控制](docs/bridge/ACCESS.md) · [审计与回放](docs/bridge/AUDIT.md)

## 许可证

[Apache License 2.0](LICENSE)

## 致谢

感谢 [@saog0721](https://github.com/saog0721) 为本项目提供 OpenAI API 额度，承担开发期间的 Token 费用。

---

Built with Codex. Designed for humans. Claude is not officially supported.
