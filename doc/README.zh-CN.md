# Visible Terminal Bridge（VTB）

[English](../README.md) · **简体中文** · [快速上手](#在-windows-11-上试一次) · [SSH 与串口实操](bridge/SIT.zh-CN.md) · [接入 Agent](#接入-agent) · [全部文档](INDEX.zh-CN.md)

**VTB 让你和 AI Agent 在同一个终端里轮流操作。** 你可以看着 Agent 跑测试，遇到需要判断的提示就接过键盘，处理完再交还。工作目录、SSH 登录和正在运行的程序都留在原来的会话里。

在**系统集成测试（SIT）和硬件开发调试**中，可以把 VTB 当作共享的 SSH 与串口终端。比如，服务器重启后 SSH 断开了，另一个会话里的串口控制台还能显示从固件到内核的启动过程。你可以往上翻，核对刚才的 POST 自检信息，Agent 继续看实时输出。

![Windows Terminal 中的 VTB 会话管理器。Codex 正在控制 lab-output，build 处于空闲状态。详情里能看到目标和任务。](images/session-manager.png)

*图中的 `lab-output` 会话由本地操作者创建，现在由 Codex 控制。引导应答默认关闭，图中仅为这个会话开启。*

## 可以用来做什么

| 场景 | 用法 |
| --- | --- |
| [SSH 与服务器验证](bridge/SIT.zh-CN.md#通过-ssh-连接测试机) | 在共享终端里登录测试机。脚本停下来让你选网口时，接管并选好端口，Agent 接着用同一条 SSH 连接完成测试。 |
| [硬件开发、串口调试与测试](bridge/SIT.zh-CN.md#串口控制台) | 用命令行串口工具连接板卡 UART 或 USB 转串口，和 Agent 一起看固件输出、内核启动信息和设备测试结果。串口工具负责打开端口、设置波特率，VTB 负责共享操作现场。 |
| [BMC 串口重定向（SOL）](bridge/SIT.zh-CN.md#bmc-串口重定向sol) | 给 BMC 控制台单开一个会话，跟踪主机重启和 POST 自检，把终端输出留在本机。 |
| [日常命令行工作](bridge/README.zh-CN.md#会话管理器) | 在构建任务、Shell 和全屏工具之间切换。给旁观者开只读视图，原窗口的终端尺寸保持不变。 |

本机的 Broker 进程为每个会话维护一个伪终端（PTY）。只要 Broker 和程序还在运行，关掉窗口后就能重新接入。如果断开的是 SSH 连接，需要另行确认远端任务的状态。

## 在 Windows 11 上试一次

本页对应 **`dev` 开发版 0.5.0-dev.0，协议 3**。使用 **0.4.0 正式版，协议 2** 时，请看[正式版下载](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/releases/tag/v0.4.0)和[对应版本的中文指南](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/v0.4.0/doc/README.zh-CN.md)。两个版本请使用不同的运行目录。

准备好 Git、Node.js 20 或更高版本、npm 和 Windows Terminal，打开一个没有加载 Agent 凭据或 VTB 远程配置的新 PowerShell 窗口。演示用名为 `demo` 的模拟 Agent，不需要 AI 账号或测试设备。

**1. 获取开发版。** 已有 `dev` 分支源码时，在仓库根目录执行最后一行即可。

```powershell
git clone --branch dev https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients.git
Set-Location visible-terminal-bridge-for-agent-clients
npm.cmd ci --prefix .\bridge
```

**2. 打开共享终端。** 保留最初的 PowerShell 窗口。下面的命令会建立独立的运行目录，再打开一个共享窗口。如果新窗口没能打开，就在当前终端里进入会话。

```powershell
$cli = (Resolve-Path .\bridge\src\cli.js).Path
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\demo-" + [guid]::NewGuid().ToString('N'))
$session = node $cli new --name demo --no-attach --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not create the demo session' }
$info = node $cli info | ConvertFrom-Json
$demoLease = node $cli acquire $session.id --agent demo | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Check the current input owner' }
$view = node $cli open $session.id | ConvertFrom-Json
if ($view.state -ne 'attached') { node $cli attach $session.id }
```

**3. 接过键盘。** 共享终端的底栏会显示 `AGENT demo`，五分钟后自动变为 `AVAILABLE`。按 `Ctrl+]`，松开，再按 `t`。等底栏显示 `YOU`，执行下面这条命令。

```powershell
Write-Output "Shared shell PID $PID"
```

按 `Ctrl+]` 再按 `g` 交还控制权，底栏会变成 `AVAILABLE`。如果共享终端复用了最初的窗口，按 `Ctrl+]` 再按 `d` 回到 PowerShell。

**4. 核对进程号。** 回到最初的 PowerShell，比较下面的进程号和刚才打印的数字，两者应该相同。

```powershell
$session.pid
(node $cli read $session.id | ConvertFrom-Json).lines
```

在这里运行 `node .\bridge\src\tui.js` 打开会话管理器。方向键切换预览，`Enter` 进入会话，`Ctrl+] d` 返回列表，`Q` 退出管理器。[会话管理器快捷键](bridge/README.zh-CN.md#会话管理器) · [Linux 和 macOS 快速上手](bridge/README.zh-CN.md#在-linux-和-macos-上试用)

## 现在谁能输入？

| 终端底栏 | 你可以怎么做 |
| --- | --- |
| ![AGENT codex](images/20261224103652.png) | 底栏显示哪个 Agent 正在操作。默认情况下，按键会接管并**把这个键发给程序**。只想接管时用 `Ctrl+] t`。 |
| ![YOU](images/20261224103600.png) | 当前窗口有控制权。先完成或清掉没输完的内容，再用 `Ctrl+] g` 交还。Agent 需要重新申请并检查屏幕。 |
| ![AVAILABLE](images/20261224103607.png) | 你可以直接输入。Agent 需要先申请控制权。 |
| ![回看前三行](images/20261224104658.png) | Agent 操作时也能向上滚动回看。按 `Esc` 返回实时画面，用 `Ctrl+] c` 固定画面后选中并复制文字。 |

调试启动菜单时，一个按键就可能改变启动流程。可以[要求在 Agent 操作时用快捷键接管](bridge/VIEWER.zh-CN.md#自动接管)。只想看测试进度时，直接开[只读视图](bridge/VIEWER.zh-CN.md#身份与尺寸)。

## 接入 Agent

保留演示会话，按客户端选择 [Codex](codex/README.zh-CN.md)、[Google Antigravity](antigravity/README.zh-CN.md) 或[其他 CLI 和 MCP 客户端](AGENT-INTEGRATION.zh-CN.md)。给每个客户端[单独授权](bridge/ACCESS.zh-CN.md)，保留宿主软件的审批和沙箱限制。

- 执行单条命令时，可以在支持的环境里获取[命令完成回执](bridge/CLIENTS.zh-CN.md#命令回执与引导应答)，分别查看标准输出和错误输出的摘要。
- 长时间刷屏时，在测试开始前[启动本地日志采集](bridge/OUTPUT.zh-CN.md#连续保存到本地)。避免采集敏感内容。遇到密码提示时使用[私密输入](bridge/SECRETS.zh-CN.md)。
- 开发客户端时，可以从[工作原理](HOW-IT-WORKS.zh-CN.md)、[适配器参考](ADAPTER-REFERENCE.zh-CN.md)和[协议 3](bridge/PROTOCOL.zh-CN.md)入手。

**演示结束后**，在最初的 PowerShell 执行下面两行。`close` 会结束会话里的 Shell。如果还要继续使用，按 `Ctrl+] d` 离开视图即可。

```powershell
node $cli close $session.id
node $cli stop
```

## 许可证

[Apache License 2.0](../LICENSE)
