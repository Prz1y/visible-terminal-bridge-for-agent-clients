# VTB 终端操作指南

[English](README.md) · **简体中文** · [项目首页](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/README.zh-CN.md) · [Codex 接入](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/codex/README.zh-CN.md) · [Antigravity 接入](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/antigravity/README.zh-CN.md) · [接入其他 Agent](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/AGENT-INTEGRATION.zh-CN.md) · [工作原理](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/HOW-IT-WORKS.zh-CN.md)

关掉 VTB 窗口后，SSH 客户端仍在原来的**会话**里运行。你可以稍后再接回去，也可以同时开几个窗口或标签页。每个窗口或标签页都是这个会话的一个**视图**。

多个 Agent 可以同时查看同一个会话，只有持有**写租约**的 Agent 能输入。发命令用会话 ID，切换或关闭某个窗口用视图 ID。

做服务器验证时，可以直接看 [SIT 现场的 SSH、串口和 BMC SOL 用法](SIT.zh-CN.md)。没有实物也可以用[软件回环](SIT.zh-CN.md#没有板卡也能试的回环练习)检查串口工具和日志导出。

本指南适用于 **0.5.0-dev.0 开发版，协议 3**。Broker、查看器和适配器应使用匹配版本。先通过 `info` 查看[已协商的能力](PROTOCOL.zh-CN.md#协议-3-特性发现)，试用时请单独选用运行目录。

- 每次取得租约后都要读屏，检查上一位操作人是否留下半条命令。Agent 不能关闭人类正在控制的窗口。
- 每次创建会话或发送输入前分别保存新的操作 UUID。收不到回执时，先核对[对应的去重规则](INPUT.zh-CN.md)和实际结果。
- 支持时，`list` 会显示输出采集开关 `captureOutput` 和恢复宽限期 `recoveryMs`（毫秒）。如果 PTY 丢失，`--follow` 会保留已写入的内容并以非零状态退出。
- 为每个对话保留一个稳定的[对话 UUID](INPUT.zh-CN.md#多个对话共用一个客户端)。创建、申请租约、读屏、等待、输入、续租、查询输入操作、释放和 Agent 关闭会话时，CLI 用 `--conversation-id`，MCP 用 `conversationId`。[共享 Agent 授权](ACCESS.zh-CN.md#多个对话共用一份授权)可用 `--require-conversation` 强制检查，默认关闭。

## 启动与安装

第一次使用，先跑一遍[首页的 Windows 演示](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/doc/README.zh-CN.md#在-windows-11-上试一次)。下文沿用最初的 PowerShell 窗口和其中的 `$cli`、`$session`、`$view`。

如已从开发分支[构建安装包](RELEASE.zh-CN.md#以普通用户构建并安装)，请在输出目录打开 PowerShell，用 Node.js 20 或更高版本安装到独立目录。

```powershell
$prefix = Join-Path $env:LOCALAPPDATA 'VTB\install\0.5.0-dev.0'
npm.cmd install --prefix $prefix --no-audit --no-fund .\visible-terminal-bridge-0.5.0-dev.0.tgz
$cli = Join-Path $prefix 'node_modules\visible-terminal-bridge\src\cli.js'
$env:VTB_RUNTIME_DIR = Join-Path $env:LOCALAPPDATA ("VTB\trial-" + [guid]::NewGuid().ToString('N'))
node $cli info
```

继续首页的 Windows 演示时，从 `$session = node $cli new` 开始，沿用刚才设置的 `$cli` 和运行目录。首次运行 `info` 时看到 `offline` 是正常的。本地操作者使用 `new` 可以自动启动 Broker。使用委派凭据的客户端需要先等操作者启动 Broker。

如果客户端退出时会连带关闭后台进程，请在单独的 PowerShell 里运行 `node $cli start --foreground` 并保留该窗口。其他窗口使用相同的运行目录。操作前核对 `runtimeId`、`brokerInstanceId` 和 `health.status`，避免连到另一个实例。

## 在 Linux 和 macOS 上试用

在 `dev` 仓库根目录打开交互式 Shell。下面的命令使用独立的临时运行目录，在当前终端里进入会话。`open` 和 `focus` 用于管理 Windows Terminal 窗口。

```sh
npm ci --prefix ./bridge
VTB_RUNTIME_DIR=$(mktemp -d "${TMPDIR:-/tmp}/vtb-demo.XXXXXXXX") || exit 1
export VTB_RUNTIME_DIR
node bridge/src/cli.js new --name demo --no-attach --program /bin/sh
node bridge/src/cli.js attach demo
```

在演示 Shell 输入 `echo $$`。按 `Ctrl+]` 再按 `d` 离开视图，运行 `node bridge/src/tui.js`，选中 `demo` 后按 `Enter`。再次执行 `echo $$`，进程号应保持不变。结束演示时，在演示 Shell 中输入 `exit`，用 `q` 关闭最终画面，按 `Q` 离开管理器，最后执行 `node bridge/src/cli.js stop`。

## 会话管理器

如果安装包的命令目录已加入 PATH，直接运行 `vtbtui`。在仓库根目录也可以运行 `node bridge/src/tui.js`。使用与 `vt-bridge list` 相同的终端环境。自定义运行目录时须设置相同的 `VTB_RUNTIME_DIR`。管理器只连接已有 Broker，列出当前身份有权查看的会话。

用**上下方向键**切换实时预览。预览不会改变终端尺寸或抢走控制权。`Created by` 显示创建时的认证名称，缺少来源信息的恢复会话显示 `Unknown`。`Control` 显示当前控制者。人类断开且未交还时显示 `Human offline`。

- **Enter** 进入会话，**V** 只读旁观，**Ctrl+]** 后按 **d** 返回列表。**Q** 退出管理器，保留会话。
- **D** 切换详情，包括创建时声明的公开目标和任务标签。按 **/** 输入名称，再按 Enter 筛选。**Esc** 取消输入或清除筛选。
- 本地操作员在详情中按 **G** 可切换选中运行中公开会话的引导提示自动交互开关。默认关闭，绑定本机 Broker 实例和会话 UUID。支持的本地 MCP 工作流同时核对开关、当前输入授权和提示符条件。经 SSH 中继访问和只读客户端的开关均为关闭状态。
- 本地操作员可按 **N** 新建默认 Shell，按 **O** 在 Windows Terminal 独立窗口打开。**K** 结束选中的运行中会话，**F** 移除已退出或已丢失的会话记录。两种操作都会显示目标 ID 和名称，须输入 `yes` 并按 Enter 确认。可用操作取决于授权和平台。

## 管理窗口和会话

| 你想做什么 | 命令 |
| --- | --- |
| 查看运行中和正在关闭的会话 | `node $cli list --status active` |
| 只创建一个 CMD 会话 | `node $cli new --no-attach --program cmd.exe` |
| 创建会话并请求打开窗口 | `node $cli new --attach --hold-on-exit onError --program cmd.exe` |
| 查看创建时填写的目标和任务标签 | `node $cli list --creation-context` |
| 在 Windows Terminal 中打开已有会话 | `node $cli open $session.id` |
| 给同一会话再开一个窗口 | `node $cli open $session.id --request-id second` |
| 在当前终端里查看和操作 | `node $cli attach $session.id` |
| 只旁观，不输入也不改变共享终端尺寸 | `node $cli attach $session.id --read-only` |
| 只关选中的窗口或标签页 | `node $cli close-view $view.viewId` |

如果演示已经成功打开独立的 Windows Terminal 窗口，下面的例子可以给它加一个只读标签页，切换过去，再单独关掉标签页。使用当前终端手动连接时，请跳过这段。

```powershell
$tab = node $cli open $session.id --tab-of $view.viewId --read-only | ConvertFrom-Json
if ($tab.state -ne 'attached') { throw $tab.reason }
node $cli focus $tab.viewId
node $cli close-view $tab.viewId
```

使用 `--attach` 时先检查会话 `id`，再看 `view` 或 `attachError`。即使开窗失败，Shell 也可能已经在运行。用原会话 ID 重新开窗，避免重复启动。[自动开窗与退出保留](VIEWER.zh-CN.md#退出后保留视图)

匹配条件相同的 `open` 会复用已有视图。另开窗口时请换用新的请求 ID。第一个有权限的交互视图控制共享终端尺寸。[视图生命周期](VIEWER.zh-CN.md)

## 接管与交还

**先按 `Ctrl+]`，松开后再按底栏列出的一个键。** `c Copy` 会冻结画面，方便选中文字。按 `t Take over` 接管，接管后按 `Ctrl+]` 再按 `g Hand off` 交还。窗口标题里保留了会话和视图的 ID。

使用查看器且具备 `history` 权限时，向上滚动鼠标就能[回看历史](VIEWER.zh-CN.md#滚轮回看)，不会抢走控制权。向下滚到底或按 **Esc** 返回实时画面。按 **Ctrl+]** 再按 **c** 可在当前位置选中文字，或用 **PgUp/PgDn** 翻页。串口客户端也使用 `Ctrl+]` 时，连按两次这个组合键即可向它发送一次 `Ctrl+]`。

| 按键 | 作用 |
| --- | --- |
| `t` | 主动接管，不向程序输入字符。 |
| `g` | 交还当前输入。没打完的内容会保留，不会替你按回车。 |
| `d` | 退出当前视图，保留 Shell 和正在运行的任务。 |
| `c`、`u`、`j`、`l` | 冻结画面以便选择文字、向上翻页、向下翻页、回到实时画面。 |
| `p`、`P` | 请求进入私密模式、请求恢复共享。 |
| `Ctrl+]` | 把这个组合键本身发给终端里的程序。 |

默认情况下，输入会立即从 Agent 手里接管。若另一个人正在控制，需要按 `Ctrl+] t` 明确接管。只读视图不能输入。

担心误触键盘时，在打开新视图前设置 `$env:VTB_AUTO_TAKEOVER = '0'`。这样只有 Agent 持有租约时，才需要按 `Ctrl+] t` 并等到底栏显示 `YOU`。被拦下的内容不会补发。空闲时第一个按键仍会直接输入。移除设置或改为 `'1'` 可以恢复默认。如果启动 Broker 时就设为 `0`，该实例的所有交互视图都会遵守这条规则。[配置范围](VIEWER.zh-CN.md#自动接管)

遇到密码提示时，先等底栏确认 `PRIVATE`，并核对程序已关闭回显。恢复共享前，先让可信程序清空屏幕及历史，再按 `Ctrl+] P`。出现 `PRIVATE_RESIDUE` 说明内容仍受保护。启动新程序时，操作者还可以通过本地管道把值传给 `secret --stdin`，再用 `envRefs` 传递一次性引用。不要把密码写进命令行或 MCP 参数。[私密输入与凭据](SECRETS.zh-CN.md)

## 模拟 Agent 执行一条命令

在演示窗口按 `Ctrl+] g` 交还，确认 PowerShell 正停在空白提示符上。下面的例子由本地操作者模拟输入。接入真实 Agent 时，要给每个客户端[分别授权](ACCESS.zh-CN.md)。

```powershell
$id = $session.id
$chat = [guid]::NewGuid().ToString()
$held = node $cli acquire $id --agent demo --conversation-id $chat --include-snapshot | ConvertFrom-Json
if ($LASTEXITCODE -or -not $held.snapshot) { throw 'Check the owner and session' }
$held.snapshot.lines
```

先看清上面打印的屏幕。主机、前台程序与预期不符，或当前行有未提交的输入时，请停在这里。确认演示 Shell 的提示符空闲，再提交下面一段。

```powershell
$op = [guid]::NewGuid().ToString()
$held.lease | node $cli line $id --conversation-id $chat --lease-stdin --generation $held.control.generation --expect $held.snapshot.revision --operation-id $op --text "Write-Output ('VTB_'+'READY')" --until VTB_READY --settle-quiet-ms 250
```

检查返回结果里是否有 `reason: matched`，屏幕里是否出现了 `VTB_READY`。命令把标记拆开拼接，避免把命令回显当成结果。`settled` 说明匹配后画面是否达到了要求的静默时长。实际任务是否成功，还要看命令输出或退出码。

```powershell
node $cli operation-status $id --conversation-id $chat --operation-id $op
$held.lease | node $cli release $id --conversation-id $chat --lease-stdin
```

`line` 会按回车，`text` 只输入文字，`key` 可以发送 `left`、`tab`、`esc`、`ctrl-c` 等按键。租约只保存在内存里。人类接管后，Agent 必须等到交还，再申请新租约并重新读屏。[租约与操作回执](INPUT.zh-CN.md)

| 发送后想等什么 | CLI 参数 | MCP 的 `observe` |
| --- | --- | --- |
| 下一次屏幕变化 | `--observe` | `{}` |
| 指定文字出现 | `--until VTB_READY` | `{"text":"VTB_READY"}` |
| 屏幕变化后安静 250 毫秒 | `--quiet 250` | `{"quietMs":250}` |
| 本地终端进程退出 | `--until-exit` | `{"exit":true}` |

不设置观察条件时，回执只说明输入已提交。遇到超时或连接中断，先用原操作 ID 查询状态并读屏，避免重复执行同一条命令。

对于已检查的非敏感前台命令，用 `line --capture` 或 `terminal_input.capture` 返回命令状态、stdout 和 stderr 预览。完整日志保存在本机。固定提示可以在详情中开启引导应答后用 `terminal_input.replies` 处理。[模式、权限与回执](CLIENTS.zh-CN.md#命令回执与引导应答)

## 减少重复读屏

```powershell
$now = node $cli read $session.id | ConvertFrom-Json
node $cli --compact read $session.id --since $now.revision
node $cli read $session.id --structured
node $cli read $session.id --history 50
```

默认返回原有 JSON 格式。CLI 的 `--compact` 放在命令名前面。stdio MCP 用 `mcp --compact`。处理增量时先按 `scrollUp` 上移，再替换发生变化的行。找不到对应的旧画面时，重新读一次全屏。需要等变化时可以用 `events`。[精简格式与示例](CLIENTS.zh-CN.md#缩短-agent-收到的响应)

## 保存连续输出

只在**不涉及敏感信息**的新会话上启用输出缓冲。先启动采集，再到新窗口跑任务。看到目标文件已经创建后再开始刷屏。

```powershell
$logOp = [guid]::NewGuid().ToString()
$logs = node $cli new --operation-id $logOp --capture-output --program powershell.exe -- -NoLogo -NoProfile | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Could not start capture' }
node $cli open $logs.id
$path = Join-Path $env:LOCALAPPDATA "VTB\output-$($logs.id).vt"
node $cli output $logs.id --save $path --follow
```

采集会持续到 Shell 退出或 PTY 丢失。想单独结束导出，在**运行采集命令的窗口**按 Ctrl+C。每个启用缓冲的会话在内存里保留最新的 16 MiB。用 `output UUID --limit 0` 查看范围，分页时把上次的 `next` 传给 `--after`。如果发现缺口，说明已经有数据无法读取。持续导出速度跟不上时也可能出现缺口。

文件可能包含程序回显和终端控制码。进入私密模式会清空缓冲，已保存到磁盘的文件仍会保留。输出缓冲不能与 `envRefs` 同时开启。需要逐字节保留原始数据时，请同时保留源端日志。[输出缓冲](OUTPUT.zh-CN.md) · [审计与录制](AUDIT.zh-CN.md)

## MCP 工具速查

`node $cli mcp --compact` 默认提供 10 个只读工具。加上 `--allow-write` 后再增加 10 个。工具可见不代表已经授权，Broker 会逐次核对权限和会话范围。未设置 `VTB_CREDENTIAL_FILE` 时会使用本地操作者凭据，请给每个 Agent 单独分配凭据。

| 模式 | 工具 | 用途 |
| --- | --- | --- |
| 只读 | `terminal_info`, `terminal_list` | 查找 Broker、会话和已打开的视图 |
| 只读 | `terminal_snapshot`, `terminal_events`, `terminal_wait` | 读取屏幕、等待变化或查找文本 |
| 只读 | `terminal_output`, `terminal_operation_status`, `terminal_secret_status` | 分页读取已捕获的输出，查询操作或秘密引用的状态 |
| 只读 | `terminal_logs`, `terminal_replay` | 按授权查看审计事件和录制内容 |
| 写入模式 | `terminal_create`, `terminal_attach`, `terminal_focus`, `terminal_close_view` | 创建会话，管理 Windows Terminal 窗口和标签页 |
| 写入模式 | `terminal_acquire`, `terminal_renew`, `terminal_input`, `terminal_release` | 申请、续期、输入或释放租约 |
| 写入模式 | `terminal_close`, `terminal_forget` | 结束会话或移除保留的记录 |

通过 MCP 关闭运行中的会话，需要用户明确授权、准确的会话 UUID、当前租约和 `confirm: true`。返回 `pending: true` 时继续查状态。只有 `exited` 和 `lost` 记录可以清除。还有活动会话时，Broker 会拒绝停止。[会话生命周期](BROKER.zh-CN.md)

## 常见问题

| 现象 | 检查方法 |
| --- | --- |
| 建了会话却没弹窗 | 先查 `attachError` 和 `list`。Windows 新建时用 `new --attach`，已有会话用 `open`，也可以在当前终端 `attach`。检查 `wt.exe` 是否可用，启动路径里避免分号。 |
| 窗口没到前台 | 查看 `focused` 和 `reason`。Windows 可能拒绝置前，可以手动选中窗口或标签页。 |
| 列表为空或返回 `FORBIDDEN` | 核对运行目录、实例 ID、授权范围和会话 UUID。没有指定会话范围时，新凭据默认看不到已有会话。 |
| `CONVERSATION_REQUIRED` | 传入本对话原有的 UUID。不要省略绑定参数重试。 |
| `SCREEN_REQUIRED` | 交接后，在当前租约所属对话中重新读屏。 |
| `LEASE_REVOKED` 或 `SCREEN_CHANGED` | 暂停输入，确认控制者并重新读屏。如果有人在操作，等对方交还。 |
| `OUTPUT_GAP` | 保留已导出的部分，记录缺口，尝试从源端日志补齐。 |
| `STALE_INSTANCE` | 核对新实例，重签普通授权，检查[托管绑定](BINDINGS.zh-CN.md)，更新静态实例 ID。 |

从源码目录 `bridge/` 运行 `npm test` 可以检查 CLI 和 MCP。运行 `npm run test:windows` 会实际打开窗口和标签页，请在桌面空闲时执行。

[安装与升级](RELEASE.zh-CN.md) · [托管授权](BINDINGS.zh-CN.md) · [Windows 恢复](RECOVERY.zh-CN.md) · [协议](PROTOCOL.zh-CN.md) · [PTY](PTY.zh-CN.md) · [屏幕状态](SCREEN.zh-CN.md) · [SSH 转发](REMOTE.zh-CN.md) · [许可证](https://github.com/Prz1y/visible-terminal-bridge-for-agent-clients/blob/dev/LICENSE)
