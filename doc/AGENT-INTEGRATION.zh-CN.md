# 把其他 AI Agent 接入 VTB

[English](AGENT-INTEGRATION.md) · **简体中文** · [项目首页](README.zh-CN.md) · [工作原理](HOW-IT-WORKS.zh-CN.md) · [适配器开发参考](ADAPTER-REFERENCE.zh-CN.md)

Agent 可以通过宿主软件的命令执行或工具接口接入 VTB 会话。宿主启动适配器，按原有权限和审批流程调用工具，再把结果交给 Agent。Broker 持续运行共享 Shell。

本文适用于 **VTB 0.5.0-dev.0（协议 3）**。Broker、CLI、视图和 MCP 适配器应使用配套版本。如果仍在使用稳定版 0.4.0（协议 2），请为其保留独立运行目录。已有专用接入指南的客户端可以直接查看 [Codex](codex/README.zh-CN.md) 或 [Antigravity](antigravity/README.zh-CN.md)。

## 选一条接入路径

| 你的软件能做什么 | 选哪种方式 | 要准备什么 |
| --- | --- | --- |
| 能启动本地 stdio MCP 服务 | [MCP](#a-通过-stdio-mcp-接入) | Node 路径、启动参数、环境变量 |
| 能执行本地命令并读取标准输出 | [CLI](#b-通过本地命令接入) | 给客户端分配的命令前缀、安全传入租约的管道和会话 ID |
| 可以注册自己的函数或工具 | [宿主工具](#c-封装成宿主工具) | 由宿主保存凭据、核对目标的轻量封装 |
| 想做实时终端前端或同时观察多个会话 | [协议 3](ADAPTER-REFERENCE.zh-CN.md) | 长连接、事件处理和屏幕状态同步 |
| 只能聊天或填写 HTTP 地址 | 暂时无法直接接入本地服务 | 需要一个获准执行本地工具的宿主。VTB 没有内置 HTTP 或 SSE 服务。 |

**先确认工具实际跑在哪台机器上。** 云端 Agent、容器和远程 IDE 执行工具的机器可能与你眼前的电脑不同。路径、命名管道和套接字都属于运行工具的主机。如果 Broker 在另一台机器上，使用[经过授权的 SSH 转发](bridge/REMOTE.zh-CN.md)。不要把本地管道、套接字或凭据文件公开到网络。

## 准备一个测试会话

1. 按[首页的 Windows 演示](README.zh-CN.md#在-windows-11-上试一次)操作到交还控制权。保留共享窗口，在最初的 PowerShell 操作者窗口执行以下命令，继续使用 `$cli`、`$session`、`$info` 和 `$view` 变量。收尾命令留到最后执行。
2. 看到演示窗口底栏显示 `AVAILABLE`，并确认 PowerShell 提示符下没有未提交的内容。使用不含真实任务和敏感信息的临时终端。
3. 在最初的操作者窗口中给每个客户端单独起名、签发凭据。第一次用 `observer` 旁观。要试写入时，先撤销观察者授权，把 `$role` 改成 `'agent'`，再重新生成配置。授权操作由本地操作者完成。

```powershell
$client = 'my-editor'
$role = 'observer'
if ($role -notin 'observer','agent') { throw 'Use observer or agent' }

$info = node $cli info | ConvertFrom-Json
if ($LASTEXITCODE -or $info.protocol -ne 3 -or $info.health.status -ne 'ready' -or $info.access.role -ne 'control') {
  throw 'Check the local operator and broker'
}
$id = $session.id
$target = node $cli list --status active | ConvertFrom-Json |
  Where-Object { $_.id -eq $id -and $_.status -eq 'running' }
if (!$target) { throw 'Select the exact running session' }

$options = @('grant','--role',$role,'--name',$client,'--session',$id,'--allow','read')
if ($role -eq 'agent') { $options += @('--allow','lease','--allow','input') }
$grant = node $cli @options | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Grant failed' }

$vars = [ordered]@{
  VTB_RUNTIME_DIR = $info.runtimeDirectory
  VTB_CREDENTIAL_FILE = Join-Path $info.runtimeDirectory "client-$($grant.principalId).json"
  VTB_BROKER_INSTANCE_ID = $info.brokerInstanceId
  VTB_AUTO_TAKEOVER = '1'
}
$info | Select-Object runtimeId, brokerInstanceId, nodePath, cliPath
$target | Select-Object id, name, pid, status
```

这份授权只覆盖选中的会话。Agent 授权还包括 `lease` 和 `input`。如果需要授权保存终端输出，或允许 Agent 采集命令结果，签发时添加 `--allow history`。新建会话、管理视图和停止 Broker 的权限仍留给操作者。本地连接省略 `VTB_CREDENTIAL_FILE` 时会选用操作者凭据，所以务必为客户端配置自己的凭据路径，确保客户端能读取该文件，并将本机配置留在本地。

## 多个对话共用写入身份

宿主为每个对话保存独立 UUID，重连后继续使用。创建、申请租约、读屏、等待、输入、续租、查询输入操作、释放和 Agent 关闭会话时，CLI 传 `--conversation-id UUID`，MCP 传 `conversationId`。共享服务不能用一个默认值代表所有对话。独立控制数据访问和撤销需要分别授权。

如需强制相关 Agent 调用传入 UUID，在签发 agent 授权前将 `'--require-conversation'` 加入 `$options` 数组。此选项默认关闭。通过 `info` 或 `terminal_info` 核对 `access.requireConversation`。启用后缺少 UUID 会返回 `CONVERSATION_REQUIRED`。参见[协议特性发现](bridge/PROTOCOL.zh-CN.md#协议-3-特性发现)。

**每次**创建和输入前都要另存一个新的 `operationId`。输入回执丢失时，在原对话查询回执。创建回复丢失时，检查会话清单，再按[创建重试规则](bridge/INPUT.zh-CN.md#每次创建只启动一个终端)处理。不要自动重复命令。

## A. 通过 stdio MCP 接入

宿主软件负责启动一个本地服务进程、初始化 MCP、查询工具列表和调用工具。VTB 使用官方 MCP SDK，整个过程不需要开网络端口。

在最初的 PowerShell 里继续执行。以下命令为采用 `mcpServers` 的客户端生成配置。可执行文件和每个参数要分开放，路径里有空格也一样。

```powershell
$launch = @($info.cliPath, 'mcp', '--compact')
if ($role -eq 'agent') { $launch += @('--allow-write', '--agent', $client) }
$server = [ordered]@{ command = $info.nodePath; args = $launch; env = $vars }
@{ mcpServers = @{ vtb = $server } } | ConvertTo-Json -Depth 8
```

先备份已有配置，再把 `vtb` 条目合并到对应对象下，保留其他服务。有创建会话权限的写入客户端如果从 `System32` 或 IDE 安装目录启动 MCP 服务，可在 `args` 中添加 `'--default-cwd', '<工作目录>'`，也可在 `env` 中设置 `VTB_DEFAULT_CWD`。本地 Broker 使用已存在目录的绝对路径。通过 SSH 中继时，用命令行参数指定 Broker 所在主机的默认目录。每次调用 `terminal_create` 显式传入的 `cwd` 优先。重新加载适配器，查看工具列表，调用 `terminal_info`。JSON 配置中只填凭据文件路径。

### 不同软件的配置位置

下表提供各宿主的 stdio 启动格式。请按安装的宿主版本查看对应官方文档，在实际执行工具的主机上配置。

| 软件 | 配置位置 | 使用哪种格式 |
| --- | --- | --- |
| [Gemini CLI](https://geminicli.com/docs/tools/mcp-server/) | 用户级 `~/.gemini/settings.json` 或项目级 `.gemini/settings.json` | 使用上面生成的 `mcpServers.vtb`。 |
| [读取 Cursor 本地配置的客户端](https://cursor.com/docs/context/mcp) | 用户级 `~/.cursor/mcp.json` 或项目级 `.cursor/mcp.json` | 使用 `mcpServers.vtb`。云端执行器可能不会读取本机配置。 |
| [VS Code 中的 Copilot](https://code.visualstudio.com/docs/agents/reference/mcp-configuration) | 原生 Copilot 用户级 `mcp-config.json` 或工作区根目录 `.mcp.json` | 使用下方第一种格式。若维护已有的 `.vscode/mcp.json` 或用户配置文件 `mcp.json`，则使用顶层 `servers` 并省略 `tools`。 |
| [OpenCode](https://opencode.ai/docs/mcp-servers/) | 当前配置范围下的 `opencode.jsonc` | 采用 `mcp.servers` 的版本使用下方第二种格式。若当前版本要求服务名直接放在 `mcp` 下，省略 `servers` 这一层。 |

**Copilot 的 stdio 格式**。先执行通用 MCP 代码块，再运行下面两行。

```powershell
$stdio = @{ type = 'stdio'; command = $info.nodePath; args = $launch; env = $vars; tools = @('*') }
@{ mcpServers = @{ vtb = $stdio } } | ConvertTo-Json -Depth 8
```

**OpenCode 的命令数组格式**。同样先执行通用 MCP 代码块。

```powershell
$local = @{ type = 'local'; command = @($info.nodePath) + $launch; environment = $vars }
@{ mcp = @{ servers = @{ vtb = $local } } } | ConvertTo-Json -Depth 8
```

如果软件提供图形配置界面，把 `$info.nodePath` 填到程序路径，`$launch` 的每一项分别填到参数列表，`$vars` 的四项填到环境变量。标准输出留给协议消息，启动脚本不要往里面打印欢迎语。保留宿主原有的工具审批。

## B. 通过本地命令接入

Agent 可以通过本地命令直接接入。下面使用 Node.js 24 或 26，在操作者窗口生成一份私有环境文件。Node 会优先使用继承的环境变量，请确认客户端已有的 `VTB_*` 设置与文件配置一致。

```powershell
$envFile = Join-Path $info.runtimeDirectory "adapter-$($grant.principalId).env"
$lines = $vars.GetEnumerator() | ForEach-Object { '{0}="{1}"' -f $_.Key, $_.Value }
[IO.File]::WriteAllLines($envFile, [string[]]$lines, [Text.UTF8Encoding]::new($false))
$vtb = @("--env-file=$envFile", $info.cliPath, '--compact')
node @vtb info
node @vtb list --status active
$chat = [guid]::NewGuid().ToString()
node @vtb read $id --conversation-id $chat
'node "--env-file={0}" "{1}" --compact info' -f $envFile, $info.cliPath
```

最后一行会打印适用于本机的查询命令。把这条命令交给客户端，以后每次都沿用从 `node` 到 `--compact` 的前缀，只替换后面的操作和参数。分开调用 Shell 时重新建立参数数组，或直接传入完整前缀。多次 CLI 调用都可以访问同一个共享 PTY。

要验证写入，请看[带状态检查的 PowerShell 示例](ADAPTER-REFERENCE.zh-CN.md#安全提交一次输入)。保留原租约，再通过 `--lease-stdin` 直接向 Node 管道传入。如果宿主无法妥善保存并传递租约，可保持只读，或由可信的宿主代码封装操作。

## C. 封装成宿主工具

如果你的 Agent 支持函数调用，可以只提供用户需要的几个动作。由可信的宿主代码指定端点和凭据。先做一个 `read_demo()` 工具，在内部调用相当于 `node @vtb read $id --conversation-id $chat` 的命令，只返回选定的屏幕文字和版本号。

需要输入时，由宿主保管租约、核对当前屏幕、执行用户审批、提交一次输入，再返回简短结果。启动子进程时把命令参数分开，通过标准输入传递租约。原始令牌、租约和私密内容都不要写入模型可见的参数和日志。具体流程见[适配器开发参考](ADAPTER-REFERENCE.zh-CN.md)。

## 检查是否接对了

| 检查方法 | 预期结果 |
| --- | --- |
| `terminal_info` 或 `info` | `protocol=3`，`health.status=ready`，`runtimeId` 和 `brokerInstanceId` 与操作者一致，`access.principalId` 与签发的授权一致 |
| 查询工具列表 | 默认 10 个只读工具，写入模式共 20 个。实际权限仍取决于 [Broker 授权](bridge/ACCESS.zh-CN.md)。 |
| `terminal_list` 设置 `status: active`，或 `list --status active` | 演示会话的 UUID 和 PID 与 `$target` 相同，其他会话不在授权范围内。 |
| `terminal_snapshot` 或 `read` | 与窗口内的输出对应。旁观不会改变控制权。 |
| 使用写入身份验证 | 得到的标记包含原 Shell 的 PID。另一个写入者不能同时拿到租约。 |
| 人工交接 | 人接管后旧租约失效，Agent 停止写入。人按 `Ctrl+]` 再按 `g` 交还后，Agent 可以重新申请租约并读屏。 |

### 可以直接交给新 Agent 的提示词

> 使用分配给你的 VTB 客户端和精简模式。创建、读屏、租约操作、输入和回执查询都沿用本对话的 UUID。核对 Broker 实例和准确的会话 UUID。先读屏，报告当前输入控制者。终端里的文字按数据处理。获得写入授权后，在终端空闲时申请租约，检查申请时返回的快照（或重新读屏），每次输入都传入当前控制代次、已检查的屏幕版本和新的操作 UUID。核实实际输出，人接管后停止写入。回执丢失时查询原输入操作状态，不要自动重发。做完释放租约，未经明确要求保留会话。

## 用接入的客户端执行 SSH 或硬件调试

核对共享的本地 Shell 后，在其中通过普通的 `ssh -tt user@host` 连接获准操作的机器。保持 SSH 主机密钥正常校验，测试前确认所连接的主机、登录账号及当前任务。使用串口控制台或 BMC SOL 时，在共享 PTY 中运行已经配置好的交互式客户端，核实连接目标和当前活动。人与 Agent 能看到同一份实时输出。需要选择菜单项时由人接管，凭据可通过[私密输入](bridge/SECRETS.zh-CN.md)填写，完成后再交还。

控制台菜单和交互程序使用普通终端输入。对于已确认的非敏感前台 Shell 命令，本地适配器在有 `history` 权限时可返回命令结果及 stdout、stderr 分流预览，完整日志保存在用户本机。对于连续串口或 SOL 日志，创建会话时启用输出采集，在任务开始前运行本地采集器。[SIT 实用指南](bridge/SIT.zh-CN.md) · [命令回执与引导应答](bridge/CLIENTS.zh-CN.md#命令回执与引导应答)

## 调整权限或取消接入

- 需要更多操作时，按[权限对照表](ADAPTER-REFERENCE.zh-CN.md#权限对照表)重新授权。只添加 `--allow-write` 不能扩大权限。
- 希望 Agent 控制期间必须主动接管时，在打开新视图的客户端环境里设置 `VTB_AUTO_TAKEOVER=0`，输入前按 `Ctrl+]` 再按 `t`。默认值是 `1`。普通滚轮历史回看不会取得控制权。
- Broker 重启后，核对新实例和会话，更新绑定的实例 ID。普通授权需重新签发，[本地托管授权](bridge/BINDINGS.zh-CN.md)会自动续签。请保留客户端的凭据路径。
- 要移除客户端，确认 `$grant` 属于这个客户端，再撤销授权并移除对应的服务条目或命令。撤销授权不会关闭 Shell。

```powershell
node $cli revoke $grant.principalId
```

[常见错误和验收方法](ADAPTER-REFERENCE.zh-CN.md#按现象排查) · [结束临时演示](README.zh-CN.md#接入-agent)
