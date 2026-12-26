# 在 Google Antigravity 中使用 VTB

[English](README.md) · **简体中文** · [项目首页](../README.zh-CN.md) · [终端操作指南](../bridge/README.zh-CN.md) · [接入其他 Agent](../AGENT-INTEGRATION.zh-CN.md) · [工作原理](../HOW-IT-WORKS.zh-CN.md) · [Skill 中文译文](SKILL.zh-CN.md)

Antigravity 通过标准输入输出启动本地 MCP 适配器。给它单独分配凭据后，适配器即可与终端窗口和其他获授权的客户端连接同一个 VTB Broker。先在已有 PowerShell 会话里验证读屏和交接，再按需开放其他 Shell。

## 1. 生成 MCP 配置

先按[首页的 Windows 演示](../README.zh-CN.md#在-windows-11-上试一次)操作到交还控制权，保留演示窗口。在最初的 PowerShell 操作者窗口中执行下面的命令，当前目录为仓库根目录，沿用已有的 `$cli`、`$session`、`$info` 和 `$view`。

本文使用 **VTB 0.5.0（协议 3）**。运行程序和 Skill 应取自同一个版本仓库。已有旧版安装时，请[同步升级 Broker 和客户端](../bridge/RELEASE.zh-CN.md#升级到-050)。

多个对话共用写入身份时，创建、申请租约、读屏、等待、输入、续租、查询输入操作、释放和关闭都要传各自的 [`conversationId`](../bridge/INPUT.zh-CN.md#多个对话共用一个客户端)。同一对话跨调用和重连保持不变。进程级统一值无法区分对话。

可以在运行示例前给下面的 agent 授权加上 [`--require-conversation`](../bridge/ACCESS.zh-CN.md#多个对话共用一份授权)。该选项默认关闭。用 `terminal_info` 检查 `access.requireConversation`。开启后漏传 UUID 会返回 `CONVERSATION_REQUIRED`。需要分别控制访问和撤销时，每个客户端独立授权。

```powershell
$clientName = 'antigravity'
$grant = node $cli grant --role agent --name $clientName --session $session.id --allow read --allow lease --allow input | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Grant failed' }
$credential = Join-Path $info.runtimeDirectory "client-$($grant.principalId).json"
$entry = @{
  command = $info.nodePath
  args = @($info.cliPath, 'mcp', '--compact', '--allow-write', '--agent', $clientName)
  env = @{
    VTB_RUNTIME_DIR = $info.runtimeDirectory
    VTB_CREDENTIAL_FILE = $credential
    VTB_BROKER_INSTANCE_ID = $info.brokerInstanceId
    VTB_AUTO_TAKEOVER = '1'
  }
}
@{ mcpServers = @{ 'visible-terminal-bridge' = $entry } } | ConvertTo-Json -Depth 6
```

输出的 JSON 已填好本机 Node 和 CLI 路径、Broker 实例 ID 及凭据文件路径。凭据内容保留在私有文件中。授权范围是演示会话的读屏、申请租约和输入。若获准执行命令采集或保存终端输出，签发时添加 `--allow history`。创建会话和管理视图需要对应的额外授权。

如果只需要旁观，请在执行前把 `--role agent` 改为 `--role observer`，授权参数省略 `--require-conversation`，只保留 `--allow read`，并从 `args` 中移除 `'--allow-write', '--agent', $clientName` 及前面的逗号。[JSON 示例](mcp_config.example.json)展示了写入模式的命令格式。客户端应使用刚生成的 `env` 设置。

有创建会话权限的写入客户端如果需要设定默认工作目录，可在 `args` 中添加 `'--default-cwd', '<已存在目录的绝对路径>'`，本地 Broker 也可通过 `env` 设置 `VTB_DEFAULT_CWD`。`terminal_create` 显式指定的 `cwd` 优先。SSH 中继的说明见[通用接入指南](../AGENT-INTEGRATION.zh-CN.md#a-通过-stdio-mcp-接入)。

## 2. 添加 MCP 服务

1. 选择全局 `~/.gemini/config/mcp_config.json`（Windows 对应 `%USERPROFILE%\.gemini\config\mcp_config.json`）或工作区 `.agents/mcp_config.json`，备份已有文件。
2. 如果是新文件，粘贴完整 JSON。已有配置时，将 `visible-terminal-bridge` 条目合并到原来的 `mcpServers` 对象中，保留其他服务。本机配置不要提交到仓库。
3. 在 Antigravity 的 MCP 设置里重新加载服务，必要时重启应用。Antigravity CLI 可通过 `/mcp` 查看和重新加载服务。参见 [Antigravity MCP 文档](https://antigravity.google/docs/mcp/)。

默认提供 **10 个只读工具**。加上 `--allow-write` 后共 **20 个工具**。即使列表中能看到工具，权限不足时仍会返回 `FORBIDDEN`。Broker 会按实际授权检查每次调用。[工具速查](../bridge/README.zh-CN.md#mcp-工具速查)

## 3. 安装可选 Skill

[Skill](../../antigravity/visible-terminal-bridge/SKILL.md) 会告诉 Antigravity 怎样核对目标、申请租约、等待输出和交还控制权。首次全局安装时，在源码仓库根目录执行以下命令。

```powershell
$dest = Join-Path $HOME '.gemini\config\skills\visible-terminal-bridge'
if (Test-Path $dest) { throw 'Skill already exists. Review local settings before updating.' }
New-Item -ItemType Directory -Path $dest -Force | Out-Null
Copy-Item -Path .\antigravity\visible-terminal-bridge\* -Destination $dest -Recurse
Test-Path (Join-Path $dest 'SKILL.md')
```

如只想在某个项目里使用，把同一文件夹放到 `<workspace>/.agents/skills/`。Antigravity CLI 可通过 `/skills reload` 或新建对话重新加载 Skill。[Skill 加载机制文档](https://antigravity.google/docs/customization-discovery/)

希望获授权的交互式 SSH、串口或 SOL 调试优先使用 VTB 时，可把[示例规则](visible-terminal-bridge.example.zh-CN.md)中的段落复制到 `~/.gemini/config/rules/` 下的规则文件中。

## 4. 验证接入

只读模式下，请它查看会话列表和屏幕。使用写入配置时，可以直接把下面这段话发给 Antigravity。

> 调用 `terminal_info`，再用 `terminal_list` 筛选 `status: active`。告诉我版本、协议、Broker 实例 ID、授权身份和演示会话 UUID。本对话保留同一个 UUID，在读屏、租约、输入和回执调用中作为 `conversationId` 传入。读取演示会话的屏幕。如果终端空闲且 PowerShell 提示符下没有未提交的内容，就用 `includeSnapshot:true` 申请租约并检查返回的画面。带租约、控制代次、已检查的屏幕版本和新的 `operationId` 执行 `Write-Output ('VTB_READY_' + $PID)`，核对新输出的进程号与演示会话一致，再释放租约。保留会话。

把结果和最初的 PowerShell 操作者窗口对照。

| 检查项 | 预期结果 |
| --- | --- |
| `protocol` 和 `health.status` | 分别为 `3` 和 `ready` |
| `access.displayName` 和 `access.principalId` | 分别为 `antigravity` 和 `$grant.principalId` |
| `runtimeId` 和 `brokerInstanceId` | 分别与 `$info.runtimeId` 和 `$info.brokerInstanceId` 一致 |
| 会话 UUID 和打印的进程号 | 分别与 `$session.id`、`$session.pid` 一致 |
| `compact` 和 `writeEnabled` | 使用上面的写入配置时，两项都是 `true` |

![Windows Terminal 底栏显示 Antigravity 正在控制](../images/20261224103615.png)

Agent 持有租约时，底栏显示 `AGENT antigravity`。默认直接输入就能接管，按 `Ctrl+]`、松开后再按 `g`，将当前输入上下文一并交还。若希望 Agent 控制期间必须主动接管，在打开新视图的客户端环境里将 `VTB_AUTO_TAKEOVER` 设为 `"0"`，再用 `Ctrl+]`、`t` 接管。已有视图沿用原设置。

## SSH 和硬件测试终端

接入成功后，将已获授权的会话 UUID 和任务交给 Antigravity。在共享 Shell 中通过普通的 `ssh -tt user@host` 建立 SSH 连接，多次 MCP 调用沿用同一登录现场。核实主机密钥、连接的机器及当前任务。硬件控制台调试时，在共享 PTY 中启动外部交互式串口客户端或 BMC SOL 客户端。人可以接管完成菜单选择、私密输入，然后将原会话交回 Agent。

本地 Broker 上执行非敏感前台 Shell 命令时，在有 `history` 权限的情况下可用 `terminal_input.capture` 获取命令结果及 stdout、stderr 分流预览。需要连续保存控制台输出时，请在创建会话时启用 `captureOutput`，在测试开始前启动采集器。完整日志保存在本机。[SIT 实用指南](../bridge/SIT.zh-CN.md) · [命令采集选项](../bridge/CLIENTS.zh-CN.md#采集前台命令) · [私密输入](../bridge/SECRETS.zh-CN.md)

## 常见问题

- **找不到服务或工具数量不对**。检查 JSON 格式、绝对路径和实际加载的版本。确认 `terminal_info` 返回协议 3，工具列表含 `terminal_output`。0.5.0 写入模式下，`terminal_create` 接受 `conversationId`、`operationId` 和 `attach`，`terminal_input` 接受 `capture` 和 `replies`。出现 `UNSUPPORTED_VERSION` 时重新加载匹配的适配器和 Broker。
- **会话列表为空**。核对 Broker 实例和会话授权。即使能看到会话，也可能没有查看别人打开的视图的权限。
- **想让 Agent 开窗口或管理会话**。按需要重新签发凭据。创建会话、打开视图和关闭会话分别需要不同权限。[查看授权规则](../bridge/ACCESS.zh-CN.md#授权规则)
- **Broker 已重启**。普通授权的旧凭据和旧实例 ID 会失效。选定当前会话，重新生成配置并加载。如果宿主会回收后台进程，在独立的操作者终端运行 `node $cli start --foreground`，并保持窗口开启。

需要取消接入时，先确认 `$grant` 指向 Antigravity，在操作者窗口执行 `node $cli revoke $grant.principalId`，再只移除这个服务的配置。撤销权限不会关闭底层 Shell。
